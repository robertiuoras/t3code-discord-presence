# For coding agents: set this up for a user

Goal: the user's Discord profile shows their T3 Code activity from sign-in onwards, and they can change it themselves.

## Windows (tested)

1. Check `node -v` is 22.5 or newer and the Discord desktop app is installed. If Node is older, ask the user to update it from https://nodejs.org.
2. Clone to a folder that will stay put (the sign-in task points at it):
   `git clone https://github.com/robertiuoras/t3code-discord-presence "$env:USERPROFILE\t3code-discord-presence"`
3. Run `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\t3code-discord-presence\install-windows.ps1"`.
   It registers the sign-in task `T3DiscordPresence`, starts it, and adds the Start menu shortcut **T3 Discord settings**. Safe to re-run (it replaces the old copy).
4. Verify: from the folder, `node t3-discord-presence.mjs --once` prints Discord's answer when Discord is open; `--print` shows the card without sending. `~/.t3/discord-presence.status.json` shows `"connected": true` for the background copy.
5. Tell the user: open **T3 Discord settings** from the Start menu to change the card, or edit `%USERPROFILE%\.t3\discord-presence.json` in any text editor.

## macOS (tested)

1. Check Node is 22.5 or newer and the Discord desktop app is installed.
2. Clone to a folder that will stay put (the login item points at it), then run `./install-macos.sh`. It registers the launchd agent `com.t3code.discord-presence`, starts it, and adds `~/Applications/T3 Discord settings.app`. Safe to re-run.
3. Verify: `~/.t3/discord-presence.status.json` shows `"connected": true` and `"error": null`.

## Linux (untested)

Same code; Discord's socket is found under `$XDG_RUNTIME_DIR` / `$TMPDIR`. Run `node t3-discord-presence.mjs` from a systemd user unit. Tell the user it is untested there.

## Changing settings for the user

Edit `~/.t3/discord-presence.json`; the running copy reloads it within a second. Every key and token is in README.md ("Change what it shows"). Keep it valid JSON. Examples:

- "show model names": `"models": true`
- "hide my client folder": add the folder name to `"hideProjects"`
- "no folders at all": `"projects": false`
- "hide when idle": `"whenIdle": "hide"`
- "pause for an hour": `"pausedUntil"` = now in ms + 3600000
- "count my other computer too": add it to `"computers"` (README, "Count several computers"); first check `ssh <host> <command>` prints a JSON line
- "turn it off": `"on": false`

## Rules

- The card must never show chat titles or message text; keep it to counts, AI/model names and folder names.
- One copy runs at a time (PID lock in the temp folder). Do not start extra copies.
- `connected: true` and `accepted` do not prove the card is visible: Discord answers the same when Settings > Activity Privacy > **Share my activity** is off. Never report it working until the user's Discord profile shows "Playing T3 Code".
- Tests: `npm test` (no network, no Discord needed).
- Uninstall: `uninstall-windows.ps1` or `uninstall-macos.sh` (keeps the settings file).
