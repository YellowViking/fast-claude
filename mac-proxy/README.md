# Mac setup: fast mode through a local proxy

This folder is the fast-mode setup that runs on the Mac. It is separate from the Fast Claude extension in
the rest of this repo: it needs no extension, and it also covers the **Claude Code extension and CLI**,
where `/fast` answers "Fast mode is not available in the Agent SDK".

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

## Benchmarks

`bench/` holds the scripts used to measure it (they call the API directly and cost real money):

- `bench.py`: Opus 5.5 standard vs fast, tokens per second.
- `effort-bench.py`: Opus 5.5 fast across effort levels.
- `bench-models.py [budget_usd] [runs]`: Opus 5.5 vs Fable 5.2, standard vs fast, and both in fast mode
  across effort levels.

Note for the Fast Claude extension: its legacy check flags a loopback `ANTHROPIC_BASE_URL` and extra picker
rows as leftovers. On a machine that uses this setup, that warning is expected.
