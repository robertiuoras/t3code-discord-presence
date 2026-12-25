#!/bin/bash
# Installs T3 Code Discord presence for the current macOS user:
#   1. a login item (launchd agent com.t3code.discord-presence) that runs the sidecar, and starts it now
#   2. ~/Applications/T3 Discord settings.app, which opens the settings window
# Safe to run again (it replaces both). Undo with uninstall-macos.sh.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$DIR/t3-discord-presence.mjs"
LABEL=com.t3code.discord-presence
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
APP="$HOME/Applications/T3 Discord settings.app"
DOMAIN="gui/$(id -u)"

# Homebrew's and the nodejs.org path survive a Node upgrade; an nvm path names one version, so it comes last.
NODE=""
for n in /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node || true)"; do
  [ -x "$n" ] || continue
  if "$n" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)'; then NODE="$n"; break; fi
done
[ -n "$NODE" ] || { echo "Node.js 22.5 or newer is needed: https://nodejs.org" >&2; exit 1; }

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs" "$HOME/Applications"
rm -f "$PLIST"
plutil -create xml1 "$PLIST"
plutil -insert Label -string "$LABEL" "$PLIST"
plutil -insert ProgramArguments -array "$PLIST"
plutil -insert ProgramArguments.0 -string "$NODE" "$PLIST"
plutil -insert ProgramArguments.1 -string "$SCRIPT" "$PLIST"
plutil -insert RunAtLoad -bool true "$PLIST"
plutil -insert KeepAlive -bool true "$PLIST"
plutil -insert ThrottleInterval -integer 60 "$PLIST"
plutil -insert ProcessType -string Background "$PLIST"
plutil -insert StandardOutPath -string "$HOME/Library/Logs/t3-discord-presence.log" "$PLIST"
plutil -insert StandardErrorPath -string "$HOME/Library/Logs/t3-discord-presence.log" "$PLIST"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for _ in $(seq 20); do launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
launchctl enable "$DOMAIN/$LABEL"
launchctl bootstrap "$DOMAIN" "$PLIST"

rm -rf "$APP"
osacompile -o "$APP" - >/dev/null <<OSA
do shell script quoted form of "$NODE" & " " & quoted form of "$SCRIPT" & " --settings >/dev/null 2>&1 &"
OSA

echo 'Installed. The card appears on Discord within a few seconds while T3 Code runs a chat.'
echo 'Change it: open "T3 Discord settings" from Spotlight, or edit ~/.t3/discord-presence.json'
