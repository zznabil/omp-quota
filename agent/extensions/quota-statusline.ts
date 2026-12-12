// One OMP status row: prompt-cache hit rate, then Claude and Codex quota remaining.
// Same layout, colours and rounding as statuslines/claude/quota-statusline.mjs.
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

// OMP sorts status rows by key; "00-" keeps this one first.
const STATUS_KEY = "00-quota-statusline";
const TURN_REFRESH_MS = 60_000;
const IDLE_REFRESH_MS = 5 * 60_000;
const TICK_MS = 60_000;
const USAGE_TIMEOUT_MS = 30_000;

type UsageLimit = {
	scope?: { windowId?: string; tier?: string };
	amount?: { remaining?: number; used?: number };
	window?: { resetsAt?: number };
};

export type UsageResponse = {
	reports?: { provider?: string; limits?: UsageLimit[]; resetCredits?: { availableCount?: number } }[];
	accountsWithoutUsage?: { provider?: string; usageAuthRejected?: number }[];
};

export type CacheUsage = { input: number; cacheRead: number; cacheWrite: number };

// Terminal palette colours, not theme colours, so the row matches the companion footers.
const paint = (code: number) => (text: string) => `\x1b[${code}m${text}\x1b[0m`;
const dim = paint(2);
const red = paint(31);
const green = paint(32);
const yellow = paint(33);
const cyan = paint(36);
const SEPARATOR = dim(" │ ");

function countdown(resetsAt: number | undefined, now: number): string {
	const ms = (resetsAt ?? 0) - now;
	if (!(ms > 0)) return "";
	const hours = Math.floor(ms / 3_600_000);
	const days = Math.floor(hours / 24);
	const minutes = Math.floor((ms % 3_600_000) / 60_000);
	if (days > 0) return `${days}d${hours % 24}h`;
	return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`;
}

function meter(label: string, limit: UsageLimit | undefined, now: number): string {
	const { remaining, used } = limit?.amount ?? {};
	const value = remaining ?? (used === undefined ? undefined : 100 - used);
	if (value === undefined) return dim(`${label} —`);
	const percent = Math.round(value);
	const tone = percent <= 10 ? red : percent <= 25 ? yellow : green;
	const reset = countdown(limit?.window?.resetsAt, now);
	return [dim(label), tone(`${percent}%`), reset && dim(reset)].filter(Boolean).join(" ");
}

/** Returns undefined when the provider is not logged in, so its part is hidden. */
function providerPart(name: string, provider: string, usage: UsageResponse, now: number): string | undefined {
	const report = usage.reports?.find(entry => entry.provider === provider);
	const find = (windowId: string) =>
		report?.limits?.find(limit => limit.scope?.windowId === windowId && !limit.scope?.tier);
	const fiveHour = find("5h");
	const weekly = find("7d");
	const banked = report?.resetCredits?.availableCount;
	if (!fiveHour && !weekly && !banked) {
		const accounts = usage.accountsWithoutUsage?.filter(account => account.provider === provider) ?? [];
		const rejected = accounts.find(account => account.usageAuthRejected)?.usageAuthRejected;
		if (rejected) return `${cyan(name)} ${yellow(`login rejected (${rejected}): run /login`)}`;
		return report || accounts.length > 0 ? `${cyan(name)} ${dim("no quota data")}` : undefined;
	}
	return [
		cyan(name),
		// Only some Codex plans have a 5h window; Claude always does.
		(fiveHour || provider === "anthropic") && meter("5h", fiveHour, now),
		meter("7d", weekly, now),
		banked && dim(`◆${banked}`),
	]
		.filter(Boolean)
		.join(" ");
}

function hitRate(usage: CacheUsage | undefined): string {
	const total = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
	if (!usage || total <= 0) return dim("—");
	const percent = (100 * usage.cacheRead) / total;
	const tone = percent >= 97 ? green : percent >= 90 ? yellow : red;
	return tone(`${percent.toFixed(1)}%`);
}

export function renderRow(
	state: { total?: CacheUsage; last?: CacheUsage; usage?: UsageResponse; failed?: boolean },
	now = Date.now(),
): string {
	const cache = `${cyan("Cache")} ${hitRate(state.total)} ${dim("last")} ${hitRate(state.last)}`;
	if (!state.usage) return cache + SEPARATOR + dim(state.failed ? "quota unavailable" : "quota: loading…");
	const providers = [
		providerPart("Claude", "anthropic", state.usage, now),
		providerPart("Codex", "openai-codex", state.usage, now),
	].filter(part => part !== undefined);
	return [cache, ...providers].join(SEPARATOR) + (providers.length > 0 ? ` ${dim("(remaining)")}` : "");
}

async function fetchUsage(): Promise<UsageResponse | undefined> {
	try {
		// Bounded, so a wedged `omp usage` cannot block later refreshes.
		const child = Bun.spawn(["omp", "usage", "--json"], {
			stdout: "pipe",
			stderr: "ignore",
			windowsHide: true,
			timeout: USAGE_TIMEOUT_MS,
		});
		const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		if (exitCode !== 0) return undefined;
		const usage = JSON.parse(stdout) as UsageResponse;
		return Array.isArray(usage.reports) ? usage : undefined;
	} catch {
		return undefined;
	}
}

type Entry = { type: string; message?: { role: string; usage?: CacheUsage } };

/**
 * Session total and latest call, from assistant replies only. OMP's
 * getUsageStatistics() also counts background calls (composer predictions and
 * session titles), which would inflate the hit rate.
 */
export function cacheUsage(entries: readonly Entry[]): { total: CacheUsage; last?: CacheUsage } {
	const total = { input: 0, cacheRead: 0, cacheWrite: 0 };
	let last: CacheUsage | undefined;
	for (const { type, message } of entries) {
		const usage = type === "message" && message?.role === "assistant" ? message.usage : undefined;
		// Aborted calls report no tokens; keep the last real one.
		if (!usage || usage.input + usage.cacheRead + usage.cacheWrite <= 0) continue;
		total.input += usage.input;
		total.cacheRead += usage.cacheRead;
		total.cacheWrite += usage.cacheWrite;
		last = usage;
	}
	return { total, last };
}

export default function (pi: ExtensionAPI) {
	let timer: Timer | undefined;
	let active = false;
	let refreshing = false;
	let attemptedAt = 0;
	let usage: UsageResponse | undefined;
	let failed = false;
	let cache: ReturnType<typeof cacheUsage> | undefined;

	const draw = (ctx: ExtensionContext) => {
		if (!active) return;
		ctx.ui.setStatus(STATUS_KEY, renderRow({ ...cache, usage, failed }));
	};

	const refresh = async (ctx: ExtensionContext, maxAge: number) => {
		if (refreshing || Date.now() - attemptedAt < maxAge) return;
		refreshing = true;
		attemptedAt = Date.now();
		const next = await fetchUsage();
		refreshing = false;
		failed = !next;
		// A failed check keeps the last known quota on screen.
		usage = next ?? usage;
		draw(ctx);
	};

	const update = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		cache = cacheUsage(ctx.sessionManager.getEntries() as Entry[]);
		draw(ctx);
		void refresh(ctx, TURN_REFRESH_MS);
	};

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		active = true;
		update(ctx);
		clearInterval(timer);
		timer = setInterval(() => {
			draw(ctx);
			void refresh(ctx, IDLE_REFRESH_MS);
		}, TICK_MS);
	});
	pi.on("session_switch", (_event, ctx) => update(ctx));
	pi.on("session_branch", (_event, ctx) => update(ctx));
	pi.on("session_tree", (_event, ctx) => update(ctx));
	pi.on("turn_end", (_event, ctx) => update(ctx));
	pi.on("session_shutdown", (_event, ctx) => {
		active = false;
		clearInterval(timer);
		timer = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
