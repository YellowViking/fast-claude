# Mac setup: fast mode through a local proxy

This folder is the original fast-mode setup for the Mac: a proxy that launchd keeps running, with scripts
around it. It needs no extension, and it covers the **Claude Code extension and CLI**, where `/fast`
answers "Fast mode is not available in the Agent SDK".

**The Fast Claude extension in the rest of this repo now does the same on macOS as on Windows**, from one
code base: the picker rows, the proxy (inside VS Code), the sign-in entry, and an up-to-date Claude Agent
SDK for VS Code's Claude agent. Use one or the other, not both. See
[Switch to the extension](#switch-to-the-extension) below.

| | This folder | The extension |
| --- | --- | --- |
| Proxy | a launchd job, also up while VS Code is closed | inside VS Code, up while a window is open |
| Needs | Homebrew Node at `/opt/homebrew/bin/node` | nothing besides VS Code |
| Picker rows | every model from `/v1/models`, plus the fast rows | the four fast rows |
| Claude Agent SDK | newest release on the minor line VS Code Insiders pins | newest release (or a pinned one) |
| Settings file | you edit it by hand | written and removed by commands |
| Windows, Linux | no | yes |

It enables fast mode (`speed: "fast"`) for:

| Model | Picker row | Model name sent by the client | Fast price per MTok (in / out) |
| --- | --- | --- | --- |
| Claude Opus 5.5 | Claude Opus 5.5 ⚡ Fast | `fast-claude-opus-5-5` | $8 / $40 |
| Claude Fable 5.2 | Claude Fable 5.2 ⚡ Fast | `fast-claude-fable-5-2` | $16 / $80 |

## How it works

1. **`proxy.mjs`** listens on `127.0.0.1:8788` and forwards everything to `api.anthropic.com`. When a
   Messages request names a model that starts with `fast-claude-` or ends in `-fast`, it sends the real
   model name plus `"speed": "fast"`. A 429 on a fast request is retried once at standard speed. It logs one
   line per request (no bodies, no keys) to `~/Library/Logs/claude-fast-proxy.log`.
2. **`bin/claude-model-list-sync`** rewrites `modelPicker.options` in `~/.claude/settings.json` from
   `GET /v1/models`, and adds a `fast-<id>` row for every model in its `FAST` set. **To enable fast mode for
   another model, add its id to `FAST`** and run the script. It also keeps the Fable entry of the env
   launcher on the newest Fable id.
3. **`bin/vscode-claude-sdk-update`** runs the sync every day (06:00 and at login) and keeps the Claude
   Agent SDK that VS Code Insiders' agent host loads up to date.
4. **`launchd/`** holds the three LaunchAgents and **`launchers/`** the named wrappers they start (so
   Login Items shows readable names).

The row names start with `fast-` on purpose: VS Code's Claude agent host rewrites `claude-x-y-z-fast` back
to `claude-x-y-z`, but passes ids that do not start with `claude-` through unchanged.

## Install

```sh
./install.sh
```

Then make two edits by hand (they hold account-specific values, so they are not in this repo):

1. `~/.claude/settings.json`: set `env.ANTHROPIC_BASE_URL` to `http://127.0.0.1:8788`, and keep
   `env.ANTHROPIC_API_KEY`. Optionally set `"model": "fast-claude-fable-5-2"` (or `fast-claude-opus-5-5`)
   to make fast the default. Run `~/.local/bin/claude-model-list-sync` once to write the picker rows.
2. Copilot Chat's "Anthropic Custom" provider (`chatLanguageModels.json` in the VS Code Insiders user
   folder): add a model with id `claude-fable-5-2-fast` (and/or `claude-opus-5-5-fast`) whose `url` is
   `http://127.0.0.1:8788/v1/messages`, `contextWindow` 1000000 and `maxOutputTokens` 128000.

Quit VS Code completely (Cmd+Q) and reopen it so the pickers reload.

## Check it

```sh
tail -f ~/Library/Logs/claude-fast-proxy.log
# POST /v1/messages model=claude-fable-5-2 speed=fast -> 200
```

If every Claude request fails with a connection error, the proxy is down:
`launchctl kickstart -k gui/$(id -u)/com.buyuchen.claude-fast-proxy`, or remove `ANTHROPIC_BASE_URL`.

## Switch to the extension

The two setups use the same places, so remove this one first:

- Its proxy holds port 8788. The extension would work next to it on 8789, but then two proxies run.
- Its login job sets `VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT` to its own SDK folder. Fast Claude treats a
  value it did not set as a developer override and will not replace it.
- `~/.claude/settings.json` already sets `ANTHROPIC_BASE_URL`. Fast Claude leaves such a file alone.

```sh
./uninstall.sh
```

That stops and removes the three launchd jobs, clears the variables the login job set, and deletes the
files `install.sh` copied. It prints what is left for you, because `install.sh` did not write it either:
remove `env.ANTHROPIC_BASE_URL` (and, if you like, the `fast-*` rows) from `~/.claude/settings.json`, and
the Copilot Chat models that point at `http://127.0.0.1:8788`. Then quit VS Code (Cmd+Q), start it again
and run **Fast Claude: Set Up**.

To go back, run **Fast Claude: Remove Fast Models from Claude Code** and
**Fast Claude: Disable Fast Mode for Claude Agent**, then `./install.sh`.

## Benchmarks

`bench/` holds the scripts used to measure it (they call the API directly and cost real money):

- `bench.py`: Opus 5.5 standard vs fast, tokens per second.
- `effort-bench.py`: Opus 5.5 fast across effort levels.
- `bench-models.py [budget_usd] [runs]`: Opus 5.5 vs Fable 5.2, standard vs fast, and both in fast mode
  across effort levels.
