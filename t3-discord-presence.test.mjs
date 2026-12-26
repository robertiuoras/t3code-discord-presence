// node --test claude-config/t3-discord-presence.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readCounts, buildActivity, prettyModel, normalizeSettings, settingsServer, settingsWindow, readStatus, isSidecar, appendLog, mergeCounts, parseFeed, cardFor, sshArgs, Link } from './t3-discord-presence.mjs'

const model = (m) => `'${JSON.stringify({ modelSelection: { model: m } })}'`

// Real column shapes from ~/.t3/userdata/statev2.sqlite (checked 15 Dec 2026)
function fixture() {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 't3p-')), 'statev2.sqlite')
  const d = new DatabaseSync(f)
  d.exec(`create table orchestration_v2_projection_runs (run_id text, thread_id text, provider text, status text, requested_at text, payload_json text);
          create table orchestration_v2_projection_threads (thread_id text, project_id text, title text, archived_at text, deleted_at text);
          create table projection_projects (project_id text, title text);`)
  const now = Date.parse('2026-12-15T10:00:00Z')
  const ago = (h) => new Date(now - h * 3600_000).toISOString()
  d.exec(`insert into projection_projects values ('p1','my-app'),('p2','website'),('p3','acme-client');
          insert into orchestration_v2_projection_threads values
            ('t1','p1','Client Jane Doe quote',null,null),('t2','p2','x',null,null),('t5','p3','y',null,null),
            ('thread:delegated-task:abc','p1','helper',null,null),
            ('t3','p1','archived','${ago(1)}',null),('t4','p1','stale',null,null);
          insert into orchestration_v2_projection_runs values
            ('r1','t1','claudeAgent','running','${ago(1)}',${model('claude-opus-5-5')}),
            ('r2','t2','antigravity','running','${ago(2)}',${model('gemini-4-neon')}),
            ('r6','t5','antigravity','running','${ago(0.5)}',${model('gemini-4-neon')}),
            ('r7','thread:delegated-task:abc','claudeAgent','running','${ago(0.2)}',${model('claude-sonnet-5-5')}),
            ('r3','t3','claudeAgent','running','${ago(1)}','{}'),('r4','t4','claudeAgent','running','${ago(20)}','{}'),
            ('r5','t1','claudeAgent','completed','${ago(3)}','{}');`)
  d.close()
  return { f, now }
}

test('counts live runs only: skips archived threads and runs older than 12 h', () => {
  const { f, now } = fixture()
  const c = readCounts(f, now)
  assert.equal(c.running.length, 4)
  assert.deepEqual(c.running.filter((r) => r.helper).map((r) => r.model), ['claude-sonnet-5-5'])
})

test('mixed AIs: "4 chats · 2 Antigravity, 2 Claude", T3 logo only, never a thread title', () => {
  const { f, now } = fixture()
  const a = buildActivity(readCounts(f, now), {}, now)
  assert.equal(a.details, '4 chats · 2 Antigravity, 2 Claude')
  assert.equal(a.state, 'Projects: my-app, website, acme-client')
  assert.equal(a.assets.large_image, 'icon')
  assert.equal(a.assets.small_image, undefined, 'one maker logo over a mix would mislead')
  assert.equal(a.timestamps.start, now - 2 * 3600_000)
  assert.doesNotMatch(JSON.stringify(a), /Jane|helper/)
})

test('model names, helpers off, hidden projects', () => {
  const { f, now } = fixture()
  const a = buildActivity(readCounts(f, now), { models: true, helpers: false, hideProjects: ['ACME-client'], projectsMax: 1 }, now)
  assert.equal(a.details, '3 chats · 2 Gemini 4 Neon, 1 Opus 5.5')
  assert.equal(a.state, 'Projects: my-app +1')
  assert.doesNotMatch(JSON.stringify(a), /acme|Sonnet/i)
})

test('every folder hidden drops the folder line instead of "in "', () => {
  const { f, now } = fixture()
  const a = buildActivity(readCounts(f, now), { hideProjects: 'my-app, website, acme-client' }, now)
  assert.equal(a.state, undefined)
  const b = buildActivity(readCounts(f, now), { projects: false }, now)
  assert.equal(b.state, undefined)
})

test('custom lines, AI as big picture, buttons need https', () => {
  const { f, now } = fixture()
  const a = buildActivity(readCounts(f, now), {
    look: 'custom', bigPicture: 'ai',
    lines: { busy1: '{running} agents: {providers}', busy2: 'top {top}' },
    buttons: [{ label: 'T3 Code', url: 'https://t3.codes' }, { label: 'bad', url: 'javascript:alert(1)' }]
  }, now)
  assert.equal(a.details, '4 agents: 2 Antigravity · 2 Claude')
  assert.equal(a.state, 'top Antigravity')
  assert.equal(a.assets.large_image, 'icon', 'mixed AIs: no single AI logo')
  assert.deepEqual(a.buttons, [{ label: 'T3 Code', url: 'https://t3.codes' }])
})

test('idle card, hide when idle, off, paused', () => {
  const idle = { running: [], today: 1 }
  const a = buildActivity(idle)
  assert.equal(a.details, 'Idle in T3 Code')
  assert.equal(a.state, '1 chat today')
  assert.equal(a.timestamps, undefined)
  assert.equal(a.assets.small_image, undefined)
  assert.equal(buildActivity(idle, { whenIdle: 'hide' }), null)
  assert.equal(buildActivity(idle, { on: false }), null)
  assert.equal(buildActivity(idle, { pausedUntil: Date.now() + 60_000 }), null)
  assert.ok(buildActivity(idle, { pausedUntil: Date.now() - 1 }))
})

test('one AI: "N Claude chats running" with its logo; one chat counted once even with two open runs', () => {
  const now = Date.parse('2026-12-15T10:00:00Z')
  const run = (thread, project, h = 1) => ({ at: now - h * 3600_000, provider: 'claudeAgent', model: 'claude-opus-5-5', project, helper: false, thread })
  const a = buildActivity({ running: [run('a', 'assistant'), run('b', 'assistant'), run('c', 'guarddeck'), run('d', 'assistant')], today: 9 }, {}, now)
  assert.equal(a.details, '4 Claude chats running')
  assert.equal(a.state, 'Projects: assistant, guarddeck')
  assert.equal(a.assets.small_image, 'https://claude.ai/apple-touch-icon.png')
  const one = buildActivity({ running: [run('a', 'assistant')], today: 1 }, {}, now)
  assert.equal(one.details, '1 Claude chat running')
  assert.equal(one.state, 'Project: assistant')
  const { f } = fixture()
  const d = new DatabaseSync(f)
  d.exec(`insert into orchestration_v2_projection_runs values ('r8','t1','claudeAgent','running','${new Date(now - 600_000).toISOString()}','{}')`)
  d.close()
  assert.equal(readCounts(f, now).running.length, 4, 't1 has two running runs: still one chat')
})

test('prettyModel and settings clean-up', () => {
  assert.equal(prettyModel('claude-opus-5-5'), 'Opus 5.5')
  assert.equal(prettyModel('claude-fable-5-2'), 'Fable 5.2')
  assert.equal(prettyModel('gemini-4-neon'), 'Gemini 4 Neon')
  assert.equal(prettyModel('gpt-6-luna'), 'GPT-6 Luna')
  const s = normalizeSettings({ look: 'evil', projectsMax: 99, buttons: [1, 2, 3], extra: 1, lines: { busy1: 'x'.repeat(500) } })
  assert.equal(s.look, 'ai')
  assert.equal(s.projectsMax, 3)
  assert.equal(s.buttons.length, 2)
  assert.equal(s.extra, undefined)
  assert.equal(s.lines.busy1.length, 128)
})

test('settings server: saves local JSON posts, refuses other sites and form posts', async () => {
  let saved = null
  const srv = settingsServer({ getState: () => ({ ok: 1 }), save: (x) => (saved = normalizeSettings(x)) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  try {
    const post = (headers, body = '{"look":"counts"}') => fetch(`${base}/api/settings`, { method: 'POST', headers, body })
    assert.equal((await post({ 'content-type': 'application/json', origin: 'https://evil.example' })).status, 403)
    assert.equal((await post({ 'content-type': 'text/plain' })).status, 403)
    assert.equal(saved, null)
    const ok = await post({ 'content-type': 'application/json', origin: base })
    assert.equal(ok.status, 200)
    assert.equal(saved.look, 'counts')
    assert.deepEqual(await (await fetch(`${base}/api/state`)).json(), { ok: 1 })
    assert.equal((await fetch(`${base}/`)).status, 200)
    assert.equal((await fetch(`${base}/logo/claude.png`)).headers.get('content-type'), 'image/png')
  } finally {
    srv.close()
  }
})

test('settings window: runs only on demand, writes the settings file, quits once its page goes quiet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3w-'))
  const file = path.join(dir, 'discord-presence.json')
  const statusFile = path.join(dir, 'status.json')
  fs.writeFileSync(statusFile, JSON.stringify({ pid: process.pid, connected: true, at: 1, error: null }))
  assert.equal(readStatus(statusFile).connected, true)
  assert.equal(readStatus(path.join(dir, 'none.json')), null)
  const srv = settingsWindow({ port: 0, idleMs: 1500, open: false, file, statusFile })
  await new Promise((r) => srv.once('listening', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const st = await (await fetch(`${base}/api/state`)).json()
  assert.equal(st.helper, true)
  assert.equal(st.discord.connected, true)
  const r = await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{"look":"counts","models":true}' })
  assert.equal(r.status, 200)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).look, 'counts')
  const closed = await new Promise((res) => { srv.once('close', () => res(true)); setTimeout(() => res(false), 6000) })
  assert.equal(closed, true, 'window should quit by itself when nobody is looking')
})

test('discord socket path per platform', async () => {
  const { ipcPath } = await import('./t3-discord-presence.mjs')
  assert.equal(ipcPath(0, 'win32'), '\\\\?\\pipe\\discord-ipc-0')
  assert.equal(ipcPath(1, 'darwin', { TMPDIR: '/var/folders/x/T/' }), path.join('/var/folders/x/T/', 'discord-ipc-1'))
  assert.equal(ipcPath(0, 'linux', { XDG_RUNTIME_DIR: '/run/user/1000' }), path.join('/run/user/1000', 'discord-ipc-0'))
})

test('T3 Code closed on macOS/Linux reads as closed (pgrep exit 1), an unknown failure as open', async () => {
  const { t3Running } = await import('./t3-discord-presence.mjs')
  const fail = (status) => () => { throw Object.assign(new Error('x'), { status }) }
  assert.equal(t3Running('darwin', fail(1)), false)
  assert.equal(t3Running('linux', fail(1)), false)
  assert.equal(t3Running('darwin', fail(null)), true)
  assert.equal(t3Running('darwin', () => ''), true)
  assert.equal(t3Running('win32', () => 'INFO: No tasks are running'), false)
})

test('a lock left by a killed copy does not stop the next start when its pid now belongs to another program', () => {
  const alive = () => true
  const win = (cmd) => isSidecar(4242, { platform: 'win32', kill: alive, exec: () => `${cmd}\r\n` })
  assert.equal(win('"C:\\Program Files\\Discord\\Discord.exe"'), false)
  assert.equal(win('"node.exe" "C:\\x\\t3-discord-presence.mjs"'), true)
  assert.equal(isSidecar(4242, { kill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) } }), false)
})

test('the log keeps history, and stays small', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 't3p-')), 'x.log')
  appendLog(f, 'started pid 1'); appendLog(f, 'accepted {}')
  assert.match(fs.readFileSync(f, 'utf8'), /started pid 1\n.*accepted \{\}\n$/)
  for (let i = 0; i < 200; i++) appendLog(f, `line ${i}`, 2000)
  const t = fs.readFileSync(f, 'utf8')
  assert.ok(t.length <= 2000); assert.match(t, /line 199\n$/)
})

test('Windows: the keeper starts the sidecar, and is stopped before it on reinstall and uninstall', () => {
  const read = (n) => fs.readFileSync(new URL(n, import.meta.url), 'utf8')
  assert.match(read('./keep-running.vbs'), /sh\.Run\(Trim\(cmd\), 0, True\)/)
  for (const f of ['./install-windows.ps1', './uninstall-windows.ps1']) {
    const t = read(f)
    assert.ok(t.indexOf("Name='wscript.exe'") > 0 && t.indexOf("Name='wscript.exe'") < t.indexOf("Name='node.exe'"), f)
  }
  assert.match(read('./install-windows.ps1'), /Argument "\/\/B `"\$keep`"/)
})

const chat = (thread, project, provider = 'claudeAgent') => ({ thread, at: 1000, provider, model: '', project, helper: false })

test('several computers: chats add up, a chat both know counts once, a computer with T3 closed adds nothing', () => {
  const mac = { t3Open: true, running: [chat('a', 'app'), chat('b', 'app')], today: 3 }
  const pc = { t3Open: true, running: [chat('b', 'app'), chat('c', 'site')], today: 2 }
  assert.deepEqual(mergeCounts([mac, pc]).running.map((r) => r.thread), ['a', 'b', 'c'])
  assert.equal(mergeCounts([mac, pc]).today, 5)
  const a = cardFor(mac, [pc], {})
  assert.equal(a.details, '3 Claude chats running')
  assert.equal(a.state, 'Projects: app, site')
  assert.equal(cardFor({ ...mac, t3Open: false }, [pc], {}).details, '2 Claude chats running', 'T3 closed here, open there')
  assert.equal(cardFor({ ...mac, t3Open: false }, [{ ...pc, t3Open: false }], {}), null)
})

test('a second login of an AI ("claudeMacmini") counts as that AI', () => {
  const a = cardFor({ t3Open: true, running: [chat('a', 'app'), chat('b', 'app', 'claudeMacmini')], today: 2 }, [], {})
  assert.equal(a.details, '2 Claude chats running')
  assert.equal(a.assets.small_image, 'https://claude.ai/apple-touch-icon.png')
})

test('a feed line is checked, and a host that ssh would read as an option is dropped', () => {
  assert.equal(parseFeed('Welcome to Ubuntu'), null)
  assert.equal(parseFeed('{"running":5,"t3Open":true}'), null)
  const f = parseFeed(JSON.stringify({ t3Open: true, today: 'x', running: [{ ...chat('a', 'p'.repeat(500)), title: 'secret' }, null, { at: 'no' }] }))
  assert.equal(f.today, 0)
  assert.equal(f.running.length, 1)
  assert.equal(f.running[0].project.length, 80)
  assert.equal(f.running[0].title, undefined)
  const s = normalizeSettings({ computers: [{ host: '-oProxyCommand=evil' }, { host: 'a b' }, { name: 'PC', host: 'me@pc', port: 2222, command: 'x --feed' }] })
  assert.deepEqual(s.computers, [{ name: 'PC', host: 'me@pc', port: 2222, command: 'x --feed', on: true }])
  assert.deepEqual(sshArgs(s.computers[0]).slice(-2), ['me@pc', 'x --feed'])
  assert.ok(sshArgs(s.computers[0]).includes('2222'))
  // measured 27 Dec 2026: a forced "-p 22" overrode the port in ~/.ssh/config and reached another ssh server
  assert.ok(!sshArgs(normalizeSettings({ computers: [{ host: 'me@pc' }] }).computers[0]).includes('-p'))
})

test('bad hand edits: a NUL never reaches spawn, two computers never share a name, an unknown flag starts nothing', async () => {
  const s = normalizeSettings({ computers: [{ name: 'PC', host: 'me@a', command: 'x\0y' }, { name: 'PC', host: 'me@b' }] })
  assert.equal(s.computers[0].command, 'xy')
  assert.deepEqual(s.computers.map((c) => c.name), ['PC', 'PC (2)'])
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  assert.equal(spawnSync(process.execPath, [fileURLToPath(new URL('./t3-discord-presence.mjs', import.meta.url)), '--nope']).status, 2)
})

test('a link hands over counts, keeps them through a short drop, clears them after it, and dials again', async () => {
  const { spawn } = await import('node:child_process')
  const line = JSON.stringify({ t3Open: true, today: 1, running: [chat('a', 'app')] })
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await wait(25); assert.ok(f(), String(f)) }
  let dials = 0
  const start = (_cmd, _args, opts) => {
    dials++
    // the first call answers in two pieces and hangs up; the second never answers
    const code = dials === 1 ? `process.stdout.write(${JSON.stringify(line.slice(0, 20))});setTimeout(()=>{console.log(${JSON.stringify(line.slice(20))})},50);console.error('Permission denied')` : 'setInterval(()=>{},1000)'
    return spawn(process.execPath, ['-e', code], opts)
  }
  let changes = 0
  const lost = []
  const l = new Link({ name: 'PC', host: 'x', port: 22, command: 'y' }, () => changes++, { start, graceMs: 400, retryMs: 50, onLost: (why) => lost.push(why) })
  try {
    await until(() => l.data?.running.length === 1)
    await until(() => dials === 2)
    assert.ok(l.data, 'a short drop keeps the count')
    await until(() => l.data === null)
    assert.equal(changes, 2)
    assert.deepEqual(lost, ['Permission denied'])
  } finally { l.close() }
})

test('the settings page switches a computer on or off but cannot change what runs over ssh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3c-'))
  const file = path.join(dir, 's.json')
  const statusFile = path.join(dir, 'status.json')
  const pc = { name: 'PC', host: 'me@pc', port: 22, command: 'node x --feed', on: true }
  fs.writeFileSync(file, JSON.stringify({ computers: [pc] }))
  fs.writeFileSync(statusFile, JSON.stringify({ pid: process.pid, connected: true, computers: [{ name: 'PC', connected: true, t3Open: true, running: [chat('zz', 'app')], today: 1 }] }))
  const srv = settingsWindow({ port: 0, open: false, file, statusFile })
  await new Promise((r) => srv.once('listening', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  try {
    const st = await (await fetch(`${base}/api/state`)).json()
    assert.deepEqual(st.computers[1], { name: 'PC', on: true, connected: true, t3Open: true, running: 1 })
    await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ computers: [{ ...pc, on: false, host: 'evil', command: 'evil' }, { name: 'new', host: 'evil' }] }) })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).computers, [{ ...pc, on: false }])
  } finally { srv.closeAllConnections(); srv.close() }
})
