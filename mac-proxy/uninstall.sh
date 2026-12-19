#!/bin/sh
# Removes what install.sh installed: the three launchd jobs and the files it copied. Use it to
# switch to the Fast Claude extension, which does the same from inside VS Code. Safe to re-run.
# It does not touch ~/.claude/settings.json or VS Code's chatLanguageModels.json (install.sh did
# not write them either), and it keeps the SDK copies and the logs; it prints what is left.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
uid=$(id -u)
sdk_root="$HOME/.local/share/vscode-agent-sdk/claude"

for plist in "$here"/launchd/*.plist; do
  label=$(basename "$plist" .plist)
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$label.plist"
done

# The variables the env job set for this login session. The SDK root only while it is still ours:
# the Fast Claude extension uses the same variable for its own folder.
if [ -f "$HOME/.local/share/launchers/VS Code Claude SDK Env" ]; then
  launchctl unsetenv ANTHROPIC_CUSTOM_MODEL_OPTION 2>/dev/null || true
  launchctl unsetenv ANTHROPIC_CUSTOM_MODEL_OPTION_NAME 2>/dev/null || true
fi
if [ "$(launchctl getenv VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT 2>/dev/null || true)" = "$sdk_root" ]; then
  launchctl unsetenv VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT
fi

for f in "$here"/launchers/*; do rm -f "$HOME/.local/share/launchers/$(basename "$f")"; done
for f in "$here"/bin/*; do rm -f "$HOME/.local/bin/$(basename "$f")"; done
for f in "$here/proxy.mjs" "$here"/bench/*.py; do rm -f "$HOME/.local/share/fast-mode/$(basename "$f")"; done
rmdir "$HOME/.local/share/launchers" "$HOME/.local/share/fast-mode" 2>/dev/null || true

cat <<EOF
Removed the launchd jobs and the files install.sh copied.

Left for you, because install.sh did not write them:
  1. ~/.claude/settings.json: remove env.ANTHROPIC_BASE_URL (http://127.0.0.1:8788), or every
     Claude Code request fails now that the proxy is gone. Remove the fast-* rows from
     modelPicker.options too if you want Fast Claude to add its own.
  2. The Copilot Chat models that point at http://127.0.0.1:8788 (chatLanguageModels.json).
  3. Optional: ~/.local/share/vscode-agent-sdk (SDK copies) and the logs in ~/Library/Logs
     (claude-fast-proxy*.log, vscode-claude-sdk-update.log).

Then quit VS Code completely (Cmd+Q), start it again and run "Fast Claude: Set Up".
EOF