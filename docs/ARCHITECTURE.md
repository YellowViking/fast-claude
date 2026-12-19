# Fast Claude architecture

This document is for contributors. It explains how Fast Claude works, which facts about VS Code and Claude Code it relies on, and how the code and tests are organized. For installation and usage, see the [README](../README.md).

Fast Claude is a VS Code extension (VS Code 1.150+) that makes **Claude Opus 5.5 fast mode** (`speed: "fast"`) available in three places:

| Surface | Mechanism |
| --- | --- |
| **GitHub Copilot Chat** (and any `vscode.lm` caller) | A Language Model Chat Provider (vendor `fast-opus`) that calls the Anthropic Messages API directly with `speed: "fast"`. |
| **VS Code's built-in Claude agent** (the agent host, which runs `@anthropic-ai/claude-agent-sdk`) | An **SDK shim**. VS Code loads the Claude Agent SDK from `$VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs` when that environment variable is set. The shim re-exports the real SDK and adds the documented flag-settings opt-in `settings.fastMode = true` to the `query()`, `startup()` and `prewarm()` options. Claude Code then decides per model whether to send `speed`, and handles fast-mode 429 cooldown and fallback itself. |

| **Claude Code** (extension and command line) | Four **picker rows** in Claude Code's user settings file, plus a **local proxy** in the extension host that the same file points `ANTHROPIC_BASE_URL` at. The proxy sends a row's requests as the real model with `speed: "fast"` and forwards everything else unchanged. |

The three parts share nothing at runtime except the logger and the settings they read.

**One code path for every OS.** Windows, macOS and Linux run the same modules and go through the same states. What an operating system forces to differ sits behind three small seams, each chosen by `process.platform` in one place and injectable in tests:

| Seam | Windows | macOS | Linux |
| --- | --- | --- | --- |
| `UserEnvVar` (`shim/envVar.ts`): where a user environment variable is kept | `HKCU\Environment` | `launchctl setenv` plus a LaunchAgent for the next login | an `environment.d` file |
| `apiKeyHelperFor` (`claudeCode/settings.ts`): Claude Code's sign-in entry | a `cmd` line | a `/bin/sh` line | a `/bin/sh` line |
| `restartHint` / `restartStep` (`shim/envVar.ts`): how the user applies a changed environment | quit and start VS Code | quit and start VS Code | log out and back in |

Paths (`shim/paths.ts`, `installKeyFor`), the SDK target and the name of the Claude Code binary also depend on the OS, as they always did. Nothing else asks which OS it runs on.

## Why a provider and a shim, and a proxy only for Claude Code

Earlier proxy-based approaches put a local HTTP proxy between the client and the API (via `ANTHROPIC_BASE_URL`), or injected `speed` into every Claude Code request (via `CLAUDE_CODE_EXTRA_BODY`). Both have structural problems:

- **Wrong requests get `speed`.** A blanket injection also hits models without fast mode (Sonnet, Haiku, small-fast background calls). Those requests fail, or have to be remapped to Opus at a higher price.
- **Fallback is duplicated or lost.** The proxy has to guess at fast-mode 429s and cooldowns, which Claude Code already handles when it knows fast mode is on.
- **A process sits in the request path.** If the proxy is down, every session that points at it breaks. The proxy also sees every credential and every prompt.
- **Global side effects.** Rewriting `ANTHROPIC_BASE_URL` in a shared extension host, or in `~/.claude/settings.json`, reroutes other extensions and every Claude Code session.

Fast Claude avoids all of this:

- **Copilot.** The provider is an ordinary `vscode.lm` provider that owns its requests end to end. It sets `speed` only for its own fast model and implements its own fallback policy. It always passes the base URL explicitly, so an inherited `ANTHROPIC_BASE_URL` cannot capture its traffic.
- **Claude agent.** The shim does not touch traffic at all. It only flips Claude Code's official fast-mode opt-in. Claude Code then applies its own per-model capability check, cooldown and fallback. Nothing runs in the request path, and Copilot-routed sessions are passed through unchanged.

**Claude Code is the exception** (Part C). There is no shim point there: the Claude Code extension starts its own CLI, and that CLI's fast mode is refused when Anthropic reports fast mode as disabled for the organization in Claude Code. A picker row for a fast variant is possible, but Claude Code sends the row id as the model and no `speed`, so something has to translate it. That is a proxy, as in the older Mac setup (`mac-proxy/`). It is opt-in, and it is built to limit the problems above:

- `speed` is added only to requests that name one of Fast Claude's rows. Every other request is forwarded byte for byte.
- The fallback is small and explicit: one standard-speed retry on a fast 429 or 529, then a cooldown.
- The proxy does sit in the request path, and it does see every credential and prompt of Claude Code. It listens on `127.0.0.1` only, stores nothing, and forwards to `https://api.anthropic.com` only. When it is down, Claude Code cannot reach the API; the confirmation, the status view and the README say so.
- `ANTHROPIC_BASE_URL` is written to Claude Code's settings file, not to the environment, so it reroutes Claude Code and nothing else. Fast Claude's own provider ignores it.

## Part A: Copilot language model provider (`src/provider/`)

Everything except `vscodeProvider.ts` is VS Code-free (conversion, request building, stream translation, fallback state machine), so it runs under plain Node in unit tests. VS Code part classes reach the core through a small `PartFactory` interface.

### Models

- **Fast model**
  - id `claude-opus-5-5-fast`, name `Claude Opus 5.5 (Fast)`, family and version `claude-opus-5-5`.
  - The id starts with `claude-opus-5`, so Copilot picks its Opus 5 prompt and Anthropic resolver.
  - `capabilities: { toolCalling: true, imageInput: true }`. `detail` and `tooltip` mention fast mode and the $8/$40 per MTok price.
  - `maxInputTokens` and `maxOutputTokens` come from settings.
- **Standard model** (only with `fastOpus.copilot.showStandardModel`): id `claude-opus-5-5-standard`, name `Claude Opus 5.5 (Standard)`, same family. It never sends `speed`.
- Both send `model: "claude-opus-5-5"` to the API.
- **Runtime-only fields.** VS Code 1.150's extension host copies `configurationSchema` without an API proposal check. Fast Claude adds a `reasoningEffort` enum (`low`..`max`, default from settings), so the picker shows a *configure model* submenu. `reasoningEffort` is VS Code 1.150's standard key: the agent host's BYOK bridge reads `configurationSchema.properties.reasoningEffort` to offer effort levels and forwards a session's choice as `modelConfiguration.reasoningEffort`, and managed defaults only know that key. These fields are declared optional in `src/vscode-runtime.d.ts`. `enabledApiProposals` is never used, because stable VS Code empties it for marketplace extensions.
- **Never set** `capabilities.editTools`, `apiType` or `adaptiveThinking`. In 1.150 each of them requires a proposal and throws, which blanks the vendor's whole model list.
- The models are always listed, even with no credentials. A missing key fails at request time with `Run "Fast Claude: Set Anthropic API Key"`.

### Credentials and client (`client.ts`)

- `new Anthropic({ apiKey: stored ?? undefined, baseURL, maxRetries: 2, timeout: 10 min })`. The client is cached while the key and base URL stay the same.
- With no stored key (VS Code secret storage), the SDK resolves `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or the `ant` profile.
- `baseURL` is always passed explicitly (`fastOpus.baseUrl`, else `https://api.anthropic.com`). `config.ts` accepts only an absolute http(s) URL without user info, query or fragment, and otherwise falls back to the public API and reports the problem.
- `@anthropic-ai/sdk` 1.18 sends `anthropic-version: 2026-10-21`. That version has no `temperature`/`top_p`/`top_k`. Nothing from Copilot's `modelOptions` is spread into the request body. Only `effort`/`reasoningEffort` are read; `_`-prefixed Copilot-internal keys are skipped and anything else is logged as ignored.

### Request (`request.ts`, `convert.ts`)

- **Endpoint.** With `fastOpus.refusalFallback` on: `client.beta.messages.stream(params, { signal, maxRetries })` with `betas: ['server-side-fallback-2026-07-01']` and `fallbacks: 'default'`. Otherwise `client.messages.stream`. With `fallbacks: "default"` no entry sets `speed`. Each fallback attempt runs fast only where the fallback model supports it, so `speed: "fast"` is never forced onto a model that cannot take it.
- `max_tokens` from `fastOpus.copilot.maxOutputTokens`. Requests always stream.
- `speed: "fast"` only for the fast model while the speed state is `fast`. Standard requests omit `speed` entirely.
- `thinking: { type: 'adaptive', display: 'summarized' | 'omitted' }` (from `showThinking`). Opus 5.5 rejects `disabled` and `budget_tokens`.
- `output_config: { effort }`. Precedence: `modelConfiguration.reasoningEffort`, then `modelConfiguration.effort` (older callers), then `modelOptions`, then the setting (default `high`; the API default for Opus 5.5 is `medium`). VS Code's utility value `none` is not a valid effort and is ignored.
- `cache_control: { type: 'ephemeral' }` at the top level (automatic caching).
- **System.** Every System-role message (role value `3` at runtime, not in the stable enum) is joined in order into top-level `system`. Text parts only.
- **Tools.**
  - Names are sanitized to `^[a-zA-Z0-9_-]{1,64}$`, with a reverse map so tool calls report the caller's original name. Collisions get a numeric suffix. `input_schema` defaults to `{ type: 'object', properties: {} }`, and a `$schema` key is dropped.
  - Tool-call ids: one per-request map from the caller's id to the API id, assigned in history order, so the replayed prefix stays byte-identical across requests. Ids that differ only in invalid characters get a suffix instead of colliding. `tool_use.id` and `tool_result.tool_use_id` share the map.
  - `tool_choice: { type: 'auto' }`. Opus 5.5 returns 400 on `any`/`tool`.
  - **Required tool mode** (`toolMode === 2`): a trailing `{ role: 'system', content: 'You must respond by calling one of the provided tools.' }` is appended after the last user message (supported on Opus 5.5 without a beta). VS Code does not carry the nudge into the next request, so the last block of the final user turn also gets `cache_control: { type: 'ephemeral' }`. The reusable cache entry then ends before the nudge. A reply without a tool call (and not a refusal) is reported as an error.
  - With no tool definitions, `tool_use` / `tool_result` blocks in the history are rewritten as text (`(Called tool "x" with input {...})`, `Tool result (id): ...`). The API may reject tool blocks in a request that defines no tools, for example a summarization request that replays an agent conversation.
- **Messages.**
  - Text parts; data parts in user turns: PNG/JPEG/GIF/WebP become base64 image blocks (`image/jpg` is normalized to `image/jpeg`), other image types become a one-line text note, PDFs become document blocks, JSON/text become text. Copilot-internal mimes (`cache_control`, `stateful_marker`, `usage`, `context_management`, `thinking`, `phase_data`) are dropped.
  - Tool-result content can be text parts, data parts or prompt-tsx JSON objects. Text is extracted; raw JSON is never dumped.
  - **Pairing repair.** A `tool_use` without a result gets a synthetic `tool_result` with `is_error: true` and `"Tool call was cancelled."`. An orphan `tool_result` becomes text. Tool results are moved to the front of their user turn.
  - Consecutive same-role messages are merged; empty messages are dropped.
  - **Start and end on a user turn.** A history that starts with the assistant gets a leading user `"(conversation continues)"`. Opus 5.5 rejects assistant prefill, so a history that ends with the assistant gets a trailing user `"Continue."`. Nothing is dropped, so the replayed history stays cache-friendly.
  - **Thinking is never replayed.** Every thinking part is stripped from history (dropping all prior thinking is allowed for Opus 5.5). Block order is otherwise preserved.

### Stream to response parts (`stream.ts`)

- `text_delta` becomes `LanguageModelTextPart`.
- `thinking_delta` becomes `LanguageModelThinkingPart` when that class exists at runtime (it is proposal-only in the typings). The id is `<messageId>-thinking-<index>`. A closing empty part with metadata `{ vscode_reasoning_done: true }` ends each thinking block (Copilot's convention).
- **Tool calls are buffered.** `input_json_delta` is accumulated, and `LanguageModelToolCallPart(id, originalName, input)` is emitted only after the stream ended with stop reason `tool_use` or `end_turn`. Invalid or non-object JSON is an error and nothing runs. On `max_tokens` / `model_context_window_exceeded` with a pending call, the error says the output was truncated. Any other stop reason with a pending call is also an error.
- **Incomplete streams.** A stream that ends without a stop reason (a proxy or server cut; the SDK does not raise) throws `FastOpusError('incomplete')`. Nothing from it runs and no usage part is emitted.
- **Notices.** `refusal` ends with a short notice (including `stop_details.category` if present), and its tool calls never run. `max_tokens` and `model_context_window_exceeded` without a pending call end with a short note. A reply with neither text nor tool calls (thinking only) gets a short notice, because Copilot would otherwise show "No response from language model".
- **Refusal fallback.** A `fallback` content block clears buffered tool calls (they came from the declined model) and announces the new model. Sticky-routed later turns carry no such block: when `message_start` names a model other than `claude-opus-5-5`, or `usage.iterations` contains a `fallback_message` entry, the fallback model is announced once before the first content.
- **Usage.** A `LanguageModelDataPart` with mime `usage` and JSON `{ prompt_tokens, completion_tokens, total_tokens, prompt_tokens_details: { cached_tokens } }`. `prompt_tokens` includes cache reads and writes. `message_delta` counters are cumulative but may be omitted or null; only a number replaces the `message_start` value, because Copilot drops the part unless every count is a number.
- `usage.speed` is read from `message_start` (the speed that actually ran) and reported in the status UI, not the requested speed.
- **Cancellation.** The `CancellationToken` is linked to an `AbortController`. A cancelled request finishes quietly, without an error.

### Fast fallback state machine (`fastState.ts`, loop in `chat.ts`)

`FastSpeedState` is pure (injectable clock). States: `fast`, `cooldown { until, reason }`, `standard-only { reason }`.

- With `fastOpus.fallbackToStandard` on, the fast attempt runs with SDK `maxRetries: 0`. With it off, the request uses normal SDK retries (2) and none of the following applies.
- **Precondition for every retry:** nothing has been reported to progress yet. After output started, errors surface as-is.
- **Short 429.** A 429 whose `retry-after-ms` / `retry-after` is at most 3 s is waited out once (abortable) and retried **fast**, because a speed switch would discard the fast prompt cache.
- **Falls back to one standard retry** (with `maxRetries: 2`) on:
  - a 429 (`RateLimitError`), except spend-limit errors (`EnforcedSpendLimitReached`, `ContractSpendLimitReached`, or an `error_code` matching `spend_limit`), which are reported as errors;
  - a 529 / `overloaded_error`;
  - a speed rejection: a 400 `invalid_request_error` (or untyped) or a 403 `permission_error` whose message matches `/\bspeed\b|fast[ -]mode/i`. There is no documented error code, so the match is trusted only once the standard retry of the same request succeeds. If that retry fails too, the state stays `fast`.
- **Transient failures** are retried at **fast** speed, up to 2 times, without changing the state: connection errors and timeouts, 408, 409, 5xx except 529, in-stream `api_error`/`timeout_error`, and an incomplete stream. Delay: `retry-after` when it is at most 60 s, else 0.5 s then 1 s (with jitter). Each retry's failure is classified again, so a 429 on a retry still falls back.
- **Sticky states** (fast and standard do not share the prompt cache, so flapping per request is avoided):
  - After a 429/529: `cooldown` for `retry-after` (default 60 s, clamped to 1 s .. 15 min). A 429 right after the short wait above gets at least 60 s.
  - After a verified speed rejection: `standard-only`.
  - An expired cooldown flips back to `fast` on the next read.
- **What clears the state** (`refresh`): a new or removed API key, or a `baseUrl` change, resets everything (also the refusal-fallback memory and the client cache). A `fallbackToStandard` change resets everything. Any other Copilot setting change clears `standard-only` but keeps a running cooldown. A **Test Fast Mode** run served fast resets everything.
- `onDidChangeSpeedState` fires on every change and drives the status bar.

**Rejected refusal-fallback beta.** A 400 whose message names `server-side-fallback-2026-07-01` or `fallbacks` is retried once on the plain endpoint at the same speed. The rejection is remembered for the session (`RefusalFallbackSupport`, reset on a base URL or key change), and the log names `fastOpus.refusalFallback`. It is never classified as a speed problem.

### Token count (`tokenCount.ts`)

`provideTokenCount` never calls the API. It is a local estimate: `ceil(chars / 3.5)` over text, tool calls and tool results. A supported image counts as a fixed 1600 tokens. A PDF counts 3000 per page, where pages are counted from `/Type /Page` objects, else estimated at about 50 KB per page, at most 600 pages. Parts the converter never sends count as nothing (Copilot-internal mimes and unsupported binary data). An unsupported image counts as its one-line note.

### Billed probes (`probe.ts`)

- **Test Fast Mode**: one `messages.stream` request (`max_tokens: 64`, effort `low`, thinking omitted, `maxRetries: 0`, `speed: "fast"`). It reports `usage.speed`, output tokens and duration. Served fast resets the speed state.
- **Benchmark**: the same ~600-word prompt at fast, then standard speed (`max_tokens: 2000`, effort `low`, `maxRetries: 0`, no refusal fallback). Tokens per second are measured from the first streamed delta, so time to first token is excluded.
- The commands ask for modal confirmation first, offer to set a key when none is stored or in the environment, and return quietly when cancelled.

## Part B: Claude Agent SDK shim (`src/shim/`)

### Verified VS Code 1.150 agent-host facts

These were verified in VS Code 1.150's `out/vs/platform/agentHost/node/agentHostMain.js`. The shim mirrors them; when VS Code changes them, the shim must follow.

- **SDK override.** The agent host loads the SDK via `process.env.VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT`: `import(pathToFileURL(join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs')))`. When the variable is set, `resolveInstalledSdkRoot`/`loadSdkRoot` return it directly and never download. Otherwise the SDK comes from the downloader cache at `<userDataPath>/agent-host/sdk-cache/claude/<version>/<target>`. VS Code does not log that it used the override.
- **Environment.** The agent host process env is `{...deepClone(process.env), ...}` of the main process. A **user-level** environment variable therefore reaches it after a **full** VS Code restart (a window reload is not enough). The extension host's `process.env` inherits it too, which is how Fast Claude detects whether the shim is active.
- **product.json.** `<appRoot>/product.json` contains `agentSdks.claude = { version, urlTemplate, integrityByTarget }`, for example `version: "0.3.304"`, `urlTemplate: "https://main.vscode-cdn.net/agent-sdk/claude/0.3.304/{sdkTarget}.tgz"`, and `integrityByTarget: { "win32-x64": "<sha256 hex>" }`. The integrity value must be 64 lowercase hex characters. Only `{sdkTarget}` is substituted in the URL template, and any other placeholder is an error (`product.ts`).
- **Target.** `<platform>-<arch>` for platform `linux`/`darwin`/`win32` and arch `x64`/`arm64`, with `linux-<arch>-musl` on musl libc, because the Claude SDK has a separate musl package (`sdkTarget.ts` quotes the minified original).
- **Archive layout.** VS Code extracts the tgz with `tar.x({ file, cwd })` into the target dir without stripping, so the archive root holds `node_modules/` directly.
- **`.complete` marker.** Each cache dir holds a `.complete` file whose exact content is `v1:<sha256>\n` (the archive's SHA-256). A dir counts as complete only when the marker matches and `node_modules` is a directory. Fast Claude uses the same convention for its own store.
- **SDK members the agent host calls:** `query`, `startup`, `tool`, `createSdkMcpServer`, `deleteSession`, `forkSession`, `getSessionMessages`, `getSubagentMessages`, `listSubagents`, `listSessions`, `getSessionInfo`. Sessions start with `startup({ options })`, which returns a warm query; `query(...)` is also used.
- **Options shape.** Agent-host options include `settings: { env: {...}, deniedMcpServers? }` as an **object**, and `settingSources: ['user', 'project', 'local']`. Later the agent host calls `applyFlagSettings({ effortLevel })`, which **merges** into the flag layer (per `sdk.d.ts`), so the injected `fastMode` survives.
- **Native vs proxy sessions.** The agent host routes a session either through GitHub Copilot (transport kind *proxy*) or through the user's own Anthropic account (*native*). For proxy sessions it puts the Copilot proxy's `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` into `settings.env`. Native sessions have neither.
- **Native account check** (verified in VS Code 1.151). The agent host lists native Claude models only when `accountInfo()` of a model-listing query reports a credential: a non-first-party `apiProvider`, a `tokenSource` other than `none`, or any `apiKeySource`. That query and native sessions run with the agent host's whole `process.env`, so `ANTHROPIC_API_KEY` in the user environment is enough: the real SDK 0.3.304 then reports `apiKeySource: "ANTHROPIC_API_KEY"`, and without a credential `tokenSource: "none"` (zero models). Copilot-routed sessions get a minimal env with `ANTHROPIC_API_KEY` removed.
- The agent host sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` in `settings.env`.
- The real `sdk.mjs` resolves its native binary with `createRequire(import.meta.url)`, so importing the real module **in place** (from the store) works.

### Claude Code fast-mode gate

Verified in CLI 2.1.304 (bundled with SDK 0.3.304) and with the real SDK and CLI in `test:sdk`:

- Non-interactive sessions other than `claude-vscode` get `sdk_opt_in_required` unless `flagSettings.fastMode === true`. That is exactly the opt-in the shim adds.
- Fast mode also requires a first-party provider (decided by the credential slots, not by the base URL) and `CLAUDE_CODE_DISABLE_FAST_MODE` unset.
- The model must carry the catalog `fast_mode` capability or contain `opus-4-8`/`opus-5`. Claude Code therefore sends `speed: "fast"` for Opus 5.5 and not for, say, Sonnet.
- CLI 2.1.352 (SDK 0.3.352, loaded with `fastOpus.claudeAgent.sdkVersion`) also sends `speed: "fast"` for `claude-fable-5-2` and gives it a 1M context window; 2.1.304 reports that model as unrecognized, with 200K and no speed. Opus, Sonnet and Copilot-routed sessions behave the same in both.
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` skips Claude Code's org-level fast-mode availability check, and Claude Code then treats the explicit flag-settings opt-in as sufficient. **No `CLAUDE_CODE_SKIP_*` variables are needed**, and the shim sets none.

**Proxy-mode pass-through.** If the shim added `fastMode` to a Copilot-routed session, the bundled CLI would send `speed: "fast"` to the Copilot proxy, which forwards it to Copilot's API. The shim therefore never touches a session whose `settings.env` has `ANTHROPIC_BASE_URL` or `ANTHROPIC_AUTH_TOKEN`. It passes the options through unchanged and logs `skipped: "copilot-routed"`. The integration test verifies this with the real SDK and CLI.

### On-disk layout

`<home>` is `%LOCALAPPDATA%\fast-opus` on Windows and `$XDG_DATA_HOME/fast-opus` (default `~/.local/share/fast-opus`) elsewhere (`paths.ts`). It is overridable for tests.

```
<home>/sdk-store/claude/<version>/<target>/node_modules/@anthropic-ai/...   the real SDK
<home>/sdk-store/claude/<version>/<target>/.complete                         "v1:<sha256>\n", same convention as VS Code
<home>/sdk-store/claude/<version>/<target>.npm/{node_modules/...,.complete}  a newer version assembled from npm; marker "v1:<npm key>\n"
<home>/claude-sdk-shim/                                                      the env var points here
<home>/claude-sdk-shim/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs       generated shim
<home>/claude-sdk-shim/node_modules/@anthropic-ai/claude-agent-sdk/package.json  {"name":"@anthropic-ai/claude-agent-sdk","version":"<real>+fast-opus","type":"module","main":"sdk.mjs","exports":{".":"./sdk.mjs"}}
<home>/claude-sdk-shim/fast-opus-shim.json   {"schema":1,"fastMode":true,"sdkVersion":"...","sdkPath":"...","generatedBy":"fast-opus@x.y.z"}
<home>/claude-sdk-shim/installs.json         {"schema":1,"installs":{"<instanceKey>":{sdkVersion,sdkPath,marker?,wanted?,note?,checkedAt?,sha256,shippedVersion,vscodeCacheRoot,appRoot,seenAt}}}
<home>/claude-sdk-shim/instances/<id>.json   {"schema":1,"instance":"<instanceKey>","fastMode":true}: fast mode as one VS Code instance set it
<home>/claude-sdk-shim/loaded/<pid>.json     written by sdk.mjs: {pid,ppid,mainPid,host,install,instance,sdkVersion,root,at}
<home>/claude-sdk-shim/shim.log              JSON lines written by sdk.mjs, rotated to shim.log.1 above 256 KB
<home>/claude-agent-disabled.json            exists after Disable (or uninstall) until Enable
<home>/claims/<name>.json                    first-come claims, so one window tells the user what all of them found
<home>/claims.lock/owner.json                cross-process lock: replacing a claim whose lifetime is over
<home>/store.lock/owner.json                 cross-process lock: store, shim generation, GC
<home>/config.lock/owner.json                cross-process lock: read-modify-write of fast-opus-shim.json
<home>/claude-code.lock, api-key-env.lock    cross-process locks: Claude Code's settings file, the key variable
```

- **Store copy.** The SDK is hard-linked from VS Code's own cache when that cache's `.complete` marker matches the SHA-256 in `product.json`. Files are copied when hard links fail. Otherwise the archive is downloaded from `urlTemplate`, SHA-256-verified (size capped at 1 GB) and extracted. VS Code's cache is only ever read.
- **npm copy** (`npmRegistry.ts`, `ensureNpmSdkInStore`). For `fastOpus.claudeAgent.sdkVersion` = `latest` or `x.y.z`, `resolveNpmSdk` reads `https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/<spec>` (20 s timeout) and then the manifest of `@anthropic-ai/claude-agent-sdk-<target>` at the same version, which the SDK package must list under `optionalDependencies`. Only release versions (`x.y.z`), tarball URLs on the registry origin and sha512 integrity values are accepted. Both tarballs are downloaded, compared with their sha512, and extracted with `strip: 1` into `node_modules/@anthropic-ai/<package>` of a temp sibling, which gives the layout of VS Code's archive (the real `sdk.mjs` imports only Node built-ins and its own chunks, so the SDK's peer dependencies are not needed). Each `package.json` must name the expected package and version. The marker key is the SHA-256 of `npm\n<version>\n<sdk integrity>\n<binary integrity>`, so a copy made from other tarballs never passes as this release.
- **`fast-opus-shim.json`** is the live config. `sdkVersion`/`sdkPath` belong to the instance that generated the shim and serve as the default for unknown ones. `fastMode` is the shared value: what instances without a file of their own go by.
- **`installs.json`** registers every VS Code instance that uses the shared shim. The `instanceKey` is `<installKey>|<user data dir>` (`instanceKeyFor`): `installKey` is `dirname(process.execPath)` (lowercased on Windows), or on macOS the `.app` bundle (the extension host and the agent host are different helper apps inside it); the user data dir has forward slashes, no trailing slash, and is lowercased on Windows. Stable, Insiders, portable copies and `code --user-data-dir` share one env var and one shim root, and each has its own settings, so each one registers its SDK version. Records an older Fast Claude wrote under the `installKey` alone are still read, and dropped when the instance they belong to (same `vscodeCacheRoot`) regenerates. Fields this version does not know are kept when the file is rewritten. Records not refreshed for 60 days are dropped; a record's `seenAt` is refreshed at most weekly. For a version chosen with `fastOpus.claudeAgent.sdkVersion`, `sdkVersion`/`sdkPath` name the npm copy and `marker` is its `.complete` key; `wanted` is the setting the record was made for, `checkedAt` the last npm lookup, and `note` the reason the wanted version is not in use. `sha256` and `shippedVersion` always belong to the version VS Code ships.
- **`instances/<id>.json`** (`<id>` = the first 16 hex digits of the SHA-256 of the instance key) holds the fast mode one instance asked for. Each instance writes only its own file, so instances with different `fastOpus.claudeAgent.fastMode` settings do not overwrite each other. Files of instances without an install record are removed by GC.
- **`loaded/<pid>.json`** is written by the shim when a process imports it, and removed when that process exits normally. `mainPid` is `VSCODE_PID`, which VS Code sets to its main process in every child. The manager uses the records for GC and for `loadedSdkVersion`; records whose process, or whose main process, is gone are deleted by GC (VS Code ends the agent host without an exit event, and process ids are reused).
- **`claude-agent-disabled.json`** makes Disable global and lasting (see the rules below).
- **`shim.log`** lines: `at`, `fn` (`query`/`startup`/`prewarm`), `pid`, `model` (sanitized), `fastMode` (applied or not), `skipped` (`copilot-routed`), `sdk` (loaded version) and `expectedSdk` (when it differs from the loaded one; not for a version chosen on purpose). The log is shared by every instance; `pid` tells which agent host wrote a line.

### Generated shim (`shimFiles.ts`)

`sdk.mjs` is ESM with no dependencies beyond Node built-ins. There are two variants:

- **Dynamic** (used when the real `sdk.mjs` ends in one parseable `export { a as b, ... }` list that contains every member the agent host calls). The module embeds the install registry and at load time picks the SDK copy for this process: the record of its instance key (the agent host is started with `--user-data-dir <dir>`), else a record under its `installKey` alone, else another record of the same installation, else the default record. A record that was not made for this process is not *its own*: a version chosen in it is skipped, and the store copy of `shippedVersion` is tried before the record's copy. Then it runs `const real = await import(<that copy>)` and `export const { <names> } = real`, where the names are the union of all registered copies' exports (and of the fallback copy of VS Code's version). Candidate order:
  0. A version chosen on purpose (this installation's own record has a `marker`), while it is newer than the version the running VS Code's `product.json` expects, or that version is unknown. It must carry its marker. If it does not qualify, the version VS Code expects comes next (step 1) even when the versions are equal.
  1. When the running VS Code's `product.json` (via `process.resourcesPath`, else the recorded `appRoot`) expects a different version than the one registered: a verified copy of that version in the store, then in VS Code's own cache.
  2. This installation's registered store copy.
  3. VS Code's cache of that version.
  4. Any other registered copy.
  5. Finally the registered path, unverified (the import then fails as it would have without the shim).

  Candidates with a known SHA-256 must carry the matching marker. A copy counts only when `sdk.mjs` and the native binary are present. `export const __fastOpus = { selected, installKey, instance }` exposes the choice for tests and diagnostics.
- **Static** (fallback when the export list cannot be parsed): `import * as real from '<file URL>'; export * from '<file URL>';`. Local exports shadow star exports.
- Both re-export `default` when the real module has one.
- The second line of `sdk.mjs` is `// fast-opus-shim-template: <n>` (`SHIM_TEMPLATE`). `ensureUpToDate` regenerates a shim whose revision differs, so a template change reaches existing installs without a version bump. A shim without the line counts as revision 1.

`query(params)`, `startup(params)` and `prewarm(params)` (when the real SDK has it) wrap the options:

- Fast mode is decided **at call time**, so toggling it needs no restart (it applies to sessions started afterwards): off while `claude-agent-disabled.json` exists; else the value in this instance's `instances/<id>.json`; else `fastMode` of `fast-opus-shim.json`.
- Any config read error means pass-through: no surprise cost.
- When fast mode is on, `options.settings` becomes `{ ...settings, fastMode: true }`. `settings` may be an object, a JSON string, or a path to a JSON file (resolved against `options.cwd`). On a parse failure the options pass through.
- Copilot-routed sessions are passed through (see above).
- Only the options object and `params` are shallow-copied. Functions, hooks, the prompt and the abort controller are preserved as-is, and the caller's object is returned unchanged when nothing changes.
- Logging to `shim.log` never throws. No config, settings or logging problem can make a call fail.

### User environment variable (`envVar.ts`)

- Interface `UserEnvVar { get, set, unset }`, injected in tests so they never write the real user environment. Every OS has an implementation that does all three, so no caller has a "do it yourself" branch. `createDefaultUserEnvVar` picks one.
- **Windows:** PowerShell `[Environment]::SetEnvironmentVariable(name, value, 'User')`, which persists to `HKCU\Environment` and broadcasts `WM_SETTINGCHANGE`. It runs via `execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])`, with name and value passed through environment variables of the child, never interpolated into the script. `get` reads the User scope.
- **macOS** (`createMacUserEnvVar`): `launchctl setenv` / `unsetenv` change the environment launchd gives to programs it starts from now on (the Dock, Finder, Spotlight), with name and value as arguments of their own; `get` is `launchctl getenv`. That does not survive a reboot, so `set` also keeps a LaunchAgent, `~/Library/LaunchAgents/local.fast-opus.env.plist` (`RunAtLoad`), that repeats it at every login:
  - Its program is a four-line script Fast Claude writes to `<home>/Fast Claude Environment` (macOS lists a login item under the name of its program). The script gets the name/value pairs as arguments and runs `/bin/launchctl setenv "$1" "$2"` for each. Values are never part of a script.
  - The plist is the list of variables Fast Claude set. It has mode 0600 because one of them may be the API key. `unset` takes a variable out; with the last one the plist and the script are deleted and the job is booted out (`launchctl bootout gui/<uid>/local.fast-opus.env`).
  - The file is written before `launchctl setenv` runs and restored when that fails, so a variable is either set now and at login, or neither.
  - The job is not bootstrapped when it is written: the variable is already set for this login, and launchd loads the file by itself at the next one.
  - `launchctl setenv` takes the value as an argument, so while it runs (now, and once at each login) the value is in that process's argument list, which other accounts on the same Mac can read with `ps`. There is no other interface for a per-session variable on macOS.
- **Linux, and any other OS** (`createLinuxUserEnvVar`): one `NAME="value"` line per variable in `$XDG_CONFIG_HOME/environment.d/fast-opus.conf` (mode 0600), which the systemd user manager reads at login. Lines for other variables are kept, and the file is deleted with its last line. A value that `environment.d` would expand or unquote (`"`, `\`, `$`, a backquote) is refused; a path under the home directory and an API key have none.
- The macOS and Linux stores are read-modify-write files, so their changes are serialized between VS Code windows by `<home>/user-env.lock`. On Windows the registry does that.
- All three refuse an invalid name and an empty value; the two file stores also refuse control characters.
- **What `get` cannot see.** On macOS and Linux a variable exported in a shell profile reaches a VS Code started from that shell without being in the store. Such a VS Code reports `disabled-pending-restart` (the process has the variable, the store does not) until Enable is run once, which records it in the store.

### API key in the user environment (`apiKeyEnv.ts`)

`ApiKeyEnv` puts the stored key into the user variable `ANTHROPIC_API_KEY` through the same `UserEnvVar`, so the Claude agent's native account check passes. Claude Code reads the variable through the `apiKeyHelper` entry of Part C; the variable alone does not sign the Claude Code extension in.

- **Ownership.** `share(key)` writes `<home>/api-key-env.json` with a random salt and an HMAC-SHA-256 of the key, never the key. The variable counts as Fast Claude's only while its value still matches that fingerprint, so a value the user set or edited is never replaced (`share` returns `foreign`) or removed (`unshare` returns `kept`).
- `updateIfOwned(key)` follows a changed stored key; `unshare()` is used by Clear API Key and the uninstall hook.
- `share`, `updateIfOwned` and `unshare` change the variable and the marker together under `<home>/api-key-env.lock`, so two windows running Set Up at once cannot leave a marker that does not match the variable.
- `status()` reports the user variable (`absent` / `owned` / `foreign`) and whether this process already has `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`.

### Manager (`shimManager.ts`)

`ClaudeAgentShimManager` is VS Code-free. The extension passes in `appRoot`, `userDataPath` (derived from `context.globalStorageUri` in `hostPaths.ts`), `logsDir`, `extensionVersion` and, in tests, `home`, `envVar`, `processEnv`, `fetchImpl`, `sdkTarget`, `execPath`, `mainPid`, `isAlive`, `lockStaleMs` and `now`.

Every VS Code window has its own extension host and so its own manager. Its queues, its `inflight` set and its remembered toggle are per window; everything windows and instances must agree on is on disk, under a lock or written in an order that needs none. `mainPid` (`VSCODE_PID`, else the parent process) identifies the VS Code instance: the same for all its windows and for its agent host.

**States** (`ShimStatus.state`):

| State | Meaning |
| --- | --- |
| `not-installed` | Env var unset and not loaded by this process. |
| `pending-restart` | User env var points at the shim root, but this VS Code process does not have it yet. |
| `active` | `process.env.VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT` is the shim root. |
| `disabled-pending-restart` | Env var removed, but this process still has it. |
| `foreign-override` | The env var points somewhere else (a developer override). Fast Claude never touches it. |
| `error` | The env var could not be read, or the shim/store files the env var depends on are missing or damaged. |

`ShimStatus` also carries `fastMode` (as this instance's agent host applies it), `expectedSdkVersion`, `shimSdkVersion` (registered for this instance: what its agent host loads at its next start), `loadedSdkVersion` and `loadedPid` (what its running agent host has loaded, and that process: the newest live `loaded/` record whose `mainPid` or `ppid` is this instance's main process), `sdkTarget`, `shimRoot`, `lastActivity` (from the `shim.log` tail, of this instance's agent host when it is known), `agentHostConfirmed` (`agenthost.log` of this session mentions the shim root, or the shim logged activity after that log was created), `wantedSdkVersion`, `sdkCheckedAt` (when npm was last asked for it) and `sdkChosen` (the shim's version is newer than VS Code's on purpose), `lastSdkSource` (`store` / `vscode-cache` / `download` / `npm`) and human-readable `problems`.

**Operations:**

- `enable(progress?, signal?, { fastMode?, sdkVersion? })`: refuses on a foreign override, removes the disabled marker, ensures the SDK is in the store, generates the shim, and sets the user env var.
- `disable()`: writes the disabled marker and then `fastMode: false` immediately (not queued behind a download), aborts any in-flight `enable`/`repair`/`ensureUpToDate` of this window, then unsets the env var only if it points at the shim root.
- `setFastMode(on)`: live toggle. It writes this instance's `instances/<id>.json` and the shared `fastMode` of `fast-opus-shim.json`. It does not wait behind a long operation. Config writes have their own queue (the last request wins), and a shim regenerated afterwards keeps the toggled value.
- `changeStamp()`: the mtimes and sizes of the files `status()` reads, so a window can tell cheaply that another window or instance changed something.
- `repair(...)`: re-verifies the store copy, re-populates whatever fails the health check, asks npm again, and regenerates the shim.
- `ensureUpToDate(...)`: runs on activation, when `fastOpus.claudeAgent.sdkVersion` changes and whenever `upkeepDue` says so, when the shim is installed. It regenerates when this instance's registered version differs from the one to use, its copy is unhealthy, the shim entry is missing, this instance is not registered under its instance key, the record was made for another `sdkVersion` setting or lacks `shippedVersion`, an npm lookup is due, `generatedBy` is another Fast Claude version, or the shim's template revision differs (so template fixes reach existing installs). Changes apply at the next agent-host start.
- `upkeepDue({ sdkVersion? })`: whether `ensureUpToDate` has work for this instance's record right now (the same `recordIsCurrent` test: another setting, a copy that is not in place, an npm lookup that is due). It reads a few files and starts no process, unlike `ensureUpToDate`, which reads the user environment through PowerShell first; that makes it cheap enough for a timer. False while the instance has no record, and on any error.
- `loadedAgentHost()` and `agentHostAfterRestart(previousPid, timeoutMs)`: the running agent host of this instance (pid and SDK version, from its `loaded/` record), and the same once a process other than `previousPid` has imported the shim.

**SDK version** (`sdkVersion` option = `fastOpus.claudeAgent.sdkVersion` as `readClaudeAgentSdkVersion` returns it: `latest` when the setting is unset, which is its default, and `''` for `vscode`, an empty value or anything invalid, so that a typo starts no download; without the option the record's `wanted` is kept):

- `''` or a version not newer than `product.json`'s: VS Code's version, no network access to npm.
- `latest` or a newer `x.y.z`: the store always gets VS Code's version first (the fallback, passed to `generateShim` as `fallbackSdkRoot`). Then the release is resolved and, when newer than VS Code's, put into `<version>/<target>.npm` and registered with its `marker`.
- npm is asked only when needed: an exact version that is in place is never looked up again; `latest` at most once per 6 h (`LATEST_CHECK_MS`, against `checkedAt`); after a failure, after 1 h. `repair` always asks. Six hours rather than a day, because releases come out on most working days: a VS Code that is started once a day then finds a lookup due at every start.
- A registry, download or verification failure never fails the operation. The healthy chosen copy already registered is kept; without one the shim is generated for VS Code's version and the record gets a `note`, which the status reports as a problem.
- `computeStatus` treats a record with a `marker` and a newer version as chosen: no mismatch problem, health checked against that marker.

**Rules:**

- **fastMode is never silently turned on.** Whenever the config is (re)written, the value is: the latest `setFastMode`/`disable` in this window, else the passed `fastMode` (the extension passes `fastOpus.claudeAgent.fastMode`), else this instance's own file, else the previous config's value, else `false`. `enable` defaults to `true`.
- **Disable is global and lasting.** Another window, or another VS Code instance, has its own manager and cannot be aborted. It may be in the middle of regenerating the config with fast mode on, and it applies its setting again afterwards. So `disable()` writes `<home>/claude-agent-disabled.json` first and the config second. The generated shim treats the marker as off. Every writer of `"fastMode": true` checks the marker before writing, and again after writing, and takes the value back; whichever way the two interleave, the config ends up off. Only `enable()` removes the marker. The uninstall hook writes it too.
- **Cross-process locks** (`lock.ts`). Store population, shim generation (`installs.json` is read-modify-write) and GC run under `<home>/store.lock`. The lock is mkdir-based, with `owner.json` holding pid, hostname, a token and a heartbeat refreshed every 15 s. A waiter breaks the lock when the owner pid on the same host is gone or the heartbeat is older than 2 min, and waits honor the AbortSignal. Reading `fast-opus-shim.json` and writing it back (a toggle, and the write at the end of a generation) runs under `<home>/config.lock`, held for a few file writes only, so a toggle in one window never writes back a config another window has just replaced, and still never waits behind a download.
- **Replacing store copies.** Inside the lock the store dir is re-checked. A healthy dir is never removed. An unhealthy one is renamed to `<target>.deleting.<uuid>` before the new copy (populated in a temp sibling dir) is renamed in. `.complete` is written only after `sdk.mjs` and the native binary are present.
- **Health** = the marker matches, `node_modules` is a directory, and `sdk.mjs` and `node_modules/@anthropic-ai/claude-agent-sdk-<target>/claude(.exe)` exist.
- **GC** keeps the expected version, the chosen version (it is this instance's registered one), this instance's previous version, the config's previous default, every version an instance registered in the last 60 days, and every version in a `loaded/` record of a live process: each VS Code instance has its own agent host, which keeps spawning the `claude` binary of the copy it imported until it exits. A record from another hostname (a shared home directory) counts for 30 days. Beyond that it keeps the newest others up to 2 versions in total. Temp dirs are swept only when older than 24 h; `.deleting.` dirs always. Failures (such as a locked `claude.exe`) are logged and retried at the next GC.
- All file writes are atomic (temp file, then rename, with retries for transient Windows rename errors).

### Uninstall hook (`uninstallCore.ts`, `src/uninstall.ts`)

`vscode:uninstall` runs `node ./dist/uninstall.js` under plain Node, so it must not import `vscode`. If the user env var equals the shim root, the hook unsets it. It removes `ANTHROPIC_API_KEY` when Fast Claude set it. It takes Fast Claude's entries out of Claude Code's settings file (`ClaudeCodeSettings.remove()`), because nothing serves the proxy address once the extension is gone. It writes the disabled marker, sets `fastMode: false` in the shim config and removes the `instances/` files, so another VS Code installation that still has Fast Claude does not turn fast mode back on by itself. The shim files are kept, because the still-running VS Code main process may point at them until it restarts. The hook never throws and prints what it did.

## Part C: Claude Code fast rows (`src/claudeCode/`)

The same on every OS; only the sign-in entry is written for the shell of the OS. Everything here is VS Code-free.

### Verified Claude Code facts

Verified with the Claude Code extension's CLI 2.1.352 and the agent host's CLI 2.1.304 against a mock upstream; `test:sdk` repeats the central ones.

- **Picker rows.** `modelPicker.options[]` in a settings file takes `{ model, label, description, behavesAs }`. It is honored from managed, flag and user settings, not from project settings. Claude Code takes the capabilities (effort levels, output limit) from `behavesAs`.
- **A row id is sent as it is.** The request carries `model: "<row id>"`, no `speed` and no fast-mode beta.
- **Why the ids start with `fast-`.** VS Code's agent host reads the same file and rewrites an id of the form `claude-x-y-z-fast` back to `claude-x-y-z`. Ids that do not start with `claude-` pass through.
- **Context window.** CLI 2.1.352 gives `fast-claude-<model>` ids its regular 400K window and `fast-1m-<model>` ids a 1M window, without sending a beta. A `[1m]` suffix would also give 1M, but makes Claude Code send the `context-1m-2025-08-07` beta, so it is not used. CLI 2.1.304 does not know Fable 5.2 and gives `fast-1m-fable-5-2` a 200K window.
- **Base URL.** `env.ANTHROPIC_BASE_URL` in the user settings file redirects the Claude Code extension, the command line and native agent-host sessions. Copilot-routed agent-host sessions are not redirected: VS Code puts its own `ANTHROPIC_BASE_URL` into the flag settings, which win.
- **Sign-in.** `ANTHROPIC_API_KEY` in the environment alone does not sign the Claude Code extension in (the key is not an approved one), and `env.ANTHROPIC_API_KEY` in the settings file does not either. `apiKeyHelper` does: Claude Code runs the command and sends its output as `x-api-key` and as `Authorization: Bearer`. In a Copilot-routed session the helper prints nothing (that session's environment has no key), Claude Code logs that and carries on with the Copilot token.
- **Fast-mode gate.** The Claude Code extension's CLI asks the API whether the organization allows fast mode in Claude Code. When the answer is no, `fastMode: true` in settings does nothing and `/fast` is refused. The rows do not depend on that answer, because the proxy adds `speed` itself.

### Rows (`rows.ts`)

`FAST_ROWS` holds the four rows (`fast-claude-opus-5-5`, `fast-claude-fable-5-2`, `fast-1m-opus-5-5`, `fast-1m-fable-5-2`) with their labels, descriptions and `behavesAs`. `resolveFastModel(id)` returns the real model for a row id and `undefined` for anything else. It also accepts `<model>-fast` and `<model>-fast[1m]`, as the Mac proxy does.

### Settings file (`settings.ts`)

`ClaudeCodeSettings` edits `~/.claude/settings.json` (`settings.json` in `CLAUDE_CONFIG_DIR` when set).

- **Ownership.** `<home>/claude-code.json` records what Fast Claude added: the file, the proxy address, whether it added `env.ANTHROPIC_BASE_URL`, the `apiKeyHelper` value, the row ids, and whether it created the file. It is written before the settings file, and rolled back when that write fails, so no entry can end up unclaimed.
- **`apply({ proxyUrl, signIn })`** adds the rows, `env.ANTHROPIC_BASE_URL` and, with `signIn`, the `apiKeyHelper`. It keeps every other key. It throws `ClaudeCodeSettingsError` and writes nothing when the file sets `ANTHROPIC_BASE_URL` to another address, when the environment does (`blocked`), or when the file or one of the touched keys is not the expected JSON shape (`unreadable`). An `apiKeyHelper` or a row with the same id that Fast Claude did not add stays as it is.
- **`remove()`** takes out only entries that still hold the recorded value, drops a default `model` that names a removed row, and deletes the file when Fast Claude created it and nothing else is in it. When the file cannot be read it throws and keeps the record.
- **`status()`** reports `off`, `on` (the file points at the recorded proxy address), `blocked` or `unreadable`, plus the number of rows and the sign-in (`helper`, `other`, `none`).
- The `apiKeyHelper` (`apiKeyHelperFor(platform)`) prints the key from the environment, so the key is never written to the file. Claude Code runs it through the system shell, `cmd` on Windows and `/bin/sh` elsewhere, so there is one line per shell:
  - Windows: `cmd /c if defined ANTHROPIC_API_KEY echo %ANTHROPIC_API_KEY%`. The `if defined` guard matters: a bare `echo %VAR%` prints the literal text when the variable is unset.
  - macOS and Linux: `if [ -n "$ANTHROPIC_API_KEY" ]; then printf '%s\n' "$ANTHROPIC_API_KEY"; fi`.
  - Both print nothing and succeed when the variable is unset. The record holds the line that was written, and `status()` and `remove()` recognize that line, so a settings file shared between two OSes (a synced home directory) is still Fast Claude's to clean up.
- Writes are atomic, and messages show only the scheme and host of a foreign base URL.

### Proxy (`proxy.ts`)

`FastProxy` is an `http` server on `127.0.0.1`, a port of `mac-proxy/proxy.mjs`. It runs in the extension host on every OS: Windows has no system Node to run a separate process with, and one implementation is easier to keep correct than a launchd job on one OS and an in-process server on another. The price is that the proxy is up only while a VS Code window is open.

- **Requests.** A POST body is buffered. When its `model` is a fast row, the body is rewritten: on a path ending in `/v1/messages` to the real model plus `speed: "fast"`, on any other path (token counting) to the real model without `speed`. Any other body, including one that is not JSON, is forwarded byte for byte. Other methods are streamed through.
- **Headers** pass through in both directions, with `host` replaced and hop-by-hop headers dropped. The proxy adds no credential and no beta header.
- **Fallback.** A 429 or 529 answer to a fast request is not passed on. The same request goes out once more without `speed`, and the rows stay at standard speed for `cooldownMs(retry-after)` (default 60 s, at most 15 min; shared with `provider/fastState.ts`). An error of the standard request is passed on as it is.
- **Responses** are piped, so server-sent events arrive as they are produced. A client that disconnects ends the upstream request. An upstream that cannot be reached gives a 502 in the API's error shape.
- **Who serves the port.** `GET /fast-claude/health` identifies a Fast Claude proxy. `start(port)` binds the port or, when it is taken, reports `elsewhere` (the Fast Claude of another window, of this or another VS Code instance, answers the health check) or `port-busy` (another program). Binding is the arbiter: of several windows that try at once, the operating system lets one succeed. `start` and `stop` run one after the other, and `start` never rejects.
- **Log.** One line per request: method, path without the query string, model, speed and status. Requests for a fast row at `info`, others at `trace`. Never bodies or headers.
- The upstream is always `https://api.anthropic.com`. `fastOpus.baseUrl` belongs to the Copilot provider and is deliberately not used: Claude Code went to the public API before the proxy was put in between.

### Controller (`fastModels.ts`)

`ClaudeCodeFastModels` ties the two together: the proxy runs whenever the settings file points at it.

- **`enable(signIn)`** starts the proxy first, on the recorded port or else the first free one of 8788 to 8797, and then writes the entries with the address it got. `elsewhere` counts as started. It is also the repair: run again, it restarts a proxy that is down and moves to another port when another program took the recorded one.
- **`disable()`** removes the entries and leaves the proxy running until the window closes, because Claude Code sessions that are already open keep sending to it.
- **`reconcile()`** starts the proxy when the settings file is `on` and nothing serves the port. The extension calls it at activation and every 10 s, which is how a second window takes the port over when the first one closes.
- **`setSignIn(on)`** adds or removes the `apiKeyHelper` of an existing setup, when the key variable is set or removed later.
- `ClaudeCodeSettings.apply` and `remove` read the settings file and the marker and write them back under `<home>/claude-code.lock`, so several windows changing them at once leave whole JSON and a marker that matches the file.

## Part D: Extension integration

- **`activate`** (`extension.ts`):
  1. Creates the `Fast Claude` LogOutputChannel and a redacting logger (`outputLog.ts`, `redact.ts`).
  2. Registers the provider.
  3. Creates the shim manager. In `ExtensionMode.Test` the manager gets a home under the extension's global storage and an in-memory env var store, so extension tests never touch the real user environment or `%LOCALAPPDATA%\fast-opus`.
  4. Creates the Claude Code proxy and controller, and a 10 s timer for `reconcile()`. In `ExtensionMode.Test` the settings file is one under the same test home and the proxy would take a free port, so extension tests never touch `~/.claude` or port 8788.
  5. Creates the status bar item and registers the commands.
  6. Returns the exported API.
- **Several windows** (`extension.ts`, `shim/claim.ts`). Every window gets the same events. What must be done once is decided by the locks above; what must be *said* once is decided by `announceOnce(name, ttl)`: a window that is not focused waits 1.5 s, then `claimOnce` creates `<home>/claims/<name>.json` with the exclusive flag, and only the window that created it shows the message. A claim whose lifetime is over is replaced under `<home>/claims.lock`, with its age read again inside the lock, so windows that find it expired together still yield one winner. Used for the result of a changed `fastOpus.claudeAgent.sdkVersion` (claim per main process and version change), the proxy problem (released when the problem is gone) and the one-time Set Up offer. The offer to restart the agent host has a claim per main process and agent host pid, without a lifetime: it is made once for each running agent host, however many releases arrive meanwhile. For a changed `sdkVersion` the focused window runs `ensureUpToDate` under a notification progress at once; unfocused windows start 1.5 s later and log their progress. Every 10 s, and on focus, a window compares `shim.changeStamp()` with the one of its last status read and re-reads the status when it differs, so Enable, Disable or a toggle in another window or instance shows in every status bar.
- **Background upkeep** runs after activation. The Claude Code proxy is started first when the settings file points at it. When the shim state is `active`, `pending-restart` or `error`, the extension calls `ensureUpToDate` with an AbortSignal tied to deactivation plus a 30-minute timeout. Afterwards it applies `fastOpus.claudeAgent.fastMode`, and does so again whenever the setting changes (but not after *Disable*: the setting must not switch a disabled shim back on).
- **Keeping the SDK current while VS Code runs** (`extension.ts`). Every 15 minutes (`SDK_CHECK_MS`) each window asks `shim.upkeepDue` with the current setting, and runs the same `ensureUpToDate` when it says yes. The store lock lets one window do the work; the others wait for it and then find their record current. Upkeep that throws is tried again after an hour; a lookup npm does not answer is not an error and is retried by the manager's own 1 h rule. Not in a window whose last status is not `active`, `pending-restart` or `error`.
- **Loading a new SDK without quitting** (`agentHostRestart.ts`). The agent host keeps the copy it imported. `sdkWaitingForAgentHost(status)` is the registered version when the state is `active` and a running agent host has another one loaded. After activation upkeep, after the periodic check and on window focus, the focused window then offers **Restart Agent Host** (once per agent host, see *Several windows*); a changed setting and Repair offer it with their result. The button runs VS Code's `workbench.action.chat.restartLocalAgentHost` (*Developer: Restart Local Agent Host*; the main process ends the agent host utility process and starts a new one, and the windows reconnect), then waits up to 20 s for a `loaded/` record of another pid and reports the version it loaded. The command is not extension API: it is looked up with `getCommands` first, and where it is missing, or the state is not `active` (the env var has not reached this VS Code), the message offers `workbench.action.quit` as before. It is never run without a click, because agent sessions that are running in any window of that VS Code are interrupted.
- **Settings** (`contributes.configuration`, `config.ts`): all `application`-scoped, so a workspace cannot raise cost guards or redirect the API key. Values are validated (enums, integer ranges, base URL) before they reach the API. `capabilities.untrustedWorkspaces.supported: true` (no workspace input is used) and `capabilities.agentsWindow.supported: true` (VS Code 1.150 does not load an extension with `main` in the Agents window otherwise).
- **Activation.** `contributes.languageModelChatProviders` generates the provider activation event. `onStartupFinished` is kept too, for the status bar and shim upkeep.
- **Status bar** (`statusBar.ts`, `statusText.ts`): `$(zap) Fast Claude`, with a markdown tooltip of both halves. It has a warning background during a cooldown or `standard-only`, and while the shim is in `error`, `pending-restart` or `disabled-pending-restart`. Clicking it opens **Show Status**. Window focus re-reads the shim status at most every 30 s, since `shim.log` is written by the agent host in another process.
- **Estimated cost** (`costTracker.ts`, `costStoreFile.ts`, `claudeUsage.ts`, `provider/pricing.ts`): a second status bar item shows today's estimated cost.
  - Totals per source and local day live in `<home>/cost.json`, shared by all windows. Every change is a read-modify-write under a directory lock (`shim/lock.ts`), and each window keeps a copy for synchronous reads.
  - Copilot Chat requests and the billed probes are recorded from the usage the API reports.
  - Claude agent and Claude Code usage comes from Claude Code's session logs (`<config dir>/projects/**/*.jsonl`). Only `assistant` lines with `usage.speed: "fast"` count. A line's `entrypoint` starting with `sdk-` marks the Claude agent. The shared state keeps a byte offset per log, so only appended lines are read and a request is counted once across windows. A message is logged once per content block, so the last few message ids per log are remembered too.
  - A log without a stored offset (new, resumed or rewritten) only counts lines newer than the last scan, so history from before the counting started, or before a reset, is never added.
  - A scan runs at activation, on window focus, every 60 s while a window is focused, and when Show Status opens.
- **Set Up** (`onboarding.ts`, `commands.ts`): `planOnboarding` turns the stored key, the `ApiKeyEnv` status and the shim state into the steps still missing: ask for the key, share it through `ANTHROPIC_API_KEY`, enable the shim, add the fast models to Claude Code. A key already in the environment is neither asked for nor replaced, and a shim in `error` or `foreign-override` is left to Repair. The Claude Code step is planned only when its settings file is `off`, never when it is `blocked` or `unreadable`, and it includes the sign-in entry only when `ANTHROPIC_API_KEY` is, or is about to be, in the user environment. A settings file that cannot be written does not undo the other steps; the result names the problem. The command shows one confirmation that names every change, including that the variable is unencrypted and readable by every program of the user, runs the steps, and offers `workbench.action.quit` because only a full restart applies the environment (on Linux it names the new login that is needed instead, and offers no quit button). After activation a notification offers the command once per user (a `globalState` flag, and a claim for windows that start together) when something is left to set up; not in `ExtensionMode.Test`.
- **Commands** (`commands.ts`): Set Up, Set/Clear API key (secret storage; a key not starting with `sk-ant-` gets a warning but can still be saved; a shared `ANTHROPIC_API_KEY` follows, and Claude Code's sign-in entry is removed with it), Show Status (a quick pick with actions), Enable/Disable/Repair and Restart Agent Host for the Claude agent, Add/Remove Fast Models for Claude Code, Test Fast Mode, Benchmark, Reset Estimated Cost, Show Log. Repair runs only while the shim is installed (it offers Enable otherwise), and mentions a restart only when a fresh SDK copy was put in place; when it leaves a newer version than the running agent host has loaded, it offers the agent host restart. The confirmations of Enable and Set Up say which SDK the agent gets (`describeSdkChoice`): for `latest`, the download from npm and that Fable 5.2 then gets fast mode at its price.
- **Exported API** (`api.ts`): `{ apiVersion: 1, vendor, modelIds, agentSdkFastOptions(): { settings: { fastMode: true } }, getStatus(): Promise<{ copilot: SpeedState; claudeAgent: ShimStatus }> }`.

## Module map

| File | Purpose |
| --- | --- |
| `src/extension.ts` | Entry point: wires provider, shim manager, Claude Code proxy, status bar, commands; background upkeep; test-mode isolation. |
| `src/commands.ts` | Command handlers and the Show Status quick pick. |
| `src/agentHostRestart.ts` | Restarting VS Code's agent host so that it loads an updated SDK, and the notification that offers it. |
| `src/config.ts` | Reads and validates `fastOpus.*` settings (VS Code-free). |
| `src/onboarding.ts` | What Set Up still has to do and how it is worded (VS Code-free). |
| `src/api.ts` | The API returned from `activate()`. |
| `src/statusBar.ts` | The status bar item and the estimated-cost item. |
| `src/statusText.ts` | Status and cost wording shared by the tooltips and the status view (VS Code-free). |
| `src/costTracker.ts` | Estimated-cost totals per source and day; validation of the stored state (VS Code-free). |
| `src/costStoreFile.ts` | The cost state as a JSON file under a cross-process lock. |
| `src/claudeUsage.ts` | Reads fast-mode token usage from Claude Code's session logs (read-only). |
| `src/hostPaths.ts` | Derives the VS Code user data dir from the global storage path. |
| `src/log.ts` | `Logger` interface, console and memory loggers, `describeError`. |
| `src/outputLog.ts` | Logger backed by the LogOutputChannel; redacts every line. |
| `src/redact.ts` | Masks API keys, auth headers, credential query parameters and URL user info. |
| `src/uninstall.ts` | `vscode:uninstall` entry (plain Node). |
| `src/vscode-runtime.d.ts` | Typings for runtime-only LM API fields in VS Code 1.150. |
| `src/provider/index.ts` | Public surface of the provider. |
| `src/provider/types.ts` | Shared types and constants (vendor, model ids, `SpeedState`, `FastOpusError`). |
| `src/provider/vscodeProvider.ts` | The only provider module that imports `vscode`: the `LanguageModelChatProvider`, refresh rules, probes. |
| `src/provider/models.ts` | Model metadata and the `reasoningEffort` configuration schema. |
| `src/provider/client.ts` | Anthropic client construction and caching; explicit base URL. |
| `src/provider/convert.ts` | VS Code messages to Messages API `system`/`messages`/`tools`. |
| `src/provider/request.ts` | Request body builder; `modelOptions` and effort resolution. |
| `src/provider/stream.ts` | Stream events to response parts; stop reasons, notices, usage part. |
| `src/provider/chat.ts` | One chat turn: fast attempt, retries, standard fallback, refusal-fallback beta handling, error mapping. |
| `src/provider/fastState.ts` | Error classification and the sticky speed state machine. |
| `src/provider/tokenCount.ts` | Local token estimate. |
| `src/provider/probe.ts` | Test Fast Mode and Benchmark requests. |
| `src/provider/pricing.ts` | List prices and the cost of one request's token usage. |
| `src/shim/index.ts` | Public surface of the shim. |
| `src/shim/shimManager.ts` | `ClaudeAgentShimManager`: states, enable/disable/repair/upkeep, GC. |
| `src/shim/shimFiles.ts` | Generated `sdk.mjs` (both variants), `package.json`, config, install registry, instance keys and per-instance fast mode, loaded records, the disabled marker, activity log parsing. |
| `src/shim/sdkStore.ts` | Store population (hard link from VS Code's cache, verified download, or the two npm packages), health checks, GC. |
| `src/shim/npmRegistry.ts` | npm registry lookup of a Claude Agent SDK release for `fastOpus.claudeAgent.sdkVersion`, version comparison. |
| `src/shim/product.ts` | `product.json` `agentSdks.claude`, URL template, `.complete` marker format. |
| `src/shim/sdkTarget.ts` | Mirror of VS Code's SDK target computation. |
| `src/shim/envVar.ts` | User environment variable per OS (Windows registry, macOS launchd and LaunchAgent, Linux `environment.d`), and the restart wording per OS. |
| `src/shim/apiKeyEnv.ts` | `ANTHROPIC_API_KEY` in the user environment, with a fingerprint marker for ownership. |
| `src/shim/lock.ts` | Cross-process directory lock with heartbeat. |
| `src/shim/claim.ts` | First-come claims, so one of several VS Code windows reports what all of them found. |
| `src/shim/fsUtil.ts` | Atomic writes, rename retries, hard-link-or-copy tree, hashing. |
| `src/shim/paths.ts` | Default `<home>` per OS. |
| `src/shim/uninstallCore.ts` | Uninstall hook logic. |
| `src/claudeCode/rows.ts` | The four picker rows and the mapping from a row id to the real model. |
| `src/claudeCode/settings.ts` | Fast Claude's entries in Claude Code's user settings file, with an ownership record. |
| `src/claudeCode/proxy.ts` | The local proxy: row rewrite, `speed`, fallback, health check. |
| `src/claudeCode/fastModels.ts` | Enable, disable, repair and upkeep of settings file plus proxy. |

`esbuild.mjs` bundles `src/extension.ts` into `dist/extension.js` (with `vscode` external) and `src/uninstall.ts` into `dist/uninstall.js`. `tsc` compiles `src/` and `test/` to `out/` for the tests.

## Tests

No test makes billed API calls, and no test reads or writes the real user environment variable, `~/.claude`, or Fast Claude's real data directory. No test binds the proxy's real port.

```sh
npm ci
npm test             # unit tests (node:test), network only to 127.0.0.1
npm run test:sdk     # shim and Claude Code fast rows with the real Claude Agent SDK and CLI against a mock upstream
npm run test:vscode  # extension-host tests in an isolated VS Code instance
npm run test:all     # all three
```

### Unit tests (`test/unit/`, `npm test`)

Compiled by `tsc` to `out/test/unit` and run with `node --test`.

- `provider.*.test.ts` run the real `@anthropic-ai/sdk` against `test/mock/anthropicServer.ts`, a scripted SSE mock that records every request's body and headers. They use dummy keys. Coverage:
  - conversion (system join, tools, images, pairing repair, prefill guard, thinking stripped, `_` modelOptions dropped);
  - request fields (speed, effort precedence, thinking display, `cache_control`, `fallbacks`/`betas`, no sampling parameters), and the required-tool nudge;
  - streaming of text, thinking and buffered tool calls;
  - stop reasons, notices, incomplete streams and omitted usage counters;
  - every fallback path (cooldown, short 429 wait, 529, verified speed rejection, no retry after output, spend limits, transient retries, rejected beta, sticky refusal fallback, 403 wording);
  - cancellation and credentials.
- `provider.fastState.test.ts` covers the state machine.
- `shimGenerated.test.ts` and `shimDynamic.test.ts` generate shims against a fake SDK in a temp dir, import them, and check fastMode injection for every `settings` form, pass-through of other exports, live toggling, fail-safe pass-through, Copilot-routed sessions, log rotation, `prewarm`, per-installation SDK selection, the selection of a version chosen on purpose, the loaded record, the disabled marker and per-instance fast mode at call time, and what an instance without a record gets.
- `shimManager.test.ts` uses an injected env var and process env. It covers the state machine, the foreign-override refusal, store population (hard links from a fake VS Code cache, marker match and mismatch, download through an injected `fetch` serving a generated tgz, SHA-256 failure), a newer SDK from a fake npm registry (fetch and verify, lookup throttling, `upkeepDue` for a running VS Code, fallback to VS Code's version, a tampered package, VS Code catching up, repair), GC, lock races, the install registry, and fastMode during long operations. For several windows and instances: two managers getting the same setting change (one download), two user data dirs with their own version and fast mode, Disable in one manager during another one's update, concurrent toggles, GC with loaded records of live and dead processes, `loadedSdkVersion` per main process and the agent host after a restart, and the migration of an older shim and record.
- `shimSupport.test.ts` covers the env var stores of all three OSes on whichever OS runs the tests (Windows: injected `execFile`; macOS: a stand-in for `launchctl` and a temp home, the LaunchAgent's content, mode and removal, a failing `launchctl`, four windows at once, and on macOS and Linux the login script itself with hostile values; Linux: the `environment.d` file in a temp home, foreign lines kept), the restart wording, the uninstall hook, claims (one of many concurrent callers), the API key variable (ownership, foreign values, no key on disk, two windows at once), the SDK target and product helpers.
- `integration.modules.test.ts` covers config validation, redaction, the exported API, status wording, the Set Up plan and host paths.
- `claudeCode.proxy.test.ts` runs the proxy on a free port against a scripted upstream: the row rewrite and `speed`, byte-for-byte pass-through of everything else, token counting, header pass-through, the 429/529 retry and cooldown, streaming, client disconnect, the 502 for an unreachable upstream, and telling its own proxy from another program on a port.
- `claudeCode.settings.test.ts` covers the settings file in a temp dir (create and remove, merge with existing keys and restore, a foreign base URL in the file or the environment, invalid JSON, a foreign `apiKeyHelper` or row, no key on disk, the sign-in entry for each OS and the one for this OS run through the system shell, several windows applying and removing at once, the uninstall hook) and the controller (port selection, repair, a second window taking over, status wording).

### Real SDK integration (`test/integration/`, `npm run test:sdk`)

`shimRealSdk.test.ts` is the key proof that the shim works:

- It needs a completed VS Code SDK cache at `agent-host/sdk-cache/claude/<version>/<target>` in VS Code's user data folder (`%APPDATA%\Code`, `~/Library/Application Support/Code`, `~/.config/Code`; looked up in `test/platform.ts`), which VS Code creates once the built-in Claude agent has been used. Without the cache, the test skips with a message.
- It writes a `product.json` describing the cached version (with a download URL that must never be hit), enables the shim into a temp home with an in-memory env var, and hard-links the store from the cache.
- It runs `startup()` and `query()` through the shim. Claude Code runs fully isolated: temp home, config and temp folders under every name the three OSes use for them (`isolatedUserDirs` in `test/platform.ts`), a dummy key, and `ANTHROPIC_BASE_URL` pointing at `test/mock/cliUpstream.ts`.
- The session options are modeled on the agent host's native sessions.
- It asserts:
  - with fastMode on, the main Opus 5.5 request carries `speed: "fast"`;
  - with fastMode off (config toggle, no re-import), there is no `speed`;
  - a non-fast model (`claude-sonnet-5-5`) gets no `speed`;
  - a Copilot-routed session gets no `speed`;
  - the dynamic shim loaded the copy registered for this installation;
  - `shim.log` recorded each call.

`claudeCodeFastRows.test.ts` is the same kind of proof for Part C:

- It writes Fast Claude's entries to a temp settings file through `ClaudeCodeFastModels`, with the proxy on a free port and `test/mock/cliUpstream.ts` as its upstream.
- It runs VS Code's cached CLI, and the Claude Code extension's CLI when that extension is installed, in the same isolated environment with a dummy key. `ANTHROPIC_BASE_URL` is not in the environment: the address has to come from the settings file.
- It asserts that the picker lists the four rows, that a message sent with each row selected reaches the upstream as the real model with `speed: "fast"`, that no row id reaches the upstream, and that the request carries the key from the `apiKeyHelper`.

### Extension-host tests (`test/vscode/`, `npm run test:vscode`)

- `run.ts` starts VS Code from the default install path of the OS (`defaultVsCodeExecutable` in `test/platform.ts`), or from `FAST_OPUS_TEST_CODE_EXE` when set; it fails with a message when neither exists.
- The instance uses a temp `--user-data-dir` and `--extensions-dir`, `--disable-extensions` (except Fast Claude under development) and `--disable-workspace-trust`.
- User settings point `fastOpus.baseUrl` at the mock server and turn off the built-in Claude and Codex agents and prewarming.
- The child environment is built from an allowlist, with a dummy `ANTHROPIC_API_KEY` and an isolated `ANTHROPIC_CONFIG_DIR`, so real credentials and proxy URLs never reach it.
- Only processes whose command line contains the unique user-data dir are killed afterwards (PowerShell on Windows, `pkill -f` elsewhere).
- The mocha suite (`suite/extension.test.ts`, with `control.ts` for scripting the mock) checks:
  - command registration and the exported API;
  - model registration;
  - streaming with `speed: "fast"`, the effort, and no sampling parameters;
  - effort setting changes;
  - a tool-call round trip;
  - cancellation;
  - a 429 fallback with cooldown.
- *Enable Fast Mode for Claude Agent* is deliberately not run there.

## Invariants

Keep these when changing the code:

- Never write VS Code's own SDK cache (`<userData>/agent-host/sdk-cache`). Only read it and hard-link from it.
- Never replace a foreign `VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT`, and only unset it when it points at the Fast Claude shim root.
- Never modify Claude Code's session logs.
- Change Claude Code's user settings file only through `ClaudeCodeSettings`, only after a confirmation that named the change (Set Up or Add Fast Models to Claude Code), and only entries the ownership record claims. Never replace an `ANTHROPIC_BASE_URL`, an `apiKeyHelper` or a picker row that Fast Claude did not add, and never write to a file that is not valid JSON.
- The proxy changes only requests that name one of Fast Claude's rows, forwards only to `https://api.anthropic.com`, listens only on `127.0.0.1`, and never logs or stores request content or credentials.
- Never log secrets, and never persist them in Fast Claude's own files. Redaction in `redact.ts` is a safety net, not a license. The one place the key goes besides secret storage is the user variable `ANTHROPIC_API_KEY`, only through Set Up and only after its confirmation said so.
- Never replace or remove an `ANTHROPIC_API_KEY` that Fast Claude did not set.
- Tests stay hermetic: temp dirs for every path (including Claude Code's settings file), a free port for the proxy, an injected env var setter, isolated `HOME`/`USERPROFILE`/`CLAUDE_CONFIG_DIR` for a real CLI, mock upstreams, dummy keys, no billed calls.
