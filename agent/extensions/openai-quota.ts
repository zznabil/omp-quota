import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const STATUS_KEY = "openai-quota";
const PROVIDER = "openai-codex";
const REFRESH_MS = 5 * 60_000;
const USAGE_TIMEOUT_MS = 10_000;

type UsageLimit = {
	scope?: { windowId?: string; tier?: string };
	amount?: { remaining?: number };
	window?: { resetsAt?: number };
};

type ResetCredit = {
	expiresAt?: string;
	status?: string;
};

type UsageReport = {
	limits?: UsageLimit[];
	resetCredits?: {
		availableCount?: number;
		credits?: ResetCredit[];
	};
};

type UsageResponse = {
	reports?: UsageReport[];
	accountsWithoutUsage?: { provider?: string; usageAuthRejected?: number }[];
};

type QuotaWindow = {
	remaining: number;
	resetsAt?: number;
};

type QuotaSnapshot = {
	codexFiveHour?: QuotaWindow;
	codexWeekly?: QuotaWindow;
	bankedResets?: {
		availableCount: number;
		expiresAt?: number;
	};
};

/**
 * absent: provider not logged in (hide the entry); nodata: logged in but no
 * limits reported; ok: quota available; error: the usage check itself failed.
 */
export type QuotaResult =
	| { kind: "ok"; quota: QuotaSnapshot }
	| { kind: "nodata" }
	| { kind: "auth"; status: number }
	| { kind: "absent" }
	| { kind: "error" };

function formatRemainingTime(resetsAt: number | undefined): string {
	if (!resetsAt) return "";
	const totalHours = Math.max(0, Math.ceil((resetsAt - Date.now()) / 3_600_000));
	const days = Math.floor(totalHours / 24);
	const hours = totalHours % 24;
	return days > 0 ? `${days}d ${hours}h` : `${hours}h`;
}

function toQuotaWindow(limit: UsageLimit | undefined): QuotaWindow | undefined {
	const remaining = limit?.amount?.remaining;
	return typeof remaining === "number"
		? { remaining: Math.round(remaining), resetsAt: limit?.window?.resetsAt }
		: undefined;
}

export function parseQuota(response: UsageResponse): QuotaSnapshot | null {
	const reports = response.reports ?? [];
	const limits = reports.flatMap(report => report.limits ?? []);
	const codexFiveHour = toQuotaWindow(
		limits.find(limit => limit.scope?.windowId === "5h" && !limit.scope?.tier),
	);
	const codexWeekly = toQuotaWindow(
		limits.find(limit => limit.scope?.windowId === "7d" && !limit.scope?.tier),
	);
	const resetCredits = reports.find(report => report.resetCredits)?.resetCredits;
	const availableCount = resetCredits?.availableCount;
	const expirations = (resetCredits?.credits ?? [])
		.flatMap(credit =>
			credit.status === "available" && credit.expiresAt ? [Date.parse(credit.expiresAt)] : [],
		)
		.filter(Number.isFinite);
	const bankedResets =
		typeof availableCount === "number"
			? {
					availableCount,
					expiresAt: expirations.length > 0 ? Math.min(...expirations) : undefined,
				}
			: undefined;
	const quota = { codexFiveHour, codexWeekly, bankedResets };
	return quota.codexFiveHour || quota.codexWeekly || quota.bankedResets ? quota : null;
}

export function classifyUsage(response: UsageResponse): QuotaResult {
	const quota = parseQuota(response);
	if (quota) return { kind: "ok", quota };
	const rejected = response.accountsWithoutUsage?.find(account => typeof account.usageAuthRejected === "number");
	if (rejected?.usageAuthRejected) return { kind: "auth", status: rejected.usageAuthRejected };
	const hasAccounts = (response.reports?.length ?? 0) > 0 || (response.accountsWithoutUsage?.length ?? 0) > 0;
	return hasAccounts ? { kind: "nodata" } : { kind: "absent" };
}

async function getQuota(): Promise<QuotaResult> {
	const controller = new AbortController();
	const process = Bun.spawn(["omp", "usage", "--provider", PROVIDER, "--json"], {
		stdout: "pipe",
		stderr: "pipe",
		signal: controller.signal,
	});
	// Bound the fetch: a wedged `omp usage` must not freeze the status line or
	// hold the refreshing guard forever. Abort kills the child via the signal;
	// the explicit kill covers runtimes where spawn ignores the signal.
	const timer = setTimeout(() => {
		controller.abort();
		try {
			process.kill();
		} catch {}
	}, USAGE_TIMEOUT_MS);
	try {
		const [stdout, exitCode] = await Promise.all([
			new Response(process.stdout).text(),
			process.exited,
		]);
		if (exitCode !== 0) return { kind: "error" };
		return classifyUsage(JSON.parse(stdout) as UsageResponse);
	} catch {
		return { kind: "error" };
	} finally {
		clearTimeout(timer);
	}
}

export default function (pi: ExtensionAPI) {
	let refreshTimer: Timer | undefined;
	let refreshing = false;

	const refresh = async (ctx: ExtensionContext) => {
		if (refreshing) return;
		refreshing = true;
		try {
			const result = await getQuota();
			if (result.kind === "absent") {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			if (result.kind === "error") {
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("muted", "OpenAI quota unavailable"));
				return;
			}
			if (result.kind === "auth") {
				ctx.ui.setStatus(
					STATUS_KEY,
					[ctx.ui.theme.fg("accent", "OpenAI"), ctx.ui.theme.fg("warning", `usage login rejected (${result.status}): run /login`)].join(
						ctx.ui.theme.fg("muted", " │ "),
					),
				);
				return;
			}
			if (result.kind === "nodata") {
				ctx.ui.setStatus(
					STATUS_KEY,
					[ctx.ui.theme.fg("accent", "OpenAI"), ctx.ui.theme.fg("muted", "no quota data")].join(
						ctx.ui.theme.fg("muted", " │ "),
					),
				);
				return;
			}
			const quota = result.quota;
			const renderLimit = (icon: string, label: string, window: QuotaWindow | undefined) => {
				const prefix = [ctx.ui.theme.fg("accent", icon), ctx.ui.theme.fg("muted", label)].join(" ");
				if (!window) return `${prefix} ${ctx.ui.theme.fg("muted", "—")}`;
				const color = window.remaining <= 10 ? "error" : window.remaining <= 25 ? "warning" : "success";
				const reset = formatRemainingTime(window.resetsAt);
				return [
					prefix,
					ctx.ui.theme.fg(color, `${window.remaining}%`),
					reset ? ctx.ui.theme.fg("muted", `· ${reset}`) : "",
				]
					.filter(Boolean)
					.join(" ");
			};
			const separator = ctx.ui.theme.fg("muted", " │ ");
			const bankedResets = quota.bankedResets;
			const resetExpiry = formatRemainingTime(bankedResets?.expiresAt);
			const text = [
				ctx.ui.theme.fg("accent", "OpenAI"),
				...(quota.codexFiveHour ? [renderLimit("⏱", "Codex 5h", quota.codexFiveHour)] : []),
				renderLimit("↻", "Codex 7d", quota.codexWeekly),
				[
					ctx.ui.theme.fg("accent", "◆"),
					ctx.ui.theme.fg("muted", "Banked resets"),
					bankedResets
						? ctx.ui.theme.fg(bankedResets.availableCount > 0 ? "success" : "muted", String(bankedResets.availableCount))
						: ctx.ui.theme.fg("muted", "—"),
					resetExpiry ? ctx.ui.theme.fg("muted", `· ${resetExpiry}`) : "",
				]
					.filter(Boolean)
					.join(" "),
			].join(separator);
			ctx.ui.setStatus(STATUS_KEY, text);
		} catch {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("muted", "OpenAI quota unavailable"));
		} finally {
			refreshing = false;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		await refresh(ctx);
		refreshTimer = setInterval(() => void refresh(ctx), REFRESH_MS);
	});

	pi.on("turn_end", async (_event, ctx) => {
		await refresh(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		clearInterval(refreshTimer);
		refreshTimer = undefined;
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
