import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("clean Claude and Codex installs render shared quota and session-specific cache rates", t => {
  const home = mkdtempSync(join(tmpdir(), "omp-quota-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex") };
  const cache = join(home, ".cache", "omp-quota");
  for (const dir of [cache, join(home, ".claude"), env.CODEX_HOME]) mkdirSync(dir, { recursive: true });
  const reader = join(home, ".claude", "quota-statusline.mjs");
  const provider = join(env.CODEX_HOME, "quota-statusline.mjs");
  copyFileSync(new URL("./claude/quota-statusline.mjs", import.meta.url), reader);
  copyFileSync(new URL("./codex/quota-statusline.mjs", import.meta.url), provider);
  writeFileSync(join(cache, "quota-statusline.json"), JSON.stringify({ reports: [
    { provider: "anthropic", limits: [{ scope: { windowId: "7d" }, amount: { remaining: 0 } }] },
    { provider: "openai-codex", limits: [{ scope: { windowId: "7d" }, amount: { used: 11 } }] },
  ] }));
  const transcript = join(home, "transcript.jsonl");
  writeFileSync(transcript, JSON.stringify({ message: { id: "message", usage: {
    input_tokens: 1, cache_read_input_tokens: 9,
  } } }) + "\n");
  function run(script, request) {
    const result = spawnSync(process.execPath, [script], { env, input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    return result.stdout;
  }
  const line = run(reader, { transcript_path: transcript }).replace(/\x1b\[\d+m/g, "");
  assert.match(line, /Cache 90\.0% last 90\.0%.*Claude 5h — 7d 0%.*Codex 7d 89%/);
  const response = JSON.parse(run(provider, {
    jsonrpc: "2.0", id: 1, method: "resources/read", params: {
      uri: "ui://quota-statusline/footer", _meta: {
        "com.openai/codex-statusline-state": { thread: { usage: { total: {
          cache_read_input_tokens: 3, total_input_tokens: 4,
        } } } },
      },
    },
  }));
  const row = JSON.parse(response.result.contents[0].text);
  assert.match(row.children.map(c => typeof c === "string" ? c : c.children[0]).join(" "), /Cache 75\.0% last —.*Claude 5h — 7d 0%.*Codex 7d 89%/);
});
