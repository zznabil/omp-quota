import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const uri = "ui://quota-statusline/footer";
const home = process.argv[2] || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const quotaFile = path.join(os.homedir(), ".cache", "omp-quota", "quota-statusline.json");
let nextRefresh = 0;
let transcript = {};

function quotas() {
    let data;
    let mtime = 0;
    try {
        mtime = fs.statSync(quotaFile).mtimeMs;
        data = JSON.parse(fs.readFileSync(quotaFile, "utf8"));
    } catch {}
    if ((!data || Date.now() - mtime > 60_000) && Date.now() >= nextRefresh) {
        nextRefresh = Date.now() + 30_000;
        // Let the Claude renderer coordinate the shared cache refresh and lock.
        const child = spawn(process.execPath, [path.join(os.homedir(), ".claude", "quota-statusline.mjs")],
            { stdio: "ignore", windowsHide: true });
        child.on("error", () => {});
        child.unref();
    }
    return data;
}

function latestUsage(id) {
    if (!/^[0-9a-f-]{36}$/i.test(id ?? "")) return;
    if (transcript.id !== id) transcript = { id };
    if (!transcript.file && Date.now() >= (transcript.retryAt ?? 0)) {
        transcript.retryAt = Date.now() + 5000;
        // Codex UUIDv7 thread IDs encode the creation time. Rollouts are dated locally.
        const date = new Date(parseInt(id.replaceAll("-", "").slice(0, 12), 16));
        for (const days of [0, -1, 1]) {
            const day = new Date(date);
            day.setDate(day.getDate() + days);
            const directory = path.join(home, "sessions", String(day.getFullYear()),
                String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
            try {
                const name = fs.readdirSync(directory).find(name => name.endsWith(id + ".jsonl"));
                if (name) {
                    transcript.file = path.join(directory, name);
                    break;
                }
            } catch {}
        }
    }
    if (!transcript.file) return;
    try {
        const size = fs.statSync(transcript.file).size;
        if (transcript.size === size) return transcript.usage;
        if (size < (transcript.size ?? 0)) transcript.usage = undefined;
        // Search recent complete records only and retain the last observed usage
        // when subsequent writes consist solely of conversation events.
        const start = Math.max(0, size - 2 * 1024 * 1024);
        const fd = fs.openSync(transcript.file, "r");
        const tail = Buffer.alloc(size - start);
        try {
            fs.readSync(fd, tail, 0, tail.length, start);
        } finally {
            fs.closeSync(fd);
        }
        const lines = tail.toString("utf8").split("\n");
        lines.pop();
        for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i].includes('"token_count"')) continue;
            try {
                const payload = JSON.parse(lines[i]).payload;
                if (payload?.type !== "token_count" || !payload.info?.last_token_usage) continue;
                transcript.usage = payload.info;
                break;
            } catch {}
        }
        transcript.size = size;
        return transcript.usage;
    } catch {
        transcript = { id };
    }
}

const text = (value, color) => ({ type: "text", props: { color }, children: [value] });
const tone = percent => percent <= 10 ? "red" : percent <= 25 ? "yellow" : "green";
function countdown(reset) {
    const minutes = Math.floor((new Date(reset).getTime() - Date.now()) / 60_000);
    if (!(minutes >= 0)) return "";
    if (minutes >= 1440) return ` ${Math.floor(minutes / 1440)}d${Math.floor(minutes / 60) % 24}h`;
    if (minutes >= 60) return ` ${Math.floor(minutes / 60)}h${minutes % 60}m`;
    return ` ${minutes}m`;
}
function meter(label, limit) {
    const remaining = limit?.amount?.remaining ?? 100 - limit?.amount?.used;
    if (!Number.isFinite(remaining)) return [` ${label} —`];
    return [` ${label} `, text(`${Math.round(remaining)}%`, tone(remaining)),
        countdown(limit.window?.resetsAt)];
}
function hit(read, total) {
    if (!(total > 0) || !Number.isFinite(read)) return "—";
    const percent = 100 * read / total;
    return text(`${percent.toFixed(1)}%`, percent >= 97 ? "green" : percent >= 90 ? "yellow" : "red");
}

function render(state) {
    const usage = latestUsage(state.thread?.id);
    const total = state.thread?.usage?.total;
    const last = usage?.last_token_usage;
    const children = [
        text("Cache", "cyan"), " ",
        hit(total?.cache_read_input_tokens ?? usage?.total_token_usage?.cached_input_tokens,
            total?.total_input_tokens ?? usage?.total_token_usage?.input_tokens),
        " last ", hit(last?.cached_input_tokens, last?.input_tokens),
    ];
    const data = quotas();
    for (const [provider, name] of [["anthropic", "Claude"], ["openai-codex", "Codex"]]) {
        const report = data?.reports?.find(report => report.provider === provider);
        const limit = window => report?.limits?.find(item => item.scope?.windowId === window && !item.scope?.tier);
        children.push(" │ ", text(name, "cyan"));
        if (provider === "anthropic" || limit("5h")) children.push(...meter("5h", limit("5h")));
        children.push(...meter("7d", limit("7d")));
        if (provider === "openai-codex" && report?.resetCredits?.availableCount) {
            children.push(` ◆${report.resetCredits.availableCount}`);
        }
    }
    children.push(data ? " (remaining)" : " (quota loading…)");
    return { type: "row", props: { gap: 1, wrap: "wrap" }, children: children.map(item => typeof item === "string" ? item.trim() : item).filter(Boolean) };
}

const tool = {
    name: "statusline",
    title: "Prompt cache and quotas",
    description: "Show Codex prompt-cache usage and Claude and Codex quotas.",
    inputSchema: { type: "object", properties: {} },
    _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] } },
};
const resource = { uri, name: "footer", mimeType: "application/json" };
for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request;
    try {
        request = JSON.parse(line);
    } catch {
        continue;
    }
    if (!request || !("id" in request)) continue;
    const reply = { jsonrpc: "2.0", id: request.id };
    const params = request.params ?? {};
    switch (request.method) {
        case "initialize":
            reply.result = { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} },
                serverInfo: { name: "quota-statusline", version: "1.0" } };
            break;
        case "ping":
            reply.result = {};
            break;
        case "tools/list":
            reply.result = { tools: [tool] };
            break;
        case "tools/call":
            reply.result = { content: [{ type: "text", text: tool.description }] };
            break;
        case "resources/list":
            reply.result = { resources: [resource] };
            break;
        case "resources/templates/list":
            reply.result = { resourceTemplates: [] };
            break;
        case "resources/read":
            if (params.uri === uri) {
                const state = params._meta?.["com.openai/codex-statusline-state"] ?? {};
                reply.result = { contents: [{ uri, mimeType: resource.mimeType, text: JSON.stringify(render(state)) }] };
                break;
            }
            reply.error = { code: -32602, message: "Unknown resource URI" };
            break;
        default:
            reply.error = { code: -32601, message: "Unknown method" };
    }
    process.stdout.write(JSON.stringify(reply) + "\n");
}
