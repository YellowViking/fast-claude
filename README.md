# Fast Claude

Fast Claude is a VS Code extension that brings **Claude Opus 5.5 fast mode** (`speed: "fast"`, up to about 2.5x faster output) to GitHub Copilot Chat, to VS Code's built-in Claude agent and to Claude Code. In Copilot Chat it adds a **Claude Opus 5.5 (Fast)** model that calls the Anthropic Messages API directly with your own API key. For the Claude agent, an opt-in shim makes the agent's Claude Agent SDK turn on Claude Code's own fast mode. Claude Code then decides per model whether to send `speed: "fast"` and handles fast-mode rate limits itself. For Claude Code it adds four fast models to the model picker and runs a small local proxy inside VS Code that sends them with `speed: "fast"`. For how it works, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

| Where | How |
| --- | --- |
| **GitHub Copilot Chat** (and any extension that uses `vscode.lm`) | A **Claude Opus 5.5 (Fast)** model that calls the Anthropic Messages API with your API key. |
| **VS Code's built-in Claude agent** | An opt-in shim around the agent's Claude Agent SDK that turns on Claude Code's own fast mode. |
| **Claude Code** (extension and command line) | Four fast models in Claude Code's model picker: Opus 5.5 and Fable 5.2, each with the regular and with a 1M context window. A local proxy inside VS Code sends them with `speed: "fast"`. |

## Platforms

The extension is the same code on Windows, macOS and Linux, and does the same on each: the Copilot Chat model, **Set Up**, the Claude agent shim with its SDK updates, and the fast models for Claude Code. Three things have to differ, because the operating systems do:

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| **Where a user environment variable is kept** | `HKCU\Environment` | `launchctl setenv` for the current login, and a LaunchAgent of Fast Claude's own (`~/Library/LaunchAgents/local.fast-opus.env.plist`) that sets it again at every login | `~/.config/environment.d/fast-opus.conf` |
| **When a change to it applies** | Quit VS Code and start it again | Quit VS Code (Cmd+Q) and start it again | Log out and back in, then start VS Code |
| **Claude Code's sign-in entry** (`apiKeyHelper`) | a `cmd` command line | a `/bin/sh` command line | a `/bin/sh` command line |
| **Fast Claude's data folder** | `%LOCALAPPDATA%\fast-opus` | `~/.local/share/fast-opus` | `~/.local/share/fast-opus` (`$XDG_DATA_HOME/fast-opus`) |

This README writes the data folder as `%LOCALAPPDATA%\fast-opus`; read it as the folder of your OS.

**Tested on Windows.** The macOS and Linux parts are covered by unit tests that run on Windows with a stand-in for `launchctl`; they have not been run on a Mac or a Linux desktop yet. See [Limits](#limits) for what that leaves open.

The older Mac setup in [mac-proxy/](mac-proxy/README.md) (a proxy as a launchd job, with scripts around it) is still in the repo and still works without the extension. Use one or the other: its README says how to switch.

Fast mode is billed by Anthropic at **$8 / $40 per million input / output tokens**, twice the standard Opus 5.5 price ($4 / $20). Fable 5.2 in fast mode costs $16 / $80.

## Requirements

- **VS Code 1.150 or later.**
- **An Anthropic API key whose organization has fast-mode access.** Fast mode is a separate entitlement; without it, requests fall back to standard speed (see [Copilot Chat](#copilot-chat)).
- **Windows, macOS or Linux** (see [Platforms](#platforms)), on a CPU the Claude Agent SDK has a build for (x64 or arm64).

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

Then reload VS Code and run **Fast Claude: Set Up** (see [Set up in one step](#set-up-in-one-step)), or do the parts yourself under [Copilot Chat](#copilot-chat), [VS Code's Claude agent](#vs-codes-claude-agent) and [Claude Code](#claude-code).

## Set up in one step

**Fast Claude: Set Up** does the whole setup after one confirmation. The first time Fast Claude starts with something left to set up, a notification offers it; it is also the first row of **Show Status**. It skips whatever is already done, and the confirmation lists exactly what it will change:

1. **API key.** Asks for your Anthropic API key and stores it in VS Code's secret storage, for the Fast Claude models in Copilot Chat.
2. **Key for the Claude agent and Claude Code.** Sets the **user** environment variable `ANTHROPIC_API_KEY` to that key. VS Code's built-in Claude agent lists its Claude models only when it finds an Anthropic credential of its own. Claude Code reads the variable through the sign-in entry of step 4; the variable alone does not sign the Claude Code extension in. Neither can read VS Code's secret storage.
3. **Fast mode for the Claude agent.** The same as [Enable Fast Mode for Claude Agent](#turn-it-on), including the [newest Claude Agent SDK](#the-claude-agent-sdk-is-kept-up-to-date) from npm.
4. **Fast models for Claude Code.** The same as [Add Fast Models to Claude Code](#claude-code): four picker rows, the address of the local proxy and a sign-in entry in Claude Code's settings file.
5. Offers to quit VS Code. Start it again from the Start menu or taskbar (macOS: the Dock or Finder): the agent host and other extensions read the environment only when VS Code starts. On Linux the new environment needs a new login first, so Set Up says so instead of offering to quit.

What step 2 means for the key:

- The variable is stored unencrypted in your user profile (see [Platforms](#platforms) for where; on macOS and Linux the file is readable by your user only). Every program you run can read it and bill requests to the key. On macOS `launchctl` takes the value as an argument, so for a moment during Set Up and at each login other accounts on the same Mac can see it in the process list. Skip **Set Up** and use the separate commands if you do not want that.
- With the sign-in entry of step 4, Claude Code uses the key instead of a claude.ai sign-in, in the Claude Code extension and on the command line.
- A value that is already there is never replaced: Fast Claude leaves an `ANTHROPIC_API_KEY` it did not set alone, and reports it.
- **Set Anthropic API Key** updates the variable when Fast Claude set it. **Clear Anthropic API Key** and uninstalling remove it, but only while it still holds the key Fast Claude put there.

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
   - fetch the newest Claude Agent SDK release from npm as well, unless `fastOpus.claudeAgent.sdkVersion` says otherwise (see [The Claude Agent SDK is kept up to date](#the-claude-agent-sdk-is-kept-up-to-date)).
   - generate the shim in `%LOCALAPPDATA%\fast-opus\claude-sdk-shim`.
   - set the **user** environment variable `VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT` to the shim folder.
2. **Quit VS Code completely and start it again from the Start menu or taskbar** (macOS: Cmd+Q, then the Dock or Finder; Linux: log out and back in first). Do not start it from a terminal opened before the change, which still has the old environment.
3. Run **Fast Claude: Show Status**. The Claude agent row should read *Active, fast mode on for new sessions*. After your first agent request it also shows the last call the shim saw.

The shim reads `fast-opus-shim.json` whenever a Claude agent session starts. **`fastOpus.claudeAgent.fastMode`** (or *Pause/Resume* in the status view) therefore switches fast mode off or on without a restart, **for sessions started afterwards**. A chat that is already open keeps the mode it started with until you start a new chat or restart VS Code.

**Avoid `/fast` in Claude agent chats.** With the shim active, `/fast` turns fast mode *off* for that chat ("Fast mode OFF (this session only)"), but with an API key it cannot turn it back on: the off switch overwrites the session's `fastMode` flag setting, and Claude Code then refuses `/fast` with "Fast mode is not available in the Agent SDK" (its own `/fast` opt-in applies only to claude.ai sign-ins). Start a new chat to get fast mode back. To check the state, use **Fast Claude: Show Status**.

Claude Code itself decides which requests get `speed: "fast"`. Opus 5.5 gets it; models without fast mode (for example Sonnet) do not. Fable 5.2 gets it with the [newer SDK](#the-claude-agent-sdk-is-kept-up-to-date) Fast Claude loads by default, and not with the Claude Code version VS Code ships (2.1.304). Claude Code also handles fast-mode cooldown and fallback on its own.

Fast mode engages with only the `fastMode` opt-in. That holds even though the agent host sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, which skips Claude Code's org-level fast-mode check. Claude Code then treats the explicit flag-settings opt-in as sufficient. This was verified with the real SDK 0.3.304 and CLI 2.1.304 against a mock server. No `CLAUDE_CODE_SKIP_*` variables are needed or set.

### The Claude Agent SDK is kept up to date

VS Code pins one Claude Agent SDK version (0.3.304 in VS Code 1.151) and with it one Claude Code version. New releases come out on most working days. Because the shim decides which copy the agent host loads, Fast Claude loads the newest release instead and keeps it current:

1. Once the shim is enabled, Fast Claude looks the newest release up on the npm registry, downloads `@anthropic-ai/claude-agent-sdk` and the package with the `claude` binary for your platform (about 170 MB), checks both against the registry's sha512 integrity values, and regenerates the shim. This runs in the background.
2. It looks again **every 6 hours**: when VS Code starts, and while it keeps running. A window asks every 15 minutes whether a lookup is due, which costs a few file reads; npm is contacted only when one is.
3. A running agent host keeps the copy it started with. When a newer one is ready, one window offers **Restart Agent Host**, which loads it without quitting VS Code. Agent sessions that are running are interrupted, so it is a button and never automatic, and it is offered once per running agent host. Without it, the new version loads the next time VS Code starts. **Fast Claude: Restart Agent Host** does the same at any time.
4. **Fast Claude: Show Status** then reads, for example, *shim 0.3.352 (setting fastOpus.claudeAgent.sdkVersion = latest, npm checked 12/18/2026, 11:55:50 AM), VS Code ships 0.3.304*.

**`fastOpus.claudeAgent.sdkVersion`** decides:

| Value | The Claude agent loads |
| --- | --- |
| `latest` (default) | The newest release on npm, kept current as described above. |
| `vscode`, or empty | The version this VS Code ships. Nothing is fetched from npm. |
| A version such as `0.3.352` | That release, without further lookups. |

What a newer SDK changes, measured with SDK 0.3.352 (Claude Code 2.1.352) against a mock server:

- **Fable 5.2 gets fast mode** in the Claude agent. While the shim's fast mode is on, the plain *Fable* row is therefore billed at fast-mode prices ($16 / $80 per million tokens). Set `vscode` if you do not want that.
- **Fable 5.2 has a 1M context window**, also in the *Claude Fable 5.2 (Fast, 1M)* row from [Claude Code](#claude-code).
- Opus 5.5 (fast), Sonnet (no fast mode) and sessions routed through GitHub Copilot (passed through) behave as before.

What to know:

- **VS Code is only tested with the version it ships.** The agent host of VS Code 1.151 loaded 0.3.352, passed its account check and listed its models, and sessions shaped like the agent host's ran through the shim. A newer release can still break the Claude agent. Set `vscode` (or pin a version that worked) to go back; it applies with the same **Restart Agent Host** button.
- **Each new release is another download of about 170 MB**, on most working days. The store keeps only the versions in use and a few recent ones (see below). Pin a version or set `vscode` on a metered connection.
- The newer copy is used only while it is newer than the version VS Code ships. VS Code's own version always stays in the store, and the shim falls back to it when the newer copy is missing or fails its check.
- If npm cannot be reached or a download fails its check, the copy already in use stays. Without one, VS Code's version is used, the status view says why, and Fast Claude tries again after an hour (or at once with **Repair**, which always asks npm).
- **Restart Agent Host** uses VS Code's own *Developer: Restart Local Agent Host* command. A VS Code that does not have it gets the old instruction instead: quit VS Code completely and start it again.

### Keep it working

- **Each time VS Code starts, and every 15 minutes while it runs**, Fast Claude checks the shim. When VS Code moves to a new SDK version, when npm has a newer release (looked up every 6 hours), when the shim was generated by another Fast Claude version, or when shim or store files are missing or damaged, it fetches what is needed and regenerates the shim. The change applies the next time the agent host starts: after **Restart Agent Host**, or the next time VS Code starts.
- If VS Code updates before Fast Claude has caught up, the shim loads a verified copy of the new SDK version when one exists (in the store or in VS Code's own cache), and otherwise keeps the previous one. The status view shows when the loaded and expected versions differ.
- VS Code windows coordinate through locks in `%LOCALAPPDATA%\fast-opus`, so several windows starting at once download an SDK version only once and never replace each other's files. A damaged copy is moved aside before the new one is moved in.
- Older store copies are cleaned up. Fast Claude keeps the versions in use: the one VS Code ships, the newer one from npm, the previous one, any version a running agent host has loaded, and any version another VS Code registered in the last 60 days.
- **Fast Claude: Repair Claude Agent Shim** re-verifies the stored SDK (completion marker, `sdk.mjs` and the `claude` binary), replaces a damaged copy, asks npm for the newest release at once and regenerates the shim. It keeps `fastOpus.claudeAgent.fastMode` as set. It only runs while the shim is enabled.
- **Fast Claude: Disable Fast Mode for Claude Agent** turns fast mode off for new sessions right away (it also cancels a setup or SDK download in progress) and removes the environment variable. It removes the variable only if it still points at the Fast Claude shim. The shim stays loaded in pass-through mode until you restart VS Code (Linux: until you log out).
- **Disabling the extension is not enough.** A disabled (but still installed) extension runs no code, so the environment variable and the shim stay in place with fast mode as last set, and the SDK version is no longer updated. Run **Disable** first, or uninstall (see below).

### Several windows and several VS Code instances

Every VS Code window runs its own copy of Fast Claude, but all windows of one VS Code share one agent host. Stable, Insiders, a portable copy or `code --user-data-dir` are separate VS Code instances with their own settings, and they all share `%LOCALAPPDATA%\fast-opus`.

- **One window does the work.** A changed setting and a lookup that is due reach every window. One of them fetches the SDK and regenerates the shim; the others find it done. The window you are in shows the progress of a setting change, and the result and the **Restart Agent Host** prompt appear once, not in every window.
- **Other windows follow.** Enable, Disable, pause and resume in one window show in the status of the other windows within about 10 seconds.
- **Disable is for all of them and it stays.** It turns fast mode off for every window and every VS Code of your user account, also when another window is in the middle of an update, and nothing turns it back on until you run **Enable** or **Set Up** again.
- **Each VS Code instance keeps its own SDK version and its own pause state.** Two instances with different `fastOpus.claudeAgent.sdkVersion` or `fastOpus.claudeAgent.fastMode` settings do not overwrite each other.
- **A running agent host keeps the SDK it started with** until it is restarted or that VS Code quits. Restarting it affects every window of that VS Code, and no other VS Code instance. The store cleanup never removes a copy a running agent host has loaded, and the status view says when the loaded version differs from the one registered for the next start.
- **Settings files and the key variable** (`~/.claude/settings.json`, `ANTHROPIC_API_KEY`) are changed by one window at a time.

### Limits

- **Native sessions only.** The agent host routes a session either through GitHub Copilot (*proxy* mode) or through your own Anthropic account (*native* mode). Fast mode needs Claude Code's first-party Anthropic provider, which only native sessions use. It was tested with an API key (`ANTHROPIC_API_KEY`). Sessions signed in with a claude.ai subscription were not tested, and Claude Code may gate fast mode differently for them. The shim recognizes Copilot-routed sessions (VS Code passes the Copilot proxy's address and token in their settings) and passes them through unchanged. This was verified with the real SDK and CLI. The status view then reports the last call as *routed through GitHub Copilot*.
- **The environment variable is user-global.** It applies to every VS Code window and installation started by your user account, including VS Code Insiders. Each VS Code instance (an installation together with its user data folder) that runs Fast Claude registers its own SDK version, and the shim loads the right one for the instance that starts it. A VS Code without Fast Claude loads a verified copy of its own SDK version if one exists, never a newer version another instance chose, and otherwise the version of the instance that last updated the shim. Its fast mode follows the value the instances with Fast Claude last set.
- **A full restart is required** to start or stop loading the shim. A window reload is not enough. Once the shim is loaded, a new SDK version needs only a restart of the agent host.
- **Developer overrides are respected.** If `VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT` already points somewhere else, Fast Claude refuses to replace it and reports it in the status view.
- **macOS.** The variable reaches programs started by launchd: VS Code from the Dock, Finder or Spotlight. A VS Code started from a terminal gets that terminal's environment instead. The LaunchAgent that sets the variable again at login is a login item (*System Settings > General > Login Items*, where macOS names such an item after its program, **Fast Claude Environment**); switching it off there stops the shim from loading after the next login. A VS Code that macOS reopens at login can start before the LaunchAgent has run; the status then asks for one more restart of VS Code. The older [mac-proxy/](mac-proxy/README.md) setup sets the same variable to its own SDK folder; Fast Claude treats that as a developer override and leaves it alone until you remove that setup.
- **Linux.** The variable is in `environment.d`, which the systemd user session reads at login, so it applies after you log out and back in, to programs started from the desktop. A session that does not use systemd does not read it; export the variable in your login profile there. If you exported it yourself, run **Enable** once anyway so Fast Claude records it; until then the status reads *Disabled*.
- **macOS and Linux are untested on real machines.** The code for them runs through the same unit tests as the Windows code, with a stand-in for `launchctl` and temp folders, on Windows. What is not verified: that the LaunchAgent is loaded at login, and that a VS Code started from the Dock hands the variable to its agent host. The older Mac setup relies on the same mechanism.
- **The shim replaces VS Code's own SDK download and integrity check.** Fast Claude checks the same SHA-256, but it now owns the job of keeping the SDK current. A version from npm (`fastOpus.claudeAgent.sdkVersion`) is checked against the npm registry's sha512 values instead; that is the trust `npm install` gives, not Microsoft's pin.
- **The shim only affects VS Code's built-in Claude agent.** For the Claude Code extension and command line, see [Claude Code](#claude-code).
- **The Claude agent needs its own credential.** Without one it offers no Claude models of your own account, with or without the shim. **Fast Claude: Set Up** provides the key through `ANTHROPIC_API_KEY`.

## Claude Code

This works the same on Windows, macOS and Linux. It started as a port of the Mac setup in [mac-proxy/](mac-proxy/README.md), which it can replace: the proxy runs inside VS Code instead of as a launchd job.

Claude Code's model picker can list extra models, but Claude Code sends the id of such a row as it is, and without `speed`. **Fast Claude: Add Fast Models to Claude Code** (also a step of **Set Up**) therefore does two things, after a confirmation that lists them.

**It edits Claude Code's user settings file**, `~/.claude/settings.json` (`settings.json` in `CLAUDE_CONFIG_DIR` when that is set):

- Four rows in `modelPicker.options`:

  | Picker row | Row id | Sent to the API as | Context window | Price per MTok |
  | --- | --- | --- | --- | --- |
  | Claude Opus 5.5 (Fast) | `fast-claude-opus-5-5` | `claude-opus-5-5`, `speed: "fast"` | 400K | $8 / $40 |
  | Claude Fable 5.2 (Fast) | `fast-claude-fable-5-2` | `claude-fable-5-2`, `speed: "fast"` | 400K | $16 / $80 |
  | Claude Opus 5.5 (Fast, 1M) | `fast-1m-opus-5-5` | `claude-opus-5-5`, `speed: "fast"` | 1M | $8 / $40 |
  | Claude Fable 5.2 (Fast, 1M) | `fast-1m-fable-5-2` | `claude-fable-5-2`, `speed: "fast"` | 1M | $16 / $80 |

  The context windows are what Claude Code 2.1.352 uses for these ids.
- `env.ANTHROPIC_BASE_URL`, set to the local proxy (`http://127.0.0.1:8788`).
- `apiKeyHelper`, a command line for the shell of your OS (`cmd`, or `/bin/sh` on macOS and Linux) that prints `ANTHROPIC_API_KEY` from the environment. With it Claude Code signs in with the key from **Set Up**. The key itself is not written to the file. The entry is added only when the variable is in your user environment.

**It runs a proxy on `127.0.0.1` inside VS Code** (in the extension host, so nothing extra is installed):

- Every request is forwarded to `https://api.anthropic.com` with its headers unchanged. The proxy holds no credential of its own and adds no beta header.
- A request for one of the four rows goes out with the real model and `speed: "fast"`. On other endpoints, such as token counting, only the model is replaced. Every other request is forwarded byte for byte, so the built-in rows behave as before, at standard speed.
- When a fast request is rate-limited (429) or overloaded (529), the proxy retries it once at standard speed, and keeps the rows at standard speed for the time the API asks for (`retry-after`, default 60 s, at most 15 min).
- Each request for a fast row is one line in the *Fast Claude* log: method, path, model, speed and status. No content and no keys.
- If another program uses port 8788 (the launchd proxy of the older Mac setup does), the next free port up to 8797 is used and written to the settings file.
- One VS Code window serves the port, for every window and every VS Code instance. When that window closes, another window takes over within about 10 seconds. When another program holds the port, one window reports it, not each of them.

Start a new Claude Code session to see the rows (run *Developer: Reload Window* if the picker still shows the old list). **Show Status** has a *Claude Code* section with the state of the rows and the proxy, the sign-in, and the last fast request this window served.

What to know before turning it on:

- **The rows use fast mode whatever Claude Code's own fast-mode setting says.** Claude Code asks Anthropic whether your organization allows fast mode in Claude Code, and refuses `/fast` when it does not. The rows do not go through that check, because the proxy adds `speed` itself. The API still decides whether your key gets fast mode. If it rejects `speed`, the rows fail with the API's error; use the built-in rows then.
- **Claude Code then needs a VS Code window with Fast Claude running.** All Claude Code requests go through the proxy, for every model: the Claude Code extension, `claude` on the command line, and VS Code's Claude agent in sessions that use your own Anthropic account. While no such window is open, they fail with a connection error. That includes `claude` in a terminal while VS Code is closed, and the first seconds after VS Code starts.
- **Disabling the extension is not enough.** A disabled or uninstalled extension serves no proxy, but the settings file still points at it. Run **Fast Claude: Remove Fast Models from Claude Code** first. Uninstalling removes the entries at the next VS Code start (see [Uninstall](#uninstall)).
- **VS Code's Claude agent shows the rows too**, because it reads the same settings file. They work there in sessions that use your own Anthropic account. Sessions routed through GitHub Copilot do not go through the proxy. With the [newer SDK](#the-claude-agent-sdk-is-kept-up-to-date) Fast Claude loads by default, the *Claude Fable 5.2 (Fast, 1M)* row gets its 1M context window; the Claude Code version bundled with VS Code (2.1.304) gives it 200K.
- **What is already in the file stays.** Fast Claude leaves the file alone, and says so, when it already sets `ANTHROPIC_BASE_URL` to another address (or the environment does), or when it is not valid JSON. An `apiKeyHelper` of your own and picker rows of your own are kept.
- The proxy always forwards to `https://api.anthropic.com`. `fastOpus.baseUrl` applies to the Copilot models only.

**Fast Claude: Remove Fast Models from Claude Code** takes out the entries that are still as Fast Claude wrote them, and deletes the file if Fast Claude created it and nothing else is in it. The proxy keeps running until the window closes, so Claude Code sessions that are already open keep working. Running **Add Fast Models to Claude Code** again repairs the setup: it restarts the proxy, or moves it to a free port.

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
| Set Up (API Key, Claude Agent and Claude Code) | Asks once, then stores the key, shares it through `ANTHROPIC_API_KEY`, enables fast mode for the Claude agent, adds the fast models to Claude Code and offers to quit VS Code (see [Set up in one step](#set-up-in-one-step)). |
| Set Anthropic API Key / Clear Anthropic API Key | Store or remove the key in secret storage. A new key also ends any standard-speed fallback. An `ANTHROPIC_API_KEY` that Fast Claude set is updated or removed with it, and Claude Code's sign-in entry is removed with the variable. |
| Show Status | Every part at a glance, with actions. |
| Test Fast Mode (Sends One Billed Request) | Asks for confirmation, then reports the served speed and tokens/s. |
| Benchmark Fast vs Standard (Sends Two Billed Requests) | Asks for confirmation, then compares output tokens/s at both speeds. |
| Reset Estimated Cost | Asks for confirmation, then clears the estimated cost totals. |
| Enable Fast Mode for Claude Agent | Sets up the shim and the environment variable (see above). |
| Disable Fast Mode for Claude Agent | Turns it off for new sessions and removes the environment variable. |
| Repair Claude Agent Shim | Re-verifies the SDK copy, asks npm for the newest release and regenerates the shim. |
| Restart Agent Host (Loads an Updated Claude Agent SDK) | Asks for confirmation, then restarts the agent host of this VS Code so that it loads the SDK version that is set up. Interrupts agent sessions that are running. |
| Add Fast Models to Claude Code | Adds the four picker rows, the proxy address and the sign-in entry to Claude Code's settings file and starts the proxy (see [Claude Code](#claude-code)). Run again, it repairs the setup. |
| Remove Fast Models from Claude Code | Takes those entries out of the settings file again. |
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
| `fastOpus.claudeAgent.sdkVersion` | `latest` | Claude Agent SDK version the Claude agent loads through the shim: `latest` keeps it up to date from npm, `vscode` (or empty) is the one VS Code ships, or a version such as `0.3.352` (see [The Claude Agent SDK is kept up to date](#the-claude-agent-sdk-is-kept-up-to-date)). |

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

1. Run **Fast Claude: Disable Fast Mode for Claude Agent** and **Fast Claude: Remove Fast Models from Claude Code** (if you used them), then uninstall the extension.
2. Quit VS Code completely and start it again. VS Code runs the uninstall hook at that point. The hook removes the environment variable if it still points at the shim, removes `ANTHROPIC_API_KEY` if Fast Claude set it (on macOS that also removes the LaunchAgent once it holds no variable), takes Fast Claude's entries out of Claude Code's settings file, and turns the shim's fast mode off.
3. Then delete `%LOCALAPPDATA%\fast-opus` (on macOS and Linux: `~/.local/share/fast-opus`). The files are kept until then because a running VS Code may still load them.

## Development

Requires Node.js 22 or later. The architecture, the VS Code facts the shim relies on and a module map are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

```sh
npm ci
npm run build        # tsc + esbuild -> dist/extension.js, dist/uninstall.js
npm test             # unit tests (node:test), no network beyond 127.0.0.1
npm run test:sdk     # shim and Claude Code fast rows with the real Claude Agent SDK and CLI against a mock upstream
npm run test:vscode  # extension-host tests in an isolated VS Code instance
npm run test:all     # all of the above
npm run package      # builds fast-opus-<version>.vsix
```

- **Unit tests** run the real `@anthropic-ai/sdk` against a local mock SSE server with dummy keys. They cover request building, streaming, fallbacks and retries, the generated shim (both variants), the shim manager (with an injected environment variable setter, so the real user environment is never written), the environment variable stores of all three OSes (PowerShell, `launchctl` and its LaunchAgent, `environment.d`; with an injected process runner and temp folders), the store lock, settings validation, and the Claude Code proxy and settings file (a scripted upstream on 127.0.0.1 and temp files, never `~/.claude`).
- **`test:sdk`** needs VS Code's Claude SDK cache (`agent-host/sdk-cache/claude/<version>/<target>` in VS Code's user data folder: `%APPDATA%\Code`, `~/Library/Application Support/Code` or `~/.config/Code`; created once VS Code's built-in Claude agent has been used) and skips without it. It hard-links that cache into a temp store and runs Claude Code fully isolated (temp home, config and temp folders, dummy key, mock base URL), in native and in Copilot-routed session shape. It also writes the Claude Code entries to a temp settings file and checks, with VS Code's cached CLI and the Claude Code extension's CLI when that is installed, that the four rows are listed and reach the upstream as the real model with `speed: "fast"`.
- **`test:vscode`** expects VS Code at the default install path of the OS (`%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`, `/Applications/Visual Studio Code.app`, `/usr/share/code/code`). Set `FAST_OPUS_TEST_CODE_EXE` to the path of another VS Code executable to test against a different install. It starts that VS Code with a temp user-data dir and extensions dir and all other extensions disabled, so your own VS Code profile is not touched. The user settings point `fastOpus.baseUrl` at the mock server and turn off the built-in Claude and Codex agents. The environment is built from an allowlist with a dummy `ANTHROPIC_API_KEY`, so real credentials never reach it. In test mode the extension keeps its shim files and the Claude Code settings file it would edit under its global storage, and uses an in-memory environment variable store. *Enable Fast Mode for Claude Agent* is deliberately not run there.
- No test makes billed API calls.

## Privacy

Your API key is stored in VS Code's secret storage. **Set Up** also puts it into the user environment variable `ANTHROPIC_API_KEY`, after telling you so (see [Set up in one step](#set-up-in-one-step)); to recognize that value later, Fast Claude keeps a salted fingerprint of it, not the key, in `%LOCALAPPDATA%\fast-opus\api-key-env.json`. Fast Claude itself sends the key only to the configured API base URL and never writes it to logs. Log lines and error messages are redacted as a safety net (API keys, `Authorization` and `x-api-key` values including Basic credentials, key/token parameters and URL credentials). For the estimated cost, Fast Claude reads token counts, model names and timestamps from Claude Code's session logs; it never changes those logs and stores only totals. The proxy for Claude Code listens on `127.0.0.1` only and forwards requests, with their credentials and content, to `https://api.anthropic.com` and nowhere else; it stores nothing, and it logs only the method, path, model, speed and status of requests for a fast row. Fast Claude collects no telemetry.

## License

MIT
