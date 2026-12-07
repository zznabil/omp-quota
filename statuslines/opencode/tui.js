// OpenCode session cache hits alongside the shared Claude and Codex quota meters.
// Hit rate = cache.read / (input + cache.read + cache.write), from the session's token totals.
// "turn" is the same ratio for the most recent change in totals (the latest model call or turn).
// OpenCode 2.x TUI plugin API; no build step, no extra packages.

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { TextRenderable, StyledText, cyan, green, yellow, red, dim } from "@opentui/core";

const TICK_MS = 1000;
const quotaReader = join(homedir(), ".claude", "quota-statusline.mjs");
const styles = { 2: dim, 31: red, 32: green, 33: yellow, 36: cyan };

// The existing quota reader emits SGR spans; translate those into OpenTUI chunks.
function styled(line) {
  const chunks = [];
  let style;
  for (const part of line.split(/(\x1b\[\d+m)/)) {
    if (part.startsWith("\x1b[")) style = styles[Number(part.slice(2, -1))];
    else if (part) chunks.push(style ? style(part) : { __isChunk: true, text: part });
  }
  return new StyledText(chunks);
}

function cachePercent(ratio) {
  const colour = ratio >= 0.97 ? 32 : ratio >= 0.90 ? 33 : 31;
  return Number.isFinite(ratio) ? `\x1b[${colour}m${pct(ratio)}\x1b[0m` : "—";
}

const pct = (n) => (Number.isFinite(n) ? (n * 100).toFixed(1) + "%" : "–");
const rate = (t) => {
  const read = t?.cache?.read ?? 0, write = t?.cache?.write ?? 0, input = t?.input ?? 0;
  const all = input + read + write;
  return all > 0 ? read / all : NaN;
};

function sessionIdFromRoute(route) {
  const seen = new Set();
  const find = (v, d) => {
    if (d > 4 || v == null) return undefined;
    if (typeof v === "string") return /^ses_/.test(v) ? v : undefined;
    if (typeof v !== "object" || seen.has(v)) return undefined;
    seen.add(v);
    for (const k of Object.keys(v)) { const r = find(v[k], d + 1); if (r) return r; }
    return undefined;
  };
  return find(route, 0);
}

async function setup(context) {
  const renderer = context.renderer;
  const nodes = new Set();
  const last = new Map(); // sessionID -> { totals, turn }
  let stopped = false;
  let quota = "quota: loading…";
  let child;
  let nextRefresh = 0;
  function refreshQuota() {
    if (child || Date.now() < nextRefresh) return;
    child = execFile("node", [quotaReader], { windowsHide: true, timeout: 25000 }, (error, stdout) => {
      child = undefined;
      if (stopped) return;
      quota = !error && stdout.trim() ? stdout.trim() : "quota: unavailable";
      nextRefresh = Date.now() + (quota.includes("(remaining)") ? 30000 : 5000);
      tick();
    });
    child.stdin.end();
  }

  const currentSession = () => {
    let id;
    try { id = sessionIdFromRoute(context.ui.router.current()); } catch {}
    if (!id) return undefined;
    try { return context.data.session.get(id) ?? context.data.session.list().find((s) => s.id === id); } catch { return undefined; }
  };

  const label = () => {
    const s = currentSession();
    if (!s?.tokens) return `\x1b[36mCache\x1b[0m — last — │ ${quota}`;
    const t = s.tokens;
    const prev = last.get(s.id);
    let turn = NaN;
    try {
      const msgs = context.data.session.message.list(s.id) ?? [];
      for (let k = msgs.length - 1; k >= 0; k--) {
        const mt = msgs[k]?.tokens;
        if (msgs[k]?.type === "assistant" && mt && (mt.input ?? 0) + (mt.cache?.read ?? 0) + (mt.cache?.write ?? 0) > 0) { turn = rate(mt); break; }
      }
    } catch {}
    if (Number.isNaN(turn) && prev) {
      const d = {
        input: (t.input ?? 0) - (prev.totals.input ?? 0),
        cache: { read: (t.cache?.read ?? 0) - (prev.totals.cache?.read ?? 0), write: (t.cache?.write ?? 0) - (prev.totals.cache?.write ?? 0) },
      };
      turn = d.input >= 0 && d.cache.read >= 0 && d.cache.write >= 0 &&
        d.input + d.cache.read + d.cache.write > 0 ? rate(d) : prev.turn;
    }
    last.set(s.id, { totals: { input: t.input ?? 0, cache: { read: t.cache?.read ?? 0, write: t.cache?.write ?? 0 } }, turn });
    return `\x1b[36mCache\x1b[0m ${cachePercent(rate(t))} last ${cachePercent(turn)} │ ${quota}`;
  };

  const tick = () => {
    if (stopped) return;
    if (!nodes.size) return;
    refreshQuota();
    const text = label();
    for (const n of nodes) {
      if (n.isDestroyed) { nodes.delete(n); continue; }
      if (n.statusLine !== text) {
        n.content = styled(text);
        n.statusLine = text;
      }
    }
  };
  const timer = setInterval(tick, TICK_MS);

  const release = context.ui.slot({
    before: "prompt.footer",
    render: () => {
      const node = new TextRenderable(renderer, {
        id: `cache-rate-${nodes.size}-${Date.now()}`,
        content: styled(label()),
        wrapMode: "word",
      });
      nodes.add(node);
      return node;
    },
  });

  return () => {
    stopped = true;
    clearInterval(timer);
    child?.kill();
    try { typeof release === "function" ? release() : release?.dispose?.(); } catch {}
    nodes.clear();
  };
}

export default { id: "local.cache-rate", setup };
