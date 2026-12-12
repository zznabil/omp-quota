import { describe, expect, test } from "bun:test";
import { cacheUsage, renderRow } from "./quota-statusline";

const HOUR = 3_600_000;
const plain = (text: string) => text.replace(/\x1b\[\d+m/g, "");
const limit = (windowId: string, remaining: number, resetsAt?: number, tier?: string) => ({
	scope: { windowId, tier },
	amount: { remaining },
	window: { resetsAt },
});
const claude = { provider: "anthropic", limits: [limit("5h", 100, 4 * HOUR + 28 * 60_000), limit("7d", 71, 83 * HOUR)] };
const codex = { provider: "openai-codex", limits: [limit("7d", 96, 165 * HOUR)] };
const total = { input: 100, cacheRead: 838, cacheWrite: 62 };
const last = { input: 10, cacheRead: 980, cacheWrite: 10 };

describe("renderRow", () => {
	test("matches the Claude Code footer layout", () => {
		expect(plain(renderRow({ total, last, usage: { reports: [codex, claude] } }, 0))).toBe(
			"Cache 83.8% last 98.0% │ Claude 5h 100% 4h28m 7d 71% 3d11h │ Codex 7d 96% 6d21h (remaining)",
		);
	});

	test("colours cache and quota by threshold", () => {
		const row = renderRow({ total, last, usage: { reports: [{ provider: "anthropic", limits: [limit("5h", 25), limit("7d", 10)] }] } }, 0);
		expect(row).toContain("\x1b[31m83.8%");
		expect(row).toContain("\x1b[32m98.0%");
		expect(row).toContain("\x1b[33m25%");
		expect(row).toContain("\x1b[31m10%");
	});

	test("ignores tiered limits and shows Codex 5h and banked resets when reported", () => {
		const usage = {
			reports: [
				{
					provider: "openai-codex",
					limits: [limit("5h", 1, undefined, "other"), limit("5h", 91.4), limit("7d", 70)],
					resetCredits: { availableCount: 2 },
				},
			],
		};
		expect(plain(renderRow({ usage }, 0))).toBe("Cache — last — │ Codex 5h 91% 7d 70% ◆2 (remaining)");
	});

	test("reads used-only amounts", () => {
		const usage = { reports: [{ provider: "openai-codex", limits: [{ scope: { windowId: "7d" }, amount: { used: 11 } }] }] };
		expect(plain(renderRow({ usage }, 0))).toContain("Codex 7d 89%");
	});

	test("hides logged-out providers", () => {
		expect(plain(renderRow({ total, last, usage: { reports: [] } }, 0))).toBe("Cache 83.8% last 98.0%");
	});

	test("attributes rejected logins and missing data to the right provider", () => {
		const usage = {
			reports: [],
			accountsWithoutUsage: [{ provider: "anthropic" }, { provider: "openai-codex", usageAuthRejected: 401 }],
		};
		expect(plain(renderRow({ usage }, 0))).toContain("Claude no quota data │ Codex login rejected (401): run /login");
	});

	test("separates loading from failure and keeps the last known quota", () => {
		expect(plain(renderRow({}, 0))).toEndWith("quota: loading…");
		expect(plain(renderRow({ failed: true }, 0))).toEndWith("quota unavailable");
		expect(plain(renderRow({ failed: true, usage: { reports: [claude] } }, 0))).toContain("Claude 5h 100%");
	});
});

describe("cacheUsage", () => {
	const reply = (input: number, cacheRead: number) => ({
		type: "message",
		message: { role: "assistant", usage: { input, cacheRead, cacheWrite: 0 } },
	});

	test("counts assistant replies, not hidden background calls", () => {
		const background = { type: "model_usage", usage: { input: 462, cacheRead: 18048, cacheWrite: 0 } };
		const entries = [reply(18242, 0), background, background, reply(208, 18048), background];
		expect(plain(renderRow({ ...cacheUsage(entries), usage: { reports: [] } }, 0))).toBe("Cache 49.4% last 98.9%");
	});

	test("skips aborted calls that report no tokens", () => {
		expect(cacheUsage([reply(10, 90), reply(0, 0)]).last).toEqual({ input: 10, cacheRead: 90, cacheWrite: 0 });
		expect(cacheUsage([]).last).toBeUndefined();
	});
});
