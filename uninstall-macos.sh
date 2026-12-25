#!/bin/bash
# Removes what install-macos.sh added and clears the Discord card. Your settings file stays.
LABEL=com.t3code.discord-presence
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
rm -rf "$HOME/Applications/T3 Discord settings.app"
echo 'Removed. Settings kept in ~/.t3/discord-presence.json (delete it to reset).'
