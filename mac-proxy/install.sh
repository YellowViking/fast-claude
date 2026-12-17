#!/bin/sh
# Copies the Mac fast-mode setup from this folder to where the launchd jobs expect it, then
# (re)loads the jobs. Safe to re-run. It does not touch ~/.claude/settings.json or VS Code's
# chatLanguageModels.json: see README.md for those two edits.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HOME/.local/share/fast-mode" "$HOME/.local/bin" "$HOME/.local/share/launchers" "$HOME/Library/LaunchAgents"
cp "$here/proxy.mjs" "$here"/bench/*.py "$HOME/.local/share/fast-mode/"
cp "$here"/bin/* "$HOME/.local/bin/" && chmod +x "$HOME/.local/bin/claude-model-list-sync" "$HOME/.local/bin/vscode-claude-sdk-update"
cp "$here"/launchers/* "$HOME/.local/share/launchers/" && chmod +x "$HOME/.local/share/launchers/"*
for plist in "$here"/launchd/*.plist; do
  label=$(basename "$plist" .plist)
  # The plists carry absolute paths under /Users/buyuchen; rewrite them for this user.
  sed "s|/Users/buyuchen|$HOME|g" "$plist" > "$HOME/Library/LaunchAgents/$label.plist"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$label.plist"
done
echo "Installed. Proxy log: ~/Library/Logs/claude-fast-proxy.log"
