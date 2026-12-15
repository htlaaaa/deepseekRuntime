#!/usr/bin/env node
// Read a DeepSeek Harness session log back into a human-readable trace.
//
// The runtime stores each session as a concatenated-zstd JSONL file under
// runtime/data/sessions/<userKey>/<group>/<sessionId>/session.v4.jsonl.zstd.
// This tool decodes every frame and prints one line per event, which is the
// same event stream the HTTP/SSE layer forwards (turn/start, request/header,
// assistant/attempt, tool/call, tool/result, turn/end, ...).
//
// Usage (Node >= 23.8 — zstd lives in node:zlib; this repo's Node 24 has it):
//   node runtime/tools/session-dump.mjs                       # newest session
//   node runtime/tools/session-dump.mjs <sessionId>           # by session id
//   node runtime/tools/session-dump.mjs --user <id>           # all sessions of a user
//   node runtime/tools/session-dump.mjs <path.jsonl.zstd> --turn 13
//   node runtime/tools/session-dump.mjs <sessionId> --json    # raw lines
//
// Filters: --turn N, --type a,b, --tail N, --list
// Options: --data <dir> (default: <runtime>/data)

import { readFile, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DATA = path.resolve(HERE, '..', 'data')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

if (typeof zlib.zstdDecompressSync !== 'function') {
  console.error('This Node build has no zstd support (needs Node >= 23.8).')
  console.error('Run with the repo Node 24, e.g. D:\\nvm\\v24.21.0\\node.exe')
  process.exit(2)
}

// ---- args -------------------------------------------------------------------

const argv = process.argv.slice(2)
const flags = { turn: null, types: null, tail: null, json: false, list: false, data: DEFAULT_DATA, user: null }
const positional = []
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--turn') flags.turn = Number(argv[++i])
  else if (arg === '--type') flags.types = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
  else if (arg === '--tail') flags.tail = Number(argv[++i])
  else if (arg === '--data') flags.data = path.resolve(argv[++i])
  else if (arg === '--user') flags.user = argv[++i]
  else if (arg === '--json') flags.json = true
  else if (arg === '--list') flags.list = true
  else if (arg === '-h' || arg === '--help') { console.log(await readFile(fileURLToPath(import.meta.url), 'utf8').then((s) => s.split('\n').slice(1, 26).join('\n').replace(/^\/\/ ?/gm, ''))); process.exit(0) }
  else positional.push(arg)
}

const userKey = (id) => (/^[0-9a-f]{16}$/.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 16))

// ---- locate session logs ----------------------------------------------------

async function listLogs(root) {
  const found = []
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.jsonl.zstd')) {
        const s = await stat(full)
        found.push({ file: full, mtime: s.mtimeMs, size: s.size })
      }
    }
  }
  await walk(root)
  return found.sort((a, b) => a.mtime - b.mtime)
}

async function resolveLogs() {
  const root = path.join(flags.data, 'sessions')
  const all = await listLogs(root)
  if (flags.user) {
    const key = userKey(flags.user)
    const hits = all.filter((x) => x.file.includes(path.sep + key + path.sep))
    if (!hits.length) throw new Error(`no sessions for user ${flags.user} (key ${key})`)
    return hits
  }
  const target = positional[0]
  if (!target || target === 'latest') {
    if (!all.length) throw new Error(`no session logs under ${root}`)
    return [all.at(-1)]
  }
  if (/\.jsonl\.zstd$/.test(target)) return [{ file: path.resolve(target), mtime: 0, size: 0 }]
  const hits = all.filter((x) => path.basename(path.dirname(x.file)) === target)
  if (!hits.length) throw new Error(`no session log for id ${target} under ${root}`)
  return hits
}

// ---- decode -----------------------------------------------------------------

function decodeFrames(buffer) {
  const offsets = []
  for (let i = buffer.indexOf(MAGIC); i >= 0; i = buffer.indexOf(MAGIC, i + 4)) offsets.push(i)
  let text = ''
  let damaged = 0
  for (let k = 0; k < offsets.length; k += 1) {
    const segment = buffer.subarray(offsets[k], k + 1 < offsets.length ? offsets[k + 1] : buffer.length)
    try {
      text += zlib.zstdDecompressSync(segment).toString('utf8')
    } catch {
      // A live session can end in a torn, not-yet-flushed frame.
      try {
        text += zlib.zstdDecompressSync(segment, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8')
        damaged += 1
      } catch {
        damaged += 1
      }
    }
  }
  return { text, frames: offsets.length, damaged }
}

const clip = (value, max = 110) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

function summarize(event) {
  const data = event.data ?? {}
  switch (event.type) {
    case 'turn/start': return `turn ${data.turn}`
    case 'step/start': return `turn ${data.turn} step ${data.step}`
    case 'user/message': return clip((data.content ?? []).map((p) => p.text).filter(Boolean).join(' '))
    case 'system/message': return `system prompt ${clip((data.message?.content ?? []).map((p) => p.text).join(' '), 70)}`
    case 'request/header': {
      const cfg = data.header?.config ?? {}
      return `model=${cfg.model} maxTokens=${cfg.maxTokens ?? '-'} tools=${data.header?.tools?.length ?? 0}`
    }
    case 'request/context': return `model=${data.model} contextWindow=${data.contextWindow ?? '-'} provider=${data.provider ?? '-'}`
    case 'assistant/attempt': {
      const chunks = data.stream ?? []
      const finish = chunks.map((c) => c.chunk).find((c) => c.type === 'finish')?.reason
      const kinds = {}
      for (const c of chunks) { const t = c.chunk?.type ?? '?'; kinds[t] = (kinds[t] ?? 0) + 1 }
      let line = `step ${data.step}: ${chunks.length} chunks ${JSON.stringify(kinds)}`
      if (finish) line += ` finish=${finish.kind}`
      if (finish?.failure) line += ` failure=${finish.failure.code} ${clip(finish.failure.message, 70)}`
      return line
    }
    case 'assistant/message': {
      const blocks = data.message?.content ?? []
      return blocks.map((b) => {
        if (b.type === 'text') return `text(${b.text.length}) ${clip(b.text)}`
        if (b.type === 'reasoning') return `reasoning(${b.text?.length ?? 0})`
        if (b.type === 'tool-call') return `tool-call ${b.name} ${clip(b.arguments)}`
        return b.type
      }).join(' | ')
    }
    case 'tool/call': return `${data.name} step ${data.step}: ${clip(data.arguments, 130)}`
    case 'tool/result': {
      const text = (data.message?.content ?? []).map((p) => p.text).filter(Boolean).join(' ')
      return `${data.message?.isError ? 'ERROR ' : ''}${clip(text, 130)}`
    }
    case 'job/registered': return `${data.kind} ${data.jobId} ${clip(data.label)}`
    case 'job/settled': return `${data.kind} ${data.jobId} status=${data.status ?? data.outcome ?? '?'}`
    case 'llm/retry': return `retry ${data.retry}/${data.maxRetries} ${data.failure?.code ?? ''} ${clip(data.failure?.message, 80)}`
    case 'llm/retry-started': return `retry ${data.retry} started`
    case 'turn/end': {
      const reason = data.reason ?? {}
      if (reason.kind === 'error') return `turn ${data.turn} ERROR ${reason.error?.code ?? ''} ${clip(reason.error?.message, 100)}`
      return `turn ${data.turn} ${reason.kind}`
    }
    case 'session/title': return clip(data.title ?? data, 80)
    default: return clip(JSON.stringify(data), 100)
  }
}

const stamp = (time) => {
  if (!time) return '            '
  const d = new Date(time)
  const p = (n, len = 2) => String(n).padStart(len, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

// ---- main -------------------------------------------------------------------

const logs = await resolveLogs().catch((error) => { console.error(error.message); process.exit(1) })

if (flags.list) {
  for (const log of logs.slice(-40)) {
    const { text } = decodeFrames(await readFile(log.file))
    const events = text.split('\n').filter(Boolean)
    let turn = 0
    for (const line of events) {
      try { const o = JSON.parse(line); if (o.type === 'turn/start') turn = o.data.turn } catch {}
    }
    console.log(`${stamp(log.mtime)}  turns=${String(turn).padEnd(3)} ${path.basename(log.file)}  ${path.basename(path.dirname(log.file))}`)
  }
  process.exit(0)
}

for (const log of logs) {
  const { text, frames, damaged } = decodeFrames(await readFile(log.file))
  let events = []
  for (const line of text.split('\n').filter(Boolean)) {
    try { events.push(JSON.parse(line)) } catch {}
  }
  const header = events.find((e) => e.type === 'session')
  let turn = 0
  const rows = []
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data.turn
    if (flags.turn !== null && turn !== flags.turn) continue
    if (flags.types && !flags.types.includes(event.type)) continue
    rows.push({ turn, event })
  }
  const shown = flags.tail ? rows.slice(-flags.tail) : rows
  console.log(`== ${path.basename(path.dirname(log.file))}`)
  console.log(`   ${log.file}`)
  console.log(`   frames=${frames}${damaged ? ` torn=${damaged}` : ''} events=${events.length}${header?.id ? ` created=${stamp(header.createdAt)}` : ''} cwd=${header?.cwd ?? '?'}`)
  for (const { event } of shown) {
    if (flags.json) { console.log(JSON.stringify(event)); continue }
    if (event.type === 'session') continue
    const label = event.type.padEnd(18)
    console.log(`${stamp(event.time)}  ${label} ${summarize(event)}`)
  }
  console.log('')
}
