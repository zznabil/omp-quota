# omp-quota

<img src="assets/statusline.svg" alt="omp-quota statusline rows: OpenAI Codex and Claude, each with 5h, 7d and banked resets" width="860">

<sub>Example rows. Numbers are made up.</sub>

Live Claude and Codex subscription quotas in **OMP, Claude Code, Codex CLI and OpenCode**. The three companion footers also show the active session’s prompt-cache hit rate and its latest call.

```text
Cache 99.5% last 99.9% │ Claude 5h 100% 7d 0% 1d8h │ Codex 7d 89% 6d6h (remaining)
```

Percentages beside `5h` and `7d` show quota **remaining**. Times count down to reset. `—` means no value was reported.

<img src="assets/providers.svg" alt="Supported providers: OpenAI Codex (5h, 7d, banked resets) and Claude (5h, 7d, banked resets)" width="100%">

## Install the OMP extensions

```sh
mkdir -p ~/.omp/agent/extensions
cp agent/extensions/openai-quota.ts ~/.omp/agent/extensions/     # OpenAI Codex
cp agent/extensions/anthropic-quota.ts ~/.omp/agent/extensions/  # Claude
```

Copy only the file for the provider you use, then restart OMP.

## Install a companion footer

Start with Node.js on `PATH` and a working `omp usage --json`. Authenticate your providers in OMP. The companion footers do not require the OMP extensions.

Download and extract the [latest release](https://github.com/zznabil/omp-quota/releases/latest). Copy these files from the extracted directory, creating the destination folders as needed. `~` means your home directory.

| Host | Source | Destination |
|---|---|---|
| All three | `statuslines/claude/quota-statusline.mjs` | `~/.claude/quota-statusline.mjs` |
| Codex CLI | `statuslines/codex/quota-statusline.mjs` | `~/.codex/quota-statusline.mjs` |
| OpenCode 2 | `statuslines/opencode/tui.js` | `~/.config/opencode/plugins/cache-rate/tui.js` |

Install the shared reader even if you never use Claude Code. It refreshes `omp usage --json` in the background and caches quota data under `~/.cache/omp-quota/` for 60 seconds.

### Claude Code

Merge this entry into `~/.claude/settings.json`. Replace `/absolute/home` with your actual home path; on Windows, forward slashes work inside quoted paths.

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"/absolute/home/.claude/quota-statusline.mjs\"",
    "padding": 0
  }
}
```

### Codex CLI

Use a CLI build that supports `tui_extensions_statusline`. Merge these keys into the corresponding sections of `~/.codex/config.toml` rather than adding duplicate tables:

```toml
[features]
tui_extensions_statusline = true

[tui]
status_line_provider = { server = "quota-statusline", tool = "statusline" }

[mcp_servers.quota-statusline]
command = "node"
args = ["/absolute/home/.codex/quota-statusline.mjs"]
```

Use an absolute path in `args`. The provider reads the latest call from the active thread under `CODEX_HOME` (default `~/.codex`).

### OpenCode

Append the plugin’s **absolute file URL** to `plugins` in `~/.config/opencode/cli.json`. Keep existing plugins. Example for macOS or Linux:

```json
{
  "plugins": ["file:///absolute/home/.config/opencode/plugins/cache-rate/tui.js"]
}
```

On Windows use `file:///C:/Users/YOUR-NAME/.config/opencode/plugins/cache-rate/tui.js`. If this URL is already registered, update the file only. Open a fresh TUI session.

**Check:** After one model response, look for `Cache … last …` and your available quota windows. A first launch can show `quota: loading…` while OMP fetches usage.

<img src="assets/flow.svg" alt="How it works: omp usage, read the limits, update the statusline" width="100%">

<img src="assets/states.svg" alt="Statusline states: subscribed, not logged in, logged in with no limits, check failed" width="100%">

<img src="assets/colour.svg" alt="Colour by remaining quota: red at 10% or below, yellow at 25% or below, green above 25%" width="100%">

<details>
<summary><b>Supported providers and limits</b></summary>

- **Providers:** only OpenAI Codex (`openai-codex`) and Claude (`anthropic`). To add another, copy one extension file and change the provider id, status key, labels and the limits it reads. Each extension is self-contained.
- **Accounts:** one per provider. With several accounts for the same provider, the first matching limit is shown and accounts are not combined. `omp usage` lists every account.
- **Windows read:**
  - OpenAI: the untiered `5h` limit (only when the plan reports one) and the untiered `7d` limit.
  - Claude: the untiered `5h` and `7d` limits.
  - Limits with a tier, such as Claude `7d:fable` and the retired Spark limits, are ignored.
- **Banked resets:** the count of available reset credits and the nearest expiry, from the first report that has them.
- **Not verified:** the OpenAI `5h` match assumes an untiered `windowId: "5h"` limit and has not been checked against a real below-Pro account. OpenAI parsing is covered by unit tests only, not live data.
- **Missing entry?** Check that `omp usage --provider <id>` lists your account.

</details>

<details>
<summary><b>Test</b></summary>

```sh
bun test agent/extensions
node --test statuslines/footers.test.mjs
```

</details>

<details>
<summary><b>History</b></summary>

This repo merges the former `omp-baseline`/`omp-openai-quota` and `omp-anthropic-quota` repos. OpenAI Spark limits were removed after OpenAI deprecated Spark. Early versions of the OpenAI repo also bundled OMP defaults, Semble, and a pinned Ponytail installer; see git history.

</details>
