#!/usr/bin/env node
// Discord Rich Presence for T3 Code (https://t3.codes): how many chats are running, on which
// AI, in which project folders, on your Discord profile. T3 Code has no presence of its own,
// so this is a small sidecar process.
//
// Privacy: reads T3's own state DB read-only (~/.t3/userdata/statev2.sqlite) and only ever
// puts counts, AI/model names and project folder names on the card; never a chat title or a
// message. Folders can be hidden one by one or all together.
//
// Cost: wakes when T3 writes its DB (fs.watch) plus a 5 min backstop; Discord closed = one
// failed socket connect a minute; T3 closed = card cleared.
//
// Settings live in ~/.t3/discord-presence.json; the sidecar watches that file, so a change
// reaches Discord at once (within Discord's rate limit). No server runs in the background:
// the settings window (--settings) serves its page on 127.0.0.1:47331 only while open and
// quits about a minute after its tab closes.
//
//   node t3-discord-presence.mjs            run (the installer starts this at sign-in)
//   node t3-discord-presence.mjs --settings open the settings window
//   node t3-discord-presence.mjs --print    print the card it would show, then exit
//   node t3-discord-presence.mjs --feed     print this computer's counts, one JSON line per change
//                                           (another computer's copy runs this over ssh, see "computers")
//   node t3-discord-presence.mjs --once     connect, set the card, print Discord's answer, exit
// App id: env T3_PRESENCE_APP_ID, else the public "T3 Code" Discord app (asset "icon" = T3 logo).
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

process.removeAllListeners('warning') // node:sqlite ExperimentalWarning
const { DatabaseSync } = await import('node:sqlite')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ID = process.env.T3_PRESENCE_APP_ID || '1582053616913748060'
const USERDATA = path.join(os.homedir(), '.t3', 'userdata')
const DB = path.join(USERDATA, 'statev2.sqlite')
export const SETTINGS_FILE = process.env.T3_PRESENCE_SETTINGS || path.join(os.homedir(), '.t3', 'discord-presence.json')
const PAGE_DIR = path.join(HERE, 'settings')
export const PORT = Number(process.env.T3_PRESENCE_PORT || 47331)
const LOCK = path.join(os.tmpdir(), 't3-discord-presence.pid')
const STATUS_FILE = process.env.T3_PRESENCE_STATUS || path.join(os.homedir(), '.t3', 'discord-presence.status.json')
const IDLE_EXIT_MS = 60_000
const STALE_RUN_MS = 12 * 3600_000 // a "running" row older than this is a run T3 never closed
const THROTTLE_MS = 15_000 // Discord drops updates past ~5 per 20 s
const BACKSTOP_MS = 5 * 60_000
const RETRY_MS = 60_000
const FEED_THROTTLE_MS = 10_000
const LINK_GRACE_MS = 60_000 // a short network drop keeps the last count this long
const LINK_SILENT_MS = 2 * BACKSTOP_MS + 60_000 // a feed speaks at least every BACKSTOP_MS
const TEXT_MAX = 128 // Discord refuses details/state longer than this

// Each AI T3 can drive: the name on the card and its real logo, served by Discord's image
// proxy from the maker's own site (measured 15 Dec 2026: a https URL in small_image comes
// back as mp:external/... and shows; no asset upload needed).
export const PROVIDERS = {
  claudeAgent: { label: 'Claude', logo: 'https://claude.ai/apple-touch-icon.png', file: 'claude.png' },
  claude: { label: 'Claude', logo: 'https://claude.ai/apple-touch-icon.png', file: 'claude.png' },
  codex: { label: 'Codex', logo: 'https://openai.com/apple-touch-icon.png', file: 'openai.png' },
  antigravity: { label: 'Antigravity', logo: 'https://antigravity.google/apple-touch-icon.png', file: 'antigravity.png' },
  cursor: { label: 'Cursor', logo: 'https://cursor.com/apple-touch-icon.png', file: 'cursor.png' }
}
const T3_ICON = 'icon' // asset uploaded to the T3 Code Discord app

/** T3 names a second login of an AI after it ("claudeWork"): same AI, so same count and logo. */
export function aiOf(id) {
  if (/^claude/i.test(id)) return 'claudeAgent'
  return Object.keys(PROVIDERS).find((k) => String(id).toLowerCase().startsWith(k)) ?? id
}

export function providerLabel(id) {
  return PROVIDERS[id]?.label ?? String(id || 'AI').replace(/Agent$/, '').replace(/^./, (c) => c.toUpperCase())
}

/** claude-opus-5-5 -> Opus 5.5, gemini-4-neon -> Gemini 4 Neon, gpt-6-luna -> GPT-6 Luna */
export function prettyModel(id) {
  if (!id) return ''
  return String(id)
    .replace(/^claude-/, '')
    .replace(/(\d+)-(\d+)(?=$|-)/g, '$1.$2')
    .split('-')
    .map((w) => (/^gpt$/i.test(w) ? 'GPT' : w.replace(/^./, (c) => c.toUpperCase())))
    .join(' ')
    .replace(/^GPT (\d)/, 'GPT-$1')
}

export const DEFAULT_SETTINGS = Object.freeze({
  on: true,
  /** ai = "4 Claude chats running" / "6 chats · 3 Claude, 3 Antigravity"; counts = numbers only; projects = numbers + folders; custom = own lines */
  look: 'ai',
  /** name the model ("2 Opus 5.5") instead of the AI ("2 Claude") */
  models: false,
  /** add the project folders being worked in (public: anyone who sees the profile reads them) */
  projects: true,
  /** at most this many folders on the line */
  projectsMax: 3,
  /** folders never named on the card, whatever the look */
  hideProjects: [],
  /** count chats T3 started for another chat (delegates, helpers) */
  helpers: true,
  /** Discord's elapsed clock, from the oldest running chat */
  elapsed: true,
  /** big picture: the T3 logo, or the logo of the AI doing the most */
  bigPicture: 't3',
  /** small corner picture: the AI's logo (only when one AI runs everything), the T3 logo, or nothing */
  smallPicture: 'ai',
  /** when nothing runs: 'card' (idle lines) or 'hide' (no presence) */
  whenIdle: 'card',
  /** epoch ms; until then the card is hidden (Pause for 1 h etc.) */
  pausedUntil: 0,
  /** the lines for look = custom */
  lines: { busy1: '{ai}', busy2: 'in {projects}', idle1: 'Idle in T3 Code', idle2: '{today} {chats} today' },
  /** up to two buttons; Discord shows them to everyone but you */
  buttons: [],
  /** other computers whose chats count too: { name, host: 'me@other', port, command, on } */
  computers: []
})

const FEED_COMMAND = 'node t3code-discord-presence/t3-discord-presence.mjs --feed'
const LOOKS = ['ai', 'counts', 'projects', 'custom']
const str = (v, max = TEXT_MAX) => (typeof v === 'string' ? v.slice(0, max) : undefined)

/** Anything read from disk or the settings page, made safe: unknown keys dropped, bad values defaulted. */
export function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const d = DEFAULT_SETTINGS
  const bool = (k) => (typeof r[k] === 'boolean' ? r[k] : d[k])
  const pick = (k, allowed) => (allowed.includes(r[k]) ? r[k] : d[k])
  const lines = {}
  for (const k of Object.keys(d.lines)) lines[k] = str(r.lines?.[k]) ?? d.lines[k]
  const buttons = (Array.isArray(r.buttons) ? r.buttons : [])
    .slice(0, 2)
    .map((b) => ({ label: str(b?.label, 32) ?? '', url: str(b?.url, 512) ?? '', on: b?.on !== false }))
  // host goes to ssh as an argument: only a plain user@host, never something ssh reads as an option
  const computers = (Array.isArray(r.computers) ? r.computers : [])
    .filter((c) => /^[\w][\w.@:-]*$/.test(c?.host ?? ''))
    .slice(0, 8)
    .map((c) => ({
      name: str(c.name, 40)?.trim() || c.host,
      host: c.host,
      port: Number.isInteger(c.port) && c.port > 0 && c.port < 65536 ? c.port : 0, // 0 = ssh decides (its own config, else 22)
      command: str(c.command, 512)?.replaceAll('\0', '').trim() || FEED_COMMAND, // a NUL makes spawn throw
      on: c.on !== false
    }))
    // the switches and counts go by name
    .map((c, i, all) => (all.findIndex((x) => x.name === c.name) < i ? { ...c, name: `${c.name} (${i + 1})` } : c))
  return {
    on: bool('on'),
    look: pick('look', LOOKS),
    models: bool('models'),
    projects: bool('projects'),
    projectsMax: Number.isInteger(r.projectsMax) && r.projectsMax >= 1 && r.projectsMax <= 6 ? r.projectsMax : d.projectsMax,
    hideProjects: (Array.isArray(r.hideProjects) ? r.hideProjects : typeof r.hideProjects === 'string' ? r.hideProjects.split(',') : [])
      .map((x) => String(x).trim().slice(0, 80))
      .filter(Boolean)
      .slice(0, 50),
    helpers: bool('helpers'),
    elapsed: bool('elapsed'),
    bigPicture: pick('bigPicture', ['t3', 'ai']),
    smallPicture: pick('smallPicture', ['ai', 't3', 'none']),
    whenIdle: pick('whenIdle', ['card', 'hide']),
    pausedUntil: Number.isFinite(r.pausedUntil) && r.pausedUntil > 0 ? r.pausedUntil : 0,
    lines,
    buttons,
    computers
  }
}

export function loadSettings(file = SETTINGS_FILE) {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return normalizeSettings({})
  }
}

export function saveSettings(s, file = SETTINGS_FILE) {
  const clean = normalizeSettings(s)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2))
  fs.renameSync(tmp, file)
  return clean
}

export function readCounts(dbPath = DB, now = Date.now()) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const since = new Date(now - STALE_RUN_MS).toISOString()
    const rows = db
      .prepare(
        `select r.requested_at at, r.provider provider, r.payload_json payload, r.thread_id thread, p.title proj
           from orchestration_v2_projection_runs r
           join orchestration_v2_projection_threads t using (thread_id)
           left join projection_projects p on p.project_id = t.project_id
          where r.status = 'running' and r.requested_at >= ?
            and t.archived_at is null and t.deleted_at is null`
      )
      .all(since)
    const dayAgo = new Date(now - 24 * 3600_000).toISOString()
    const today = db
      .prepare(`select count(distinct thread_id) n from orchestration_v2_projection_runs where requested_at >= ?`)
      .get(dayAgo).n
    // one chat = one count, even if T3 left two runs open on it (newest run wins)
    const newest = new Map()
    for (const r of rows) if (!newest.has(r.thread) || r.at > newest.get(r.thread).at) newest.set(r.thread, r)
    const running = [...newest.values()].map((r) => {
      let model = ''
      try { model = JSON.parse(r.payload || '{}')?.modelSelection?.model ?? '' } catch {}
      return {
        thread: String(r.thread), // only to count a chat once; never shown
        at: Date.parse(r.at),
        provider: r.provider || 'unknown',
        model,
        project: r.proj || '',
        // T3 names a chat another chat started "thread:delegated-task..."
        helper: String(r.thread).startsWith('thread:delegated-task')
      }
    })
    return { running, today }
  } finally {
    db.close()
  }
}

const NOTHING = Object.freeze({ running: [], today: 0 })

/** Counts of several computers as one; a chat two of them know is counted once. */
export function mergeCounts(list) {
  const seen = new Set()
  const running = []
  let today = 0
  for (const c of list) {
    today += c.today
    for (const r of c.running) {
      if (r.thread && seen.has(r.thread)) continue
      if (r.thread) seen.add(r.thread)
      running.push(r)
    }
  }
  return { running, today }
}

/** One line from another computer's --feed, made safe; null when it is not a feed line. */
export function parseFeed(line) {
  let m
  try { m = JSON.parse(line) } catch { return null }
  if (!m || !Array.isArray(m.running) || typeof m.t3Open !== 'boolean') return null
  return {
    t3Open: m.t3Open,
    today: Number.isInteger(m.today) && m.today > 0 ? m.today : 0,
    running: m.running.slice(0, 200).filter((r) => Number.isFinite(r?.at)).map((r) => ({
      thread: str(r.thread, 200) ?? '',
      at: r.at,
      provider: str(r.provider, 60) || 'unknown',
      model: str(r.model, 80) ?? '',
      project: str(r.project, 80) ?? '',
      helper: r.helper === true
    }))
  }
}

/** The running chats the settings count, tallied by AI and by model, busiest first. */
export function tally(counts, s) {
  const chats = (counts.running ?? []).filter((r) => s.helpers || !r.helper).map((r) => ({ ...r, provider: aiOf(r.provider) }))
  const byKey = (key) => {
    const m = new Map()
    for (const r of chats) {
      const k = key(r)
      const e = m.get(k) ?? { key: k, provider: r.provider, n: 0 }
      e.n++
      m.set(k, e)
    }
    return [...m.values()].sort((a, b) => b.n - a.n || a.key.localeCompare(b.key))
  }
  const hidden = new Set(s.hideProjects.map((x) => x.toLowerCase()))
  const projects = []
  for (const r of chats) if (r.project && !hidden.has(r.project.toLowerCase()) && !projects.includes(r.project)) projects.push(r.project)
  return {
    chats,
    providers: byKey((r) => r.provider).map((e) => ({ ...e, label: providerLabel(e.provider), logo: PROVIDERS[e.provider]?.file ?? null })),
    models: byKey((r) => r.model || r.provider).map((e) => ({ ...e, label: prettyModel(e.key === e.provider ? '' : e.key) || providerLabel(e.provider) })),
    projects,
    oldest: chats.length ? Math.min(...chats.map((r) => r.at)) : null
  }
}

const plural = (n, w) => `${w}${n === 1 ? '' : 's'}`

/** The words each {token} turns into. */
export function tokens(counts, s) {
  const t = tally(counts, s)
  const list = (xs) => xs.map((e) => `${e.n} ${e.label}`).join(' · ')
  const shown = t.projects.slice(0, s.projectsMax)
  const more = t.projects.length - shown.length
  const today = Number(counts.today) || 0
  const groups = s.models ? t.models : t.providers
  const total = t.chats.length
  // "4 Claude chats running" for one AI; "6 chats · 3 Claude, 3 Antigravity" for a mix, so the
  // line never reads as if every chat were one AI or sat in the first folder
  const aichats = !total ? '' : groups.length === 1
    ? `${total} ${groups[0].label} ${plural(total, 'chat')} running`
    : `${total} chats · ${groups.map((e) => `${e.n} ${e.label}`).join(', ')}`
  return {
    running: String(t.chats.length),
    chats: plural(t.chats.length, 'chat'),
    ai: list(s.models ? t.models : t.providers),
    providers: list(t.providers),
    models: list(t.models),
    top: t.providers[0]?.label ?? '',
    aichats,
    projects: shown.join(', ') + (more > 0 ? ` +${more}` : ''),
    where: shown.length ? `${t.projects.length === 1 ? 'Project' : 'Projects'}: ${shown.join(', ')}${more > 0 ? ` +${more}` : ''}` : '',
    project: shown[0] ?? '',
    today: String(today),
    todaychats: plural(today, 'chat'),
    _t: t
  }
}

export function fill(template, tok) {
  return String(template ?? '')
    .replace(/\{(\w+)\}/g, (m, k) => (k in tok && k !== '_t' ? tok[k] : m))
    .replace(/\s+/g, ' ')
    .trim()
}

/** The four lines a look is made of. */
export function lookLines(s) {
  if (s.look === 'custom') return s.lines
  const idle = { idle1: 'Idle in T3 Code', idle2: '{today} {todaychats} today' }
  if (s.look === 'counts') return { busy1: '{running} {chats} running', busy2: '{today} {todaychats} today', ...idle }
  if (s.look === 'projects') return { busy1: '{running} {chats} running', busy2: 'in {projects}', ...idle }
  return { busy1: '{aichats}', busy2: s.projects ? '{where}' : '', ...idle }
}

/** Discord activity for these counts and settings, or null for "show nothing". */
export function buildActivity(counts, settings = DEFAULT_SETTINGS, now = Date.now()) {
  const s = normalizeSettings(settings)
  if (!s.on || s.pausedUntil > now) return null
  const tok = tokens(counts, s)
  // custom lines use {chats} for both; on idle it means the day's chats
  if (!tok._t.chats.length) tok.chats = tok.todaychats
  const t = tok._t
  const busy = t.chats.length > 0
  if (!busy && s.whenIdle === 'hide') return null
  const L = lookLines(s)
  // A line naming a folder is dropped when no folder may be shown, never left as "in ".
  const noFolder = (tpl) => /\{(projects?|where)\}/.test(tpl) && !tok.projects
  const lines = (busy ? [L.busy1, L.busy2] : [L.idle1, L.idle2])
    .filter((tpl) => tpl && !noFolder(tpl))
    .map((tpl) => fill(tpl, tok).slice(0, TEXT_MAX))
    .filter((x) => x.length >= 2) // Discord refuses a 1-char field
  const a = {}
  if (lines[0]) a.details = lines[0]
  if (lines[1]) a.state = lines[1]
  // an AI logo only when one AI is doing all the work; a mix shows the T3 logo alone, since
  // one maker's logo over "3 Claude, 3 Antigravity" would say the wrong thing
  const solo = busy && t.providers.length === 1 ? t.providers[0] : null
  const aiLogo = solo ? PROVIDERS[solo.provider]?.logo : null
  const aiText = (tok.ai || '').slice(0, TEXT_MAX)
  const assets = {}
  if (s.bigPicture === 'ai' && aiLogo) {
    assets.large_image = aiLogo
    assets.large_text = aiText
    if (s.smallPicture !== 'none') Object.assign(assets, { small_image: T3_ICON, small_text: 'T3 Code' })
  } else {
    assets.large_image = T3_ICON
    assets.large_text = 'T3 Code'
    if (s.smallPicture === 'ai' && aiLogo) Object.assign(assets, { small_image: aiLogo, small_text: aiText })
  }
  a.assets = assets
  if (busy && s.elapsed && t.oldest) a.timestamps = { start: Math.min(t.oldest, now) }
  const buttons = s.buttons.filter((b) => b.on && b.label && /^https:\/\/\S+$/.test(b.url))
  if (buttons.length) a.buttons = buttons.map((b) => ({ label: b.label, url: b.url }))
  return a
}

/** Is the T3 Code app open? Unknown counts as open; the DB read still decides the numbers. */
export function t3Running(platform = process.platform, exec = execFileSync) {
  try {
    if (platform !== 'win32') {
      const pattern = platform === 'darwin' ? 'T3 Code[^/]*[.]app/Contents/' : 'T3 Code'
      exec('pgrep', ['-f', pattern], { stdio: 'ignore' })
      return true
    }
    const out = exec('tasklist', ['/FI', 'IMAGENAME eq T3 Code*', '/NH'], { encoding: 'utf8', windowsHide: true })
    return /T3 Code/i.test(out)
  } catch (e) {
    return !(platform !== 'win32' && e.status === 1) // pgrep exits 1 when nothing matches
  }
}

function frame(op, payload) {
  const body = Buffer.from(JSON.stringify(payload))
  const out = Buffer.alloc(8 + body.length)
  out.writeInt32LE(op, 0)
  out.writeInt32LE(body.length, 4)
  body.copy(out, 8)
  return out
}

/** Discord's local RPC socket: a named pipe on Windows, a unix socket elsewhere. */
export function ipcPath(i, platform = process.platform, env = process.env) {
  if (platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${i}`
  const dir = env.XDG_RUNTIME_DIR || env.TMPDIR || env.TMP || env.TEMP || '/tmp'
  return path.join(dir, `discord-ipc-${i}`)
}

class Presence {
  sock = null
  ready = false
  held = Buffer.alloc(0)
  nonce = 0
  onAnswer = null
  onReady = null
  connect(i = 0) {
    if (i >= 10) { setTimeout(() => this.connect(), RETRY_MS); return }
    const s = net.connect(ipcPath(i))
    let settled = false
    s.once('error', () => { s.destroy(); if (!settled) { settled = true; this.connect(i + 1) } })
    s.once('connect', () => { settled = true; this.adopt(s) })
  }
  adopt(s) {
    this.sock = s
    s.on('data', (chunk) => {
      this.held = Buffer.concat([this.held, chunk])
      while (this.held.length >= 8) {
        const len = this.held.readInt32LE(4)
        if (this.held.length < 8 + len) break
        let p
        try { p = JSON.parse(this.held.subarray(8, 8 + len).toString()) } catch { return this.drop() }
        this.held = this.held.subarray(8 + len)
        if (p.evt === 'READY') { this.ready = true; this.onReady?.() }
        else if (p.cmd === 'SET_ACTIVITY') this.onAnswer?.(p)
      }
    })
    s.on('error', () => this.drop())
    s.on('close', () => this.drop())
    s.write(frame(0, { v: 1, client_id: APP_ID }))
  }
  drop() {
    if (!this.sock) return
    this.sock.destroy()
    this.sock = null
    this.ready = false
    this.held = Buffer.alloc(0)
    setTimeout(() => this.connect(), RETRY_MS)
  }
  set(activity) {
    if (!this.ready) return false
    const args = { pid: process.pid }
    if (activity) args.activity = activity
    this.sock.write(frame(1, { cmd: 'SET_ACTIVITY', nonce: String(++this.nonce), args }))
    return true
  }
}

/** This computer: its counts, or none while T3 is closed (its last rows can still say "running"). */
function here() {
  return t3Running() ? { t3Open: true, ...readCounts() } : { t3Open: false, ...NOTHING }
}

/** The card for this computer plus the linked ones; null when T3 is closed on all of them. */
export function cardFor(local, remotes, settings, now = Date.now()) {
  const open = [local, ...remotes].filter((c) => c.t3Open)
  return open.length ? buildActivity(mergeCounts(open), settings, now) : null
}

const linkedNow = () => (readStatus()?.computers ?? []).filter((c) => c.connected)

function current(settings = loadSettings(), remotes = linkedNow()) {
  try { return cardFor(here(), remotes, settings) } catch (e) { console.error('read failed:', e.message); return undefined }
}

/** --feed: this computer's counts on stdout at every change, until the other side hangs up. */
function feed() {
  let last = ''
  let lastAt = 0
  let timer = null
  const emit = (always) => {
    timer = null
    lastAt = Date.now()
    let line
    try { line = JSON.stringify(here()) } catch { return } // T3 busy writing: the next change tries again
    if (line === last && !always) return
    last = line
    process.stdout.write(line + '\n')
  }
  for (const s of [process.stdin, process.stdout]) for (const e of ['end', 'close', 'error']) s.on(e, () => process.exit(0))
  process.stdin.resume()
  emit(true)
  fs.watch(USERDATA, (_e, f) => {
    if (f && f.startsWith('statev2.sqlite')) timer ??= setTimeout(emit, Math.max(2000, lastAt + FEED_THROTTLE_MS - Date.now()))
  })
  setInterval(() => emit(true), BACKSTOP_MS)
}

export function sshArgs(c) {
  return ['-T', ...(c.port ? ['-p', String(c.port)] : []), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', c.host, c.command]
}

/** One open ssh connection to another computer's --feed; it dials again by itself after a drop. */
export class Link {
  data = null
  child = null
  timers = {}
  fails = 0
  closed = false
  said = ''
  constructor(computer, onChange, { start = spawn, graceMs = LINK_GRACE_MS, retryMs = 15_000, silentMs = LINK_SILENT_MS, onLost = () => {} } = {}) {
    Object.assign(this, { computer, onChange, start, graceMs, retryMs, silentMs, onLost })
    this.dial()
  }
  after(name, ms, fn) { clearTimeout(this.timers[name]); this.timers[name] = setTimeout(fn, ms) }
  dial() {
    const child = this.start('ssh', sshArgs(this.computer), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child = child
    let held = ''
    let ended = false
    const end = () => { if (!ended) { ended = true; this.lost() } }
    child.on('error', (e) => { this.said = e.message; end() })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (t) => { this.said = t.trim().split('\n').pop().slice(0, 200) || this.said })
    child.on('close', end)
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      const lines = (held + chunk).split('\n')
      held = lines.pop().slice(-200_000)
      for (const l of lines) this.got(parseFeed(l))
    })
    this.after('silent', this.silentMs, () => child.kill())
  }
  got(data) {
    if (!data || this.closed) return
    this.fails = 0
    clearTimeout(this.timers.grace)
    this.timers.grace = null
    this.after('silent', this.silentMs, () => this.child.kill())
    this.data = data
    this.onChange()
  }
  lost() {
    if (this.closed) return
    clearTimeout(this.timers.silent)
    this.onLost(this.said)
    if (this.data && !this.timers.grace) this.after('grace', this.graceMs, () => { this.timers.grace = null; this.data = null; this.onChange() })
    this.after('retry', Math.min(BACKSTOP_MS, this.retryMs * 2 ** this.fails++), () => this.dial())
  }
  close() {
    this.closed = true
    for (const t of Object.values(this.timers)) clearTimeout(t)
    this.child.kill()
  }
}

async function once() {
  const p = new Presence()
  const act = current()
  const answer = new Promise((res, rej) => {
    p.onReady = () => p.set(act)
    p.onAnswer = res
    setTimeout(() => rej(new Error('no answer from Discord in 10 s (is Discord open?)')), 10_000)
  })
  p.connect()
  const a = await answer
  console.log(JSON.stringify({ sent: act, discord: a.evt === 'ERROR' ? a.data : 'accepted', stored: a.data }, null, 2))
  setTimeout(() => process.exit(a.evt === 'ERROR' ? 1 : 0), 300)
}

const PAGE_FILES = {
  '/': ['settings.html', 'text/html; charset=utf-8'],
  '/logo/t3.png': ['t3-icon.png', 'image/png'],
  '/logo/claude.png': ['claude.png', 'image/png'],
  '/logo/openai.png': ['openai.png', 'image/png'],
  '/logo/antigravity.png': ['antigravity.png', 'image/png'],
  '/logo/cursor.png': ['cursor.png', 'image/png']
}

/**
 * The settings page and its two calls. Bound to 127.0.0.1; a save must be a JSON POST from a
 * local page (a JSON content type forces a CORS preflight, which this server never answers,
 * so another website open in the browser cannot change the card).
 */
export function settingsServer({ getState, save, pageDir = PAGE_DIR, onHit = () => {} }) {
  return http.createServer((req, res) => {
    onHit()
    const url = new URL(req.url, 'http://127.0.0.1')
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }
    if (req.method === 'GET' && PAGE_FILES[url.pathname]) {
      const [f, type] = PAGE_FILES[url.pathname]
      try { return send(200, fs.readFileSync(path.join(pageDir, f)), type) } catch { return send(404, 'missing', 'text/plain') }
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return send(200, getState())
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const origin = req.headers.origin
      const okOrigin = !origin || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
      if (!okOrigin || !/^application\/json/.test(req.headers['content-type'] || '')) return send(403, { error: 'forbidden' })
      let body = ''
      req.on('data', (c) => { body += c; if (body.length > 64_000) req.destroy() })
      req.on('end', () => {
        try { send(200, save(JSON.parse(body))) } catch (e) { send(400, { error: e.message }) }
      })
      return
    }
    send(404, { error: 'not found' })
  })
}

/**
 * Is pid a live copy of this script? The number alone is not enough: after a hard kill the lock
 * file stays, and the system can give that number to another program.
 */
export function isSidecar(pid, { platform = process.platform, exec = execFileSync, kill = process.kill.bind(process) } = {}) {
  if (!pid) return false
  try { kill(pid, 0) } catch (e) { if (e.code !== 'EPERM') return false }
  try {
    const cmd = platform === 'win32'
      ? exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 20_000 })
      : exec('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    return cmd.includes('t3-discord-presence.mjs')
  } catch (e) {
    return e.status !== 1 // ps exits 1 for "no such process"; any other failure: assume it is ours
  }
}

/** Adds one line to the log and keeps the newest half once it passes max bytes. */
export function appendLog(file, line, max = 64_000) {
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
    if (fs.statSync(file).size > max) {
      const text = fs.readFileSync(file, 'utf8').slice(-max / 2)
      fs.writeFileSync(file, text.slice(text.indexOf('\n') + 1))
    }
  } catch {}
}

function run() {
  const LOG = path.join(os.tmpdir(), 't3-discord-presence.log')
  // single instance: a second copy would be a second client fighting over the same card
  let old = 0
  try { old = Number(fs.readFileSync(LOCK, 'utf8')) } catch {}
  if (old && old !== process.pid) {
    if (isSidecar(old)) { console.log(`already running as pid ${old}`); return }
    appendLog(LOG, `the last copy (pid ${old}) was killed without a clean stop`)
  }
  fs.writeFileSync(LOCK, String(process.pid))
  appendLog(LOG, `started pid ${process.pid}`)
  process.on('uncaughtException', (e) => { appendLog(LOG, `CRASHED ${e.stack}`); console.error(e); process.exit(1) })
  process.on('exit', () => { try { if (fs.readFileSync(LOCK, 'utf8') === String(process.pid)) fs.unlinkSync(LOCK) } catch {} })

  let settings = loadSettings()
  const p = new Presence()
  let lastJson = ''
  let lastSent = 0
  let timer = null
  let discord = { at: null, error: null }
  const links = new Map()
  const remotes = () => [...links.values()].map((l) => l.data).filter(Boolean)
  /** One link per computer switched on in the settings; none while the card is off. */
  const relink = () => {
    const want = new Map((settings.on ? settings.computers : []).filter((c) => c.on).map((c) => [JSON.stringify(c), c]))
    for (const [k, l] of links) if (!want.has(k)) { l.close(); links.delete(k) }
    for (const [k, c] of want) if (!links.has(k)) links.set(k, new Link(c, () => { writeStatus(); schedule() }, { onLost: (why) => appendLog(LOG, `${c.name}: link lost${why ? `, ${why}` : ''}`) }))
  }
  const push = () => {
    timer = null
    const act = current(settings, remotes())
    if (act === undefined) return
    const json = JSON.stringify(act)
    if (json === lastJson) return
    if (p.set(act)) { lastJson = json; lastSent = Date.now() }
  }
  const schedule = (soon = false) => {
    if (timer) { if (!soon) return; clearTimeout(timer) }
    timer = setTimeout(push, Math.max(soon ? 200 : 2000, lastSent + THROTTLE_MS - Date.now()))
  }
  p.onAnswer = (a) => {
    const err = a.evt === 'ERROR' ? a.data?.message ?? JSON.stringify(a.data) : null
    discord = { at: Date.now(), error: err }
    appendLog(LOG, err ? `ERROR ${err}` : `accepted ${lastJson}`)
  }
  p.onReady = () => { lastJson = ''; schedule() }
  p.connect()
  fs.watch(USERDATA, (_e, f) => { if (f && f.startsWith('statev2.sqlite')) schedule() })
  setInterval(schedule, BACKSTOP_MS)
  // a pause that runs out brings the card back without waiting for T3 to write
  setInterval(() => { if (settings.pausedUntil && settings.pausedUntil <= Date.now()) schedule() }, 60_000)

  // No server here: the settings window (--settings, on demand) writes the JSON file and this
  // process notices the write. A hand edit of the file works the same way.
  const settingsName = path.basename(SETTINGS_FILE)
  let reloadTimer = null
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true })
    fs.watch(path.dirname(SETTINGS_FILE), (_e, f) => {
      if (f !== settingsName) return
      clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => { settings = loadSettings(); relink(); writeStatus(); schedule(true) }, 150)
    })
  } catch (e) { console.error('settings watch:', e.message) }
  const writeStatus = () => writeJson(STATUS_FILE, { pid: process.pid, connected: p.ready, ...discord, sent: lastJson ? JSON.parse(lastJson) : null,
    computers: [...links.values()].map((l) => ({ name: l.computer.name, connected: !!l.data, ...(l.data ?? { t3Open: false, ...NOTHING }) })) })
  const prevAnswer = p.onAnswer
  p.onAnswer = (a) => { prevAnswer(a); writeStatus() }
  const prevReady = p.onReady
  p.onReady = () => { prevReady(); writeStatus() }
  relink()
  writeStatus()
  process.on('exit', () => { for (const l of links.values()) l.close(); try { fs.unlinkSync(STATUS_FILE) } catch {} })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0))
}

function writeJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(obj))
    fs.renameSync(tmp, file)
  } catch {}
}

/** What the running sidecar last told Discord, from its status file (null = not running). */
export function readStatus(file = STATUS_FILE) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'))
    process.kill(s.pid, 0)
    return s
  } catch { return null }
}

/**
 * The settings window, started only when someone opens it (Start menu "T3 Discord settings" on Windows).
 * Serves the page on 127.0.0.1, writes ~/.t3/discord-presence.json, and quits by itself once
 * the page has been closed for IDLE_EXIT_MS (the open page checks in every 5 s).
 */
export function settingsWindow({ port = PORT, idleMs = IDLE_EXIT_MS, open = true, file = SETTINGS_FILE, statusFile = STATUS_FILE } = {}) {
  let lastHit = Date.now()
  const all = (st) => {
    let local = null
    try { local = here() } catch {}
    return { local, counts: local && mergeCounts([local, ...(st?.computers ?? [])]) }
  }
  const server = settingsServer({
    onHit: () => { lastHit = Date.now() },
    getState: () => {
      const settings = loadSettings(file)
      const st = readStatus(statusFile)
      const { local, counts } = all(st)
      const tok = counts ? tokens(counts, settings) : null
      const count = (c) => tally(c, settings).chats.length
      return {
        settings,
        preview: counts ? buildActivity(counts, settings) : null,
        tokens: tok && Object.fromEntries(Object.entries(tok).filter(([k]) => k !== '_t')),
        running: tok?._t.providers ?? [],
        t3Open: !!local?.t3Open,
        computers: [
          { here: true, connected: true, t3Open: !!local?.t3Open, running: local ? count(local) : 0 },
          ...settings.computers.map((c) => {
            const l = st?.computers?.find((x) => x.name === c.name)
            return { name: c.name, on: c.on, connected: !!l?.connected, t3Open: !!l?.t3Open, running: l ? count(l) : 0 }
          })
        ],
        helper: !!st,
        discord: { at: st?.at ?? null, error: st?.error ?? null, connected: !!st?.connected },
        sent: st?.sent ?? null,
        now: Date.now()
      }
    },
    save: (next) => {
      // the page only switches a computer on or off; what runs over ssh comes from the file alone
      const computers = loadSettings(file).computers.map((c) => ({ ...c, on: next?.computers?.find?.((n) => n?.name === c.name)?.on ?? c.on }))
      const settings = saveSettings({ ...next, computers }, file)
      const { counts } = all(readStatus(statusFile))
      return { settings, preview: counts ? buildActivity(counts, settings) : null }
    }
  })
  const url = () => `http://127.0.0.1:${server.address()?.port ?? port}/`
  const openPage = (u) => {
    if (!open) return
    const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', u]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [u]]
    execFile(cmd, args, { windowsHide: true }, () => {})
  }
  const idle = setInterval(() => { if (Date.now() - lastHit > idleMs) { clearInterval(idle); server.close() } }, Math.min(5000, idleMs))
  server.on('close', () => clearInterval(idle))
  server.on('error', (e) => {
    clearInterval(idle)
    // a settings window is already open: just show it again
    if (e.code === 'EADDRINUSE') openPage(`http://127.0.0.1:${port}/`)
    else console.error('settings page:', e.message)
  })
  server.listen(port, '127.0.0.1', () => openPage(url()))
  return server
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const arg = process.argv[2]
  if (arg === '--print') {
    const s = loadSettings()
    const counts = mergeCounts([here(), ...linkedNow()])
    console.log(JSON.stringify({ t3Open: t3Running(), settings: s, running: tally(counts, s).providers, activity: current(s) }, null, 2))
  } else if (arg === '--settings') settingsWindow()
  else if (arg === '--feed') feed()
  else if (arg === '--once') once().catch((e) => { console.error(e.message); process.exit(1) })
  // a flag this version does not know must not start a second helper (a newer copy may call over ssh)
  else if (arg) { console.error(`unknown option ${arg}`); process.exit(2) }
  else run()
}
