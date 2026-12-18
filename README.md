# Fast Claude

Fast Claude is a VS Code extension that brings **Claude Opus 5.5 fast mode** (`speed: "fast"`, up to about 2.5x faster output) to GitHub Copilot Chat and to VS Code's built-in Claude agent. In Copilot Chat it adds a **Claude Opus 5.5 (Fast)** model that calls the Anthropic Messages API directly with your own API key. For the Claude agent, an opt-in shim makes the agent's Claude Agent SDK turn on Claude Code's own fast mode. Claude Code then decides per model whether to send `speed: "fast"` and handles fast-mode rate limits itself. The extension uses no local proxy. For how it works, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

| Where | How |
| --- | --- |
| **GitHub Copilot Chat** (and any extension that uses `vscode.lm`) | A **Claude Opus 5.5 (Fast)** model that calls the Anthropic Messages API with your API key. |
| **VS Code's built-in Claude agent** | An opt-in shim around the agent's Claude Agent SDK that turns on Claude Code's own fast mode. |

## Platforms

| Platform | What to use | Models with fast mode |
| --- | --- | --- |
| **Windows** | This extension: the Copilot Chat model, plus automatic setup of the Claude agent shim. | Claude Opus 5.5 |
| **macOS** | The proxy setup in [mac-proxy/](mac-proxy/README.md): a small local proxy plus picker rows. It needs no extension and also covers the Claude Code extension and CLI. The extension's Copilot Chat model works on macOS too; its Claude agent shim needs one manual step there (see [Limits](#limits)). | Claude Opus 5.5, Claude Fable 5.2 |

The two paths are independent. The rest of this README describes the extension; the Mac proxy has its own [README](mac-proxy/README.md).

Fast mode is billed by Anthropic at **$8 / $40 per million input / output tokens**, twice the standard Opus 5.5 price ($4 / $20).

## Requirements

- **VS Code 1.150 or later.**
- **An Anthropic API key whose organization has fast-mode access.** Fast mode is a separate entitlement; without it, requests fall back to standard speed (see [Copilot Chat](#copilot-chat)).
- **Windows** for the automatic Claude agent setup. On macOS and Linux the Copilot model works the same way, but the Claude agent setup needs one manual step (see [Limits](#limits)).

## Install

**From a release.** Download `fast-opus-<version>.vsix` from [GitHub Releases](https://github.com/YellowViking/fast-claude/releases), then run:

```sh
code --install-extension fast-opus-<version>.vsix
```

You can also use *Extensions: Install from VSIX...* in the Command Palette.

**From source** (Node.js 22 or later):

```sh
git clone https://github.com/YellowViking/fast-claude.git
cd fast-claude
npm ci
npm run package
code --install-extension fast-opus-0.1.0.vsix   # the file npm run package wrote
```

Then reload VS Code and run **Fast Claude: Set Up** (see [Set up in one step](#set-up-in-one-step)), or do the parts yourself under [Copilot Chat](#copilot-chat) and [VS Code's Claude agent](#vs-codes-claude-agent).

## Set up in one step

**Fast Claude: Set Up** does the whole setup after one confirmation. The first time Fast Claude starts with something left to set up, a notification offers it; it is also the first row of **Show Status**. It skips whatever is already done, and the confirmation lists exactly what it will change:

1. **API key.** Asks for your Anthropic API key and stores it in VS Code's secret storage, for the Fast Claude models in Copilot Chat.
2. **Key for the Claude agent and Claude Code.** Sets the **user** environment variable `ANTHROPIC_API_KEY` to that key. VS Code's built-in Claude agent lists its Claude models only when it finds an Anthropic credential of its own, and the Claude Code extension counts as signed in with an API key when the variable is present. Neither can read VS Code's secret storage.
3. **Fast mode for the Claude agent.** The same as [Enable Fast Mode for Claude Agent](#turn-it-on).
4. Offers to quit VS Code. Start it again from the Start menu or taskbar: the agent host and other extensions read the environment only when VS Code starts.

What step 2 means for the key:

- The variable is stored unencrypted in your user profile (`HKCU\Environment`). Every program you run can read it and bill requests to the key. Skip **Set Up** and use the separate commands if you do not want that.
- Claude Code uses the key instead of a claude.ai sign-in while the variable is set, in the Claude Code extension and CLI too.
- A value that is already there is never replaced: Fast Claude leaves an `ANTHROPIC_API_KEY` it did not set alone, and reports it.
- **Set Anthropic API Key** updates the variable when Fast Claude set it. **Clear Anthropic API Key** and uninstalling remove it, but only while it still holds the key Fast Claude put there.
- On macOS and Linux Fast Claude does not write the environment. **Set Up** stores the key and prepares the shim; set `ANTHROPIC_API_KEY` yourself.

## Copilot Chat

1. Run **Fast Claude: Set Anthropic API Key**. The key is kept in VS Code's secret storage. If you skip this, Fast Claude uses `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or an `ant` profile from the environment, if one is present.
2. In the Copilot Chat model picker, choose **Claude Opus 5.5 (Fast)**. You may need to enable it under *Manage Models* first. The model is also available in the Agents window, and Copilot's agent-host sessions can pick it too: VS Code bridges extension models into them (`chat.agentHost.byokModels.enabled`, on by default).
3. Optional: use the picker's *configure model* menu to choose an effort level (low to max). The default comes from `fastOpus.copilot.effort` (`high`). The option uses VS Code's standard `reasoningEffort` key, so agent sessions that pick a reasoning effort for the model use it too.

How requests behave:

- Every request streams, uses adaptive thinking (shown as a summary when `fastOpus.copilot.showThinking` is on) and top-level prompt caching. No sampling parameters are sent.
- **Fallback.** When fast mode is rate-limited (429) or overloaded (529) and nothing has been streamed yet, the request is retried once at standard speed. Later requests then stay at standard speed for the cooldown the API asks for (`retry-after`, default 60 s, at most 15 min). Switching speeds back and forth would throw away the prompt cache each time, so:
  - a 429 that asks to wait 3 s or less is waited out once and retried at fast speed first. If it is rate-limited again, the standard retry follows and the cooldown lasts at least 60 s;
  - transient errors before any output (5xx other than 529, timeouts, dropped connections, a stream that ends early) are retried at fast speed, up to twice, without changing the speed state;
  - a 429 cooldown is not cleared by unrelated setting changes such as the effort level.
- **Speed rejections.** If the API rejects `speed` for your account, the request is retried at standard speed. Only when that retry works does Fast Claude stay on standard speed: until you store a different API key, change a Copilot setting (`fastOpus.copilot.*`, `fastOpus.fallbackToStandard`, `fastOpus.refusalFallback`, `fastOpus.baseUrl`), a **Test Fast Mode** run is served fast, or you reload VS Code. Spend-limit 429s are reported as errors and never retried. Turn the fallback off with `fastOpus.fallbackToStandard`.
- **Refusals.** With `fastOpus.refusalFallback` on, the API may retry a refused request on a fallback model server-side (beta `server-side-fallback-2026-07-01`). Fast Claude says so in the reply, also for the follow-up turns that the API keeps routing to the fallback model for about an hour (those run at that model's speed and price). A refusal that remains is shown as a short notice. If your endpoint rejects the beta, Fast Claude continues without it for the session and logs a hint.
- **Incomplete replies.** Tool calls run only after the reply has finished with a tool-use or end-of-turn stop reason. A stream that ends without a stop reason is reported as an error, and nothing from it runs. When Claude stops at the output limit or the context window, the reply ends with a short note.
- **Attachments.** PNG, JPEG, GIF and WebP images are sent as images (`image/jpg` is accepted as JPEG). Other image types are replaced by a one-line note, so Claude knows something was attached. PDFs are sent as documents.
- Earlier thinking is never sent back to the model. Opus 5.5 explicitly allows dropping all thinking blocks.
- `ANTHROPIC_BASE_URL` from the environment is ignored on purpose, so a leftover local proxy cannot capture these requests. Use `fastOpus.baseUrl` (application scope) to point at a gateway. It must be a plain http(s) URL without credentials, query string or fragment.
- Token counts shown in Copilot are a local estimate. Fast Claude never calls the API to count tokens. Copilot-internal parts and attachments that are not sent cost nothing; a PDF is estimated per page.
- Each request is added to the [estimated cost](#estimated-cost).

The status bar item **$(zap) Fast Claude** shows the current speed. It reads *Fast Claude (standard)* while requests fall back to standard speed. The item turns yellow then, and also while the Claude agent shim needs a restart (set up, or disabled) or needs attention. Click it for status and actions.

- **Fast Claude: Test Fast Mode** sends one tiny billed request (at most 64 output tokens) and reports which speed the API actually used. A run served fast ends any standard-speed fallback.
- **Fast Claude: Benchmark Fast vs Standard** sends two billed requests (the same ~600-word answer at both speeds, about $0.05) and reports output tokens per second for each, excluding the time to first token.

Both ask for confirmation first, can be cancelled, and offer to set an API key when none is found.

Only the Fast Claude models are affected. Copilot's own models, including Copilot Auto, are not Anthropic API calls and cannot be made fast.

## VS Code's Claude agent

VS Code runs its Claude agent in a separate *agent host* process. That process loads the Claude Agent SDK from `%VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT%` when that environment variable is set. Fast Claude uses this to load a thin wrapper (the shim) around the real SDK. The shim adds the documented flag-settings opt-in `settings.fastMode = true` to `query()` and `startup()`. Without that opt-in, Claude Code refuses fast mode in SDK sessions with `sdk_opt_in_required`.

### Turn it on

1. Run **Fast Claude: Enable Fast Mode for Claude Agent** and confirm. Fast Claude will:
   - put a copy of the exact SDK version your VS Code expects under `%LOCALAPPDATA%\fast-opus\sdk-store`. The files are hard-linked from VS Code's own cache when its completion marker matches the SHA-256 in VS Code's `product.json`. Otherwise the same archive is downloaded from VS Code's CDN and verified against that SHA-256. VS Code's cache is only ever read.
   - generate the shim in `%LOCALAPPDATA%\fast-opus\claude-sdk-shim`.
   - set the **user** environment variable `VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT` to the shim folder.
2. **Quit VS Code completely and start it again from the Start menu or taskbar** (not from a terminal opened before the change, which still has the old environment).
3. Run **Fast Claude: Show Status**. The Claude agent row should read *Active, fast mode on for new sessions*. After your first agent request it also shows the last call the shim saw.

The shim reads `fast-opus-shim.json` whenever a Claude agent session starts. **`fastOpus.claudeAgent.fastMode`** (or *Pause/Resume* in the status view) therefore switches fast mode off or on without a restart, **for sessions started afterwards**. A chat that is already open keeps the mode it started with until you start a new chat or restart VS Code.

**Avoid `/fast` in Claude agent chats.** With the shim active, `/fast` turns fast mode *off* for that chat ("Fast mode OFF (this session only)"), but with an API key it cannot turn it back on: the off switch overwrites the session's `fastMode` flag setting, and Claude Code then refuses `/fast` with "Fast mode is not available in the Agent SDK" (its own `/fast` opt-in applies only to claude.ai sign-ins). Start a new chat to get fast mode back. To check the state, use **Fast Claude: Show Status**.

Claude Code itself decides which requests get `speed: "fast"`. Opus 5.5 gets it; models without fast mode (for example Sonnet) do not. Claude Code also handles fast-mode cooldown and fallback on its own.

Fast mode engages with only the `fastMode` opt-in. That holds even though the agent host sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, which skips Claude Code's org-level fast-mode check. Claude Code then treats the explicit flag-settings opt-in as sufficient. This was verified with the real SDK 0.3.304 and CLI 2.1.304 against a mock server. No `CLAUDE_CODE_SKIP_*` variables are needed or set.

### Keep it working

- **Each time VS Code starts**, Fast Claude checks the shim. When VS Code moves to a new SDK version, when the shim was generated by another Fast Claude version, or when shim or store files are missing or damaged, it fetches what is needed and regenerates the shim. The change applies at the next full restart.
- If VS Code updates before Fast Claude has caught up, the shim loads a verified copy of the new SDK version when one exists (in the store or in VS Code's own cache), and otherwise keeps the previous one. The status view shows when the loaded and expected versions differ.
- VS Code windows coordinate through a lock in `%LOCALAPPDATA%\fast-opus`, so several windows starting at once download an SDK version only once and never replace each other's files. A damaged copy is moved aside before the new one is moved in.
- Older store copies are cleaned up. Fast Claude keeps the versions in use: the current one, the previous one (a running agent host may still use it) and any version another VS Code installation registered in the last 60 days.
- **Fast Claude: Repair Claude Agent Shim** re-verifies the stored SDK (completion marker, `sdk.mjs` and the `claude` binary), replaces a damaged copy and regenerates the shim. It keeps `fastOpus.claudeAgent.fastMode` as set. It only runs while the shim is enabled.
- **Fast Claude: Disable Fast Mode for Claude Agent** turns fast mode off for new sessions right away (it also cancels a setup or SDK download in progress) and removes the environment variable. It removes the variable only if it still points at the Fast Claude shim. The shim stays loaded in pass-through mode until you restart VS Code.
- **Disabling the extension is not enough.** A disabled (but still installed) extension runs no code, so the environment variable and the shim stay in place with fast mode as last set, and the SDK version is no longer updated. Run **Disable** first, or uninstall (see below).

### Limits

- **Native sessions only.** The agent host routes a session either through GitHub Copilot (*proxy* mode) or through your own Anthropic account (*native* mode). Fast mode needs Claude Code's first-party Anthropic provider, which only native sessions use. It was tested with an API key (`ANTHROPIC_API_KEY`). Sessions signed in with a claude.ai subscription were not tested, and Claude Code may gate fast mode differently for them. The shim recognizes Copilot-routed sessions (VS Code passes the Copilot proxy's address and token in their settings) and passes them through unchanged. This was verified with the real SDK and CLI. The status view then reports the last call as *routed through GitHub Copilot*.
- **The environment variable is user-global.** It applies to every VS Code window and installation started by your Windows user, including VS Code Insiders. Each installation that runs Fast Claude registers its own SDK version, and the shim loads the right one for the installation that starts it. An installation without Fast Claude loads a verified copy of its own SDK version if one exists, and otherwise the version of the installation that last updated the shim.
- **A full restart is required** to start or stop loading the shim. A window reload is not enough.
- **Developer overrides are respected.** If `VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT` already points somewhere else, Fast Claude refuses to replace it and reports it in the status view.
- **macOS and Linux.** No environment variable is set automatically. Enable prepares the shim and shows the exact `launchctl setenv` (macOS) or `~/.config/environment.d/fast-opus.conf` (Linux) step to do yourself. After a restart, a VS Code that has the variable counts as *Active*, also when Fast Claude cannot see where you set it (for example a shell profile). Disable then shows the matching removal step.
- **The shim replaces VS Code's own SDK download and integrity check.** Fast Claude checks the same SHA-256, but it now owns the job of keeping the SDK current.
- **The Claude Code extension does not need this.** It has its own `/fast` command. The shim only affects VS Code's built-in Claude agent.
- **The Claude agent needs its own credential.** Without one it offers no Claude models of your own account, with or without the shim. **Fast Claude: Set Up** provides the key through `ANTHROPIC_API_KEY`.

## Estimated cost

A second status bar item right next to **$(zap) Fast Claude** shows today's estimated cost of fast-model usage on this machine. It counts:

| Source | What is counted |
| --- | --- |
| **Copilot Chat** | Every request to a Fast Claude model, at the speed that served it, from the token usage the API reports. |
| **Claude agent** and **Claude Code** | Requests served in fast mode by VS Code's Claude agent, the Claude Code extension and the Claude Code CLI. Fast Claude reads their token usage from Claude Code's session logs (`~/.claude/projects`, or `projects` in `CLAUDE_CONFIG_DIR`). Standard-speed requests are not counted. |
| **Test and benchmark** | **Test Fast Mode** and **Benchmark Fast vs Standard** runs. |

- **Prices.** Anthropic's list prices for the model and speed that answered. Cache writes cost 1.25x the input price (2x for the 1-hour cache that Claude Code can use). Cache reads cost 0.05x for Opus 5.5 and 0.025x for Fable 5.2.
- **Details.** Hover the item for a table of cost, requests and token counts (input, cache read, cache write, output): the last Copilot Chat request, since this window opened, today (also per source), this month, and the total since the last **Reset Estimated Cost**. **Show Status** lists the same totals and each source.
- **Storage.** Totals are kept in `%LOCALAPPDATA%\fast-opus\cost.json` (on macOS and Linux: `~/.local/share/fast-opus/cost.json`) and shared by all VS Code windows.
- **Timing.** Claude agent and Claude Code usage shows up within about a minute while a VS Code window is focused, and when a window gets focus. Usage logged before Fast Claude first counted, or before a reset, is not included.
- **Limits.** It is an estimate, and your Anthropic invoice is authoritative. Claude Code requests are priced at API list prices even when a claude.ai subscription pays for them. Discounts, data-residency surcharges and web search fees are not included.

## Commands

All commands are in the *Fast Claude* category.

| Command | What it does |
| --- | --- |
| Set Up (API Key, Claude Agent and Claude Code) | Asks once, then stores the key, shares it through `ANTHROPIC_API_KEY`, enables fast mode for the Claude agent and offers to quit VS Code (see [Set up in one step](#set-up-in-one-step)). |
| Set Anthropic API Key / Clear Anthropic API Key | Store or remove the key in secret storage. A new key also ends any standard-speed fallback. An `ANTHROPIC_API_KEY` that Fast Claude set is updated or removed with it. |
| Show Status | Both halves at a glance, with actions. |
| Test Fast Mode (Sends One Billed Request) | Asks for confirmation, then reports the served speed and tokens/s. |
| Benchmark Fast vs Standard (Sends Two Billed Requests) | Asks for confirmation, then compares output tokens/s at both speeds. |
| Reset Estimated Cost | Asks for confirmation, then clears the estimated cost totals. |
| Enable Fast Mode for Claude Agent | Sets up the shim and the environment variable (see above). |
| Disable Fast Mode for Claude Agent | Turns it off for new sessions and removes the environment variable. |
| Repair Claude Agent Shim | Re-verifies the SDK copy and regenerates the shim. |
| Show Log | The *Fast Claude* output channel. Secrets are redacted. |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `fastOpus.copilot.effort` | `high` | Default effort. The model picker overrides it per model. |
| `fastOpus.copilot.maxInputTokens` | `1000000` | Context budget of the long-context models such as **Claude Opus 5.5 (Fast, 1M)** (max 1,000,000). The regular models advertise 400,000. Set this to 400,000 or less to hide the long-context models and cap the regular ones. Copilot fills prompts up to the advertised size, so it doubles as a cost guard. |
| `fastOpus.copilot.maxOutputTokens` | `128000` | `max_tokens` per request (max 128,000). |
| `fastOpus.copilot.showThinking` | `true` | Stream summarized thinking. |
| `fastOpus.copilot.showStandardModel` | `false` | Also offer *Claude Opus 5.5 (Standard)*. |
| `fastOpus.fallbackToStandard` | `true` | Standard-speed retry and cooldown for Copilot requests. |
| `fastOpus.refusalFallback` | `true` | Server-side refusal fallback (`fallbacks: "default"`). |
| `fastOpus.baseUrl` | `""` | API base URL for the Copilot models. |
| `fastOpus.claudeAgent.fastMode` | `true` | Switch for the Claude agent shim (new sessions). |

All settings are application-scoped: they apply to every window, and a workspace's `.vscode/settings.json` cannot change them (for example raise the input budget or the effort). For the same reason Fast Claude also runs in untrusted workspaces (Restricted Mode).

## For other extensions

```ts
const api = await vscode.extensions.getExtension('local.fast-opus')?.activate(); // exports are undefined until activated
// api.apiVersion === 1, api.vendor === 'fast-opus', api.modelIds.fast === 'claude-opus-5-5-fast'
const options = { ...myAgentSdkOptions, ...api.agentSdkFastOptions() }; // { settings: { fastMode: true } }
const { copilot, claudeAgent } = await api.getStatus();
```

`agentSdkFastOptions()` returns `{ settings: { fastMode: true } }`. Merge it with care if you already pass `settings`.

## Uninstall

1. Run **Fast Claude: Disable Fast Mode for Claude Agent** (if you enabled it), then uninstall the extension.
2. Quit VS Code completely and start it again. VS Code runs the uninstall hook at that point. The hook removes the environment variable if it still points at the shim, removes `ANTHROPIC_API_KEY` if Fast Claude set it, and turns the shim's fast mode off.
3. Then delete `%LOCALAPPDATA%\fast-opus` (on macOS and Linux: `~/.local/share/fast-opus`). The files are kept until then because a running VS Code may still load them.

## Development

Requires Node.js 22 or later. The architecture, the VS Code facts the shim relies on and a module map are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

```sh
npm ci
npm run build        # tsc + esbuild -> dist/extension.js, dist/uninstall.js
npm test             # unit tests (node:test), no network beyond 127.0.0.1
npm run test:sdk     # shim + VS Code's cached real Claude Agent SDK + real CLI against a mock upstream
npm run test:vscode  # extension-host tests in an isolated VS Code instance
npm run test:all     # all of the above
npm run package      # builds fast-opus-<version>.vsix
```

- **Unit tests** run the real `@anthropic-ai/sdk` against a local mock SSE server with dummy keys. They cover request building, streaming, fallbacks and retries, the generated shim (both variants), the shim manager (with an injected environment variable setter, so the real user environment is never written), the store lock and settings validation.
- **`test:sdk`** needs VS Code's Claude SDK cache (`%APPDATA%\Code\agent-host\sdk-cache\claude\<version>\<target>`, created once VS Code's built-in Claude agent has been used) and skips without it. It hard-links that cache into a temp store and runs Claude Code fully isolated (temp `HOME`, `USERPROFILE` and `CLAUDE_CONFIG_DIR`, dummy key, mock base URL), in native and in Copilot-routed session shape.
- **`test:vscode`** expects VS Code at the default install path, `C:\Program Files\Microsoft VS Code\Code.exe`. Set `FAST_OPUS_TEST_CODE_EXE` to the path of another `Code.exe` (or VS Code executable) to test against a different install. It starts that VS Code with a temp user-data dir and extensions dir and all other extensions disabled, so your own VS Code profile is not touched. The user settings point `fastOpus.baseUrl` at the mock server and turn off the built-in Claude and Codex agents. The environment is built from an allowlist with a dummy `ANTHROPIC_API_KEY`, so real credentials never reach it. In test mode the extension keeps its shim files under its global storage and uses an in-memory environment variable store. *Enable Fast Mode for Claude Agent* is deliberately not run there.
- No test makes billed API calls.

## Privacy

Your API key is stored in VS Code's secret storage. **Set Up** also puts it into the user environment variable `ANTHROPIC_API_KEY`, after telling you so (see [Set up in one step](#set-up-in-one-step)); to recognize that value later, Fast Claude keeps a salted fingerprint of it, not the key, in `%LOCALAPPDATA%\fast-opus\api-key-env.json`. Fast Claude itself sends the key only to the configured API base URL and never writes it to logs. Log lines and error messages are redacted as a safety net (API keys, `Authorization` and `x-api-key` values including Basic credentials, key/token parameters and URL credentials). For the estimated cost, Fast Claude reads token counts, model names and timestamps from Claude Code's session logs; it never changes those logs and stores only totals. Fast Claude collects no telemetry.

## License

MIT
