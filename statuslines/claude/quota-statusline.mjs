#!/usr/bin/env node
// Status line: Claude + Codex quotas from `omp usage --json`, cached 60 s.
// Used by Claude Code (settings.json statusLine). Reads stdin for transcript_path to show the
// prompt-cache hit rate: cache_read / (input + cache_creation + cache_read), for the session and the latest call.
import { exec, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, statSync, openSync, readSync, closeSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const cacheDir = path.join(os.homedir(), ".cache", "omp-quota");
mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
const CACHE = path.join(cacheDir, "quota-statusline.json");
const TTL = 60_000;
const C = { dim: "\x1b[2m", reset: "\x1b[0m", green: "\x1b[32m", yellow: "\x1b[33m", red: "\x1b[31m", cyan: "\x1b[36m" };
const tone = rem => (rem <= 10 ? C.red : rem <= 25 ? C.yellow : C.green);
const left = at => {
	if (!at) return "";
	const ms = new Date(at).getTime() - Date.now();
	if (!(ms > 0)) return "";
	const h = Math.floor(ms / 3.6e6), d = Math.floor(h / 24);
	return d > 0 ? `${d}d${h % 24}h` : h > 0 ? `${h}h${Math.floor((ms % 3.6e6) / 6e4)}m` : `${Math.floor(ms / 6e4)}m`;
};
const meter = (label, lim) => {
	if (!lim?.amount) return `${C.dim}${label} —${C.reset}`;
	const rem = Math.round(lim.amount.remaining ?? 100 - lim.amount.used);
	const t = left(lim.window?.resetsAt);
	return `${C.dim}${label}${C.reset} ${tone(rem)}${rem}%${C.reset}${t ? `${C.dim} ${t}${C.reset}` : ""}`;
};
function render(u) {
	const rep = p => u.reports?.find(r => r.provider === p);
	const lim = (r, w) => r?.limits?.find(l => l.scope?.windowId === w && !l.scope?.tier);
	const a = rep("anthropic"), o = rep("openai-codex");
	const parts = [];
	parts.push(`${C.cyan}Claude${C.reset} ${meter("5h", lim(a, "5h"))} ${meter("7d", lim(a, "7d"))}`);
	const banked = o?.resetCredits?.availableCount;
	parts.push(`${C.cyan}Codex${C.reset} ${lim(o, "5h") ? meter("5h", lim(o, "5h")) + " " : ""}${meter("7d", lim(o, "7d"))}${banked ? ` ${C.dim}◆${banked}${C.reset}` : ""}`);
	return parts.join(`${C.dim} │ ${C.reset}`) + ` ${C.dim}(remaining)${C.reset}`;
}
// Prompt-cache hit rate from the transcript, parsed incrementally (only new bytes) with state in tmpdir.
const hit = u => { const all = (u.i || 0) + (u.cc || 0) + (u.cr || 0); return all > 0 ? (100 * u.cr) / all : NaN; };
const hitTone = p => (p >= 97 ? C.green : p >= 90 ? C.yellow : C.red);
function cacheRate(stdinText) {
	let tp, sid;
	try { const j = JSON.parse(stdinText); tp = j.transcript_path; sid = j.session_id; } catch { return ""; }
	if (!tp || !existsSync(tp)) return "";
	const stateFile = path.join(cacheDir, `cache-rate-${String(sid || path.basename(tp)).replace(/[^\w-]/g, "")}.json`);
	const fresh = () => ({ tp, offset: 0, i: 0, cc: 0, cr: 0, last: null, ids: [] });
	let st = fresh();
	try { const prev = JSON.parse(readFileSync(stateFile, "utf8")); if (prev.tp === tp) st = prev; } catch {}
	const size = statSync(tp).size;
	if (size < st.offset) st = fresh();
	if (size > st.offset) {
		const fd = openSync(tp, "r");
		const buf = Buffer.alloc(size - st.offset);
		readSync(fd, buf, 0, buf.length, st.offset);
		closeSync(fd);
		const end = buf.lastIndexOf(10); // last newline: leave a partly written line for next time
		if (end >= 0) {
			const seen = new Set(st.ids);
			for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
				if (!line.includes('"usage"')) continue;
				let m;
				try { m = JSON.parse(line).message; } catch { continue; }
				const u = m?.usage;
				if (!u) continue;
				// One API call is logged once per content block; count each message id once.
				const key = m.id || `${u.input_tokens}:${u.cache_creation_input_tokens}:${u.cache_read_input_tokens}`;
				if (seen.has(key)) continue;
				seen.add(key);
				st.ids.push(key);
				const call = { i: u.input_tokens || 0, cc: u.cache_creation_input_tokens || 0, cr: u.cache_read_input_tokens || 0 };
				st.i += call.i; st.cc += call.cc; st.cr += call.cr; st.last = call;
			}
			if (st.ids.length > 200) st.ids = st.ids.slice(-200);
			st.offset += end + 1;
		}
		try { writeFileSync(stateFile, JSON.stringify(st)); } catch {}
	}
	const s = hit(st), l = st.last ? hit(st.last) : NaN;
	if (!Number.isFinite(s)) return "";
	const fmt = p => (Number.isFinite(p) ? `${hitTone(p)}${p.toFixed(1)}%${C.reset}` : `${C.dim}—${C.reset}`);
	return `${C.cyan}Cache${C.reset} ${fmt(s)} ${C.dim}last${C.reset} ${fmt(l)}`;
}
function readStdin(ms) {
	if (process.stdin.isTTY) return Promise.resolve("");
	return new Promise(res => {
		let d = "";
		const done = () => res(d);
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", c => (d += c));
		process.stdin.on("end", done);
		process.stdin.on("error", done);
		setTimeout(done, ms).unref?.();
	});
}
// Refresh in a detached child so it outlives this short-lived status-line process.
const LOCK = CACHE + ".lock";
function refresh() {
	try {
		if (existsSync(LOCK) && Date.now() - statSync(LOCK).mtimeMs > 120_000) unlinkSync(LOCK);
		writeFileSync(LOCK, "", { flag: "wx", mode: 0o600 });
	} catch { return; }
	const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--refresh"], { detached: true, stdio: "ignore", windowsHide: true });
	child.on("error", () => { try { unlinkSync(LOCK); } catch {} });
	child.unref();
}
if (process.argv[2] === "--refresh") {
	exec("omp usage --json", { timeout: 30000, windowsHide: true }, (err, out) => {
		if (!err) try {
			const { reports } = JSON.parse(out);
			if (Array.isArray(reports)) {
				const tmp = `${CACHE}.${process.pid}.tmp`;
				writeFileSync(tmp, JSON.stringify({ reports: reports.map(({ provider, limits, resetCredits }) => ({
					provider, limits: limits?.map(({ scope, amount, window }) => ({ scope, amount, window })),
					resetCredits: { availableCount: resetCredits?.availableCount },
				})) }), { mode: 0o600 });
				renameSync(tmp, CACHE);
			}
		} catch {}
		try { unlinkSync(LOCK); } catch {}
		process.exit(0);
	});
} else {
let data = null;
if (existsSync(CACHE)) { try { data = JSON.parse(readFileSync(CACHE, "utf8")); } catch {} }
const stale = !data || Date.now() - statSync(CACHE).mtimeMs > TTL;
if (stale) refresh();
let cachePart = "";
try { cachePart = cacheRate(await readStdin(500)); } catch {}
const quotaPart = data ? render(data) : `${C.dim}quota: loading…${C.reset}`;
process.stdout.write(cachePart ? `${cachePart}${C.dim} │ ${C.reset}${quotaPart}` : quotaPart);
if (!stale) process.exit(0);
setTimeout(() => process.exit(0), data ? 50 : 20000).unref?.();
}
