# T3 Code Discord presence

Shows what [T3 Code](https://t3.codes) is doing on your Discord profile: how many chats are running, on which AI, with that AI's logo.

```
T3 Code
5 chats · 3 Claude, 2 Antigravity
Projects: my-app, website
12:04 elapsed
```

![Settings window](docs/settings.png)

- **Per-AI counts with logos**: Claude, Codex (OpenAI), Antigravity, Cursor. Optionally per model. The AI's logo shows only when one AI runs every chat; a mix shows the T3 logo alone.
- **Private where it matters**: only counts, AI/model names and project folder names. Never a chat title or message. Hide any folder, or all of them.
- **Light**: one small Node process, zero dependencies, wakes only when T3 Code writes its state. No server runs in the background.
- **Settings window** that opens on demand and closes itself, or edit one JSON file by hand.
- Pause for 30 min / 1 h / 4 h, hide the card when idle, your own text with `{tokens}`, up to 2 link buttons.

## Install (Windows)

Needs [Node.js 22.5+](https://nodejs.org) and the Discord desktop app.

```powershell
git clone https://github.com/robertiuoras/t3code-discord-presence
cd t3code-discord-presence
powershell -NoProfile -ExecutionPolicy Bypass -File install-windows.ps1
```

That starts it now, at every sign-in and on unlock, starts it again if something kills it, and adds **T3 Discord settings** to the Start menu. Remove it with `uninstall-windows.ps1` (your settings file is kept).

**Or ask your coding agent:** "set up github.com/robertiuoras/t3code-discord-presence for me". [AGENTS.md](AGENTS.md) tells it exactly what to do.

## Install (macOS)

Same needs: Node.js 22.5+ and the Discord desktop app.

```bash
git clone https://github.com/robertiuoras/t3code-discord-presence
cd t3code-discord-presence
./install-macos.sh
```

That starts it now and at every login, and adds **T3 Discord settings** to `~/Applications` (open it from Spotlight). Remove it with `./uninstall-macos.sh`.

### Linux (untested)

Run `node t3-discord-presence.mjs` from a systemd user unit. Reports welcome.

## Change what it shows

**Settings window**: Start menu (macOS: Spotlight) > *T3 Discord settings*, or `npm run settings`. It opens at `http://127.0.0.1:47331`, saves as you click, shows a live preview, and quits about a minute after you close the tab.

**By hand**: edit `~/.t3/discord-presence.json` (Windows: `%USERPROFILE%\.t3\discord-presence.json`). The running process picks up the save within a second; Discord shows it within about 15 s (its rate limit). Missing keys use the defaults; invalid values are ignored.

```json
{
  "on": true,
  "look": "ai",
  "models": false,
  "projects": true,
  "projectsMax": 3,
  "hideProjects": ["client-work"],
  "helpers": true,
  "elapsed": true,
  "bigPicture": "t3",
  "smallPicture": "ai",
  "whenIdle": "card",
  "pausedUntil": 0,
  "lines": { "busy1": "{ai}", "busy2": "in {projects}", "idle1": "Idle in T3 Code", "idle2": "{today} {chats} today" },
  "buttons": [{ "label": "My site", "url": "https://example.com" }]
}
```

| Key | Values | What it does |
|---|---|---|
| `on` | `true` / `false` | Master switch; `false` clears the card at once |
| `look` | `ai`, `counts`, `projects`, `custom` | `ai` = "4 Claude chats running" or "5 chats · 3 Claude, 2 Antigravity"; `counts` = "5 chats running"; `projects` = counts plus folders; `custom` = your `lines` |
| `models` | bool | Name models instead of AIs |
| `projects` | bool | Show project folder names (anyone who views your profile can read them) |
| `projectsMax` | 1-4 | Folders on the line; the rest show as `+2` |
| `hideProjects` | list of folder names | Never shown, whatever the look |
| `helpers` | bool | Count chats T3 started on behalf of another chat |
| `elapsed` | bool | Discord's timer, from the oldest running chat |
| `bigPicture` | `t3`, `ai` | Big image: T3 logo or the busiest AI's logo |
| `smallPicture` | `ai`, `t3`, `none` | Corner badge |
| `whenIdle` | `card`, `hide` | When nothing runs: show the idle lines, or no card |
| `pausedUntil` | epoch ms | Card hidden until then |
| `computers` | list | Other computers whose chats count too, see below |
| `lines` | 4 strings, 128 chars max | Used when `look` is `custom` |
| `buttons` | up to 2 `{label, url}` | `https://` links only; Discord hides buttons on your own view of your profile |

Tokens for `lines`:

| Token | Becomes |
|---|---|
| `{running}` | number of chats running |
| `{chats}` | "N chats" |
| `{aichats}` | "4 Claude chats running" (one AI) or "5 chats · 3 Claude, 2 Antigravity" |
| `{where}` | "Projects: my-app, website" |
| `{ai}` | AIs, or models when `models` is on |
| `{providers}` | AIs ("3 Claude · 2 Codex") |
| `{models}` | models |
| `{top}` | the busiest AI |
| `{projects}` | shown folders, `+N` for the rest |
| `{project}` | first folder |
| `{today}` | chats run today |
| `{todaychats}` | "N chats" today |

### Count several computers

Chats on your other computers can count on the same card. Each needs this repo cloned, Node 22.5+, and an ssh login that works from here without a password prompt. Nothing has to be installed there and no port is opened: this copy keeps one ssh connection to each, and hears of a change when it happens. Add them to the settings file:

```json
"computers": [
  { "name": "Desktop", "host": "me@desktop", "command": "node C:\\t3code-discord-presence\\t3-discord-presence.mjs --feed" },
  { "name": "Mac mini", "host": "me@mini.local", "port": 2222, "command": "/opt/homebrew/bin/node t3code-discord-presence/t3-discord-presence.mjs --feed" }
]
```

`port` is only needed when it is not the one ssh uses by itself. `command` is what runs on that computer (full path to `node` if ssh does not find it). A computer that is asleep or offline stops counting after a minute and comes back by itself. The settings window lists them with a switch each; the log says why a connection failed.

A line whose `{projects}` or `{where}` would come out empty is dropped.

## Check it

```
node t3-discord-presence.mjs --print   # the card it would show, nothing sent
node t3-discord-presence.mjs --once    # send it once and print Discord's answer
npm test
```

**Log says `accepted` but no card shows?** Discord accepts the card even when sharing is off, and tells this script nothing. In Discord open Settings > Activity Privacy and turn on **Share my activity**. Your own profile should then say "Playing T3 Code".

Log: `%TEMP%\t3-discord-presence.log` (Windows) or `$TMPDIR/t3-discord-presence.log`. Current state: `~/.t3/discord-presence.status.json`.

Environment overrides: `T3_PRESENCE_APP_ID` (your own Discord application), `T3_PRESENCE_SETTINGS`, `T3_PRESENCE_STATUS`, `T3_PRESENCE_PORT`.

## How it works

T3 Code keeps its state in `~/.t3/userdata/statev2.sqlite`. This opens it read-only with Node's built-in `node:sqlite`, counts the running chats by AI and model, and sends one `SET_ACTIVITY` to Discord's local RPC socket (the one games use). It uses a public "T3 Code" Discord application; AI logos are loaded by Discord from each vendor's site.

Not affiliated with T3 Code, Discord, Anthropic, OpenAI, Google or Cursor; logos belong to their owners.

## License

MIT
