/**
 * Read-only view over persisted Harness session logs, used by the built-in
 * web UI to list a user's conversations and reload one's history.
 *
 * Each session is stored as a concatenated-zstd JSONL file under
 * data/sessions/<userKey>/<group>/<sessionId>/session.v4.jsonl.zstd and holds
 * the same events the SSE layer forwards (turn/start, assistant/message,
 * tool/call, tool/result, turn/end, ...).
 */

import path from 'node:path'
import { readFile, readdir, stat } from 'node:fs/promises'
import zlib from 'node:zlib'
import { userKey } from './adapter.mjs'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SESSION_ID = /^u([0-9a-f]{16})-[0-9a-f-]{36}$/
const LOG_FILE = /^session\..*\.jsonl\.zstd$/
const ZSTD_OK = typeof zlib.zstdDecompressSync === 'function'
const CACHE_LIMIT = 48

export class SessionStoreError extends Error {
  constructor(code, message, status) {
    super(message)
    this.name = 'SessionStoreError'
    this.code = code
    this.status = status
  }
}

/** file -> { mtimeMs, size, summary, history } */
const cache = new Map()

export function decodeLog(buffer) {
  if (!ZSTD_OK) throw new SessionStoreError('NO_ZSTD', 'this Node build has no zstd support (needs Node >= 23.8)', 501)
  const offsets = []
  for (let i = buffer.indexOf(MAGIC); i >= 0; i = buffer.indexOf(MAGIC, i + 4)) offsets.push(i)
  let text = ''
  for (let k = 0; k < offsets.length; k += 1) {
    const segment = buffer.subarray(offsets[k], k + 1 < offsets.length ? offsets[k + 1] : buffer.length)
    try {
      text += zlib.zstdDecompressSync(segment).toString('utf8')
    } catch {
      // A live session can end in a torn, not-yet-flushed frame.
      try {
        text += zlib.zstdDecompressSync(segment, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8')
      } catch {}
    }
  }
  return text
}

function parseEvents(buffer) {
  const events = []
  for (const line of decodeLog(buffer).split('\n')) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (event && typeof event === 'object' && typeof event.type === 'string') events.push(event)
    } catch {}
  }
  return events
}

function contentText(content, sep = '') {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join(sep)
}

function stringifyArgs(args) {
  if (typeof args === 'string') return args
  if (args === undefined || args === null) return ''
  try {
    return JSON.stringify(args, null, 2)
  } catch {
    return String(args)
  }
}

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function summarize(events, mtimeMs) {
  let createdAt = null
  let title = ''
  let firstUser = ''
  let turns = 0
  let model = ''
  for (const event of events) {
    const data = event.data ?? {}
    if (event.type === 'session' && event.createdAt) createdAt = event.createdAt
    else if (event.type === 'turn/start') turns = Math.max(turns, Number(data.turn) || 0)
    else if (event.type === 'session/title' && typeof data.title === 'string' && data.title.trim()) {
      title = data.title.trim()
    } else if (event.type === 'request/header' && data.header?.config?.model) {
      model = String(data.header.config.model)
    } else if (event.type === 'user/message' && data.source?.kind === 'user' && !firstUser) {
      firstUser = contentText(data.content)
    }
  }
  return {
    title: clip(title || firstUser, 60) || '新对话',
    createdAt: createdAt ?? mtimeMs,
    updatedAt: mtimeMs,
    turns,
    model,
  }
}

function buildHistory(events) {
  const items = []
  let current = null
  let pending = null

  const makeAssistant = (data, time) => ({
    role: 'assistant',
    turn: data?.turn ?? null,
    time: time ?? null,
    status: 'running',
    parts: [],
  })
  // `turn/start` can be logged before the user/message of that turn; hold the
  // assistant item back so the user bubble still renders first.
  const placePending = () => {
    const item = pending
    pending = null
    items.push(item)
    current = item
    return item
  }
  const haveAssistant = (data, time) => {
    if (pending) return placePending()
    if (current) return current
    current = makeAssistant(data, time)
    items.push(current)
    return current
  }

  const pushTool = (item, part) => {
    const callId = String(part.callId ?? '')
    if (callId && item.parts.some((p) => p.type === 'tool' && p.callId === callId)) return null
    if (!callId && item.parts.some((p) => p.type === 'tool' && p.name === part.name && p.arguments === part.arguments)) return null
    const tool = {
      type: 'tool',
      callId,
      name: String(part.name ?? 'tool'),
      arguments: stringifyArgs(part.arguments),
      result: null,
      isError: false,
    }
    item.parts.push(tool)
    return tool
  }

  for (const event of events) {
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start': {
        if (current && current.status === 'running') current.status = 'incomplete'
        current = null
        pending = makeAssistant(data, event.time)
        break
      }
      case 'user/message': {
        if (data.source?.kind !== 'user') break
        const text = contentText(data.content)
        if (!text.trim()) break
        if (current && current.status === 'running') current.status = 'incomplete'
        current = null
        items.push({ role: 'user', text, time: event.time ?? null })
        if (pending) placePending()
        break
      }
      case 'assistant/message': {
        const item = haveAssistant(data, event.time)
        if (item.status !== 'running') item.status = 'running'
        const parts = Array.isArray(data.message?.content) ? data.message.content : []
        for (const part of parts) {
          if (!part || typeof part !== 'object') continue
          if (part.type === 'reasoning' && typeof part.text === 'string' && part.text) {
            item.parts.push({ type: 'reasoning', text: part.text })
          } else if (part.type === 'text' && typeof part.text === 'string' && part.text) {
            item.parts.push({ type: 'text', text: part.text })
          } else if (part.type === 'tool-call' && (part.name || part.toolName)) {
            pushTool(item, {
              callId: part.id ?? part.callId,
              name: part.name ?? part.toolName,
              arguments: part.arguments,
            })
          }
        }
        break
      }
      case 'tool/call': {
        if (!pending && !current) break
        const item = haveAssistant(data, event.time)
        pushTool(item, { callId: data.callId, name: data.name, arguments: data.arguments })
        break
      }
      case 'tool/result': {
        if (!pending && !current) break
        const item = haveAssistant(data, event.time)
        const callId = String(data.message?.toolCallId ?? data.toolCallId ?? '')
        let target = null
        for (let i = item.parts.length - 1; i >= 0; i -= 1) {
          const part = item.parts[i]
          if (part.type === 'tool' && (!callId || part.callId === callId)) {
            target = part
            break
          }
        }
        if (!target) {
          target = pushTool(item, { callId, name: 'tool', arguments: '' })
        }
        if (target) {
          target.result = contentText(data.message?.content, '\n')
          target.isError = Boolean(data.message?.isError)
        }
        break
      }
      case 'turn/end': {
        const reason = data.reason ?? {}
        let item = null
        if (pending) {
          if (pending.parts.length > 0 || reason.kind === 'error' || reason.kind === 'aborted') item = placePending()
          else pending = null
        } else {
          item = current
        }
        if (item) {
          if (reason.kind === 'error') {
            item.status = 'error'
            item.error = String(reason.error?.message ?? reason.error?.code ?? 'model request failed')
          } else if (reason.kind === 'aborted') {
            item.status = 'aborted'
          } else {
            item.status = 'completed'
          }
        }
        current = null
        pending = null
        break
      }
      default:
        break
    }
  }

  if (pending) {
    if (pending.parts.length > 0) items.push(pending)
    pending = null
  }
  for (const item of items) {
    if (item.role === 'assistant' && item.status === 'running') item.status = 'incomplete'
  }
  return items.filter(
    (item) => item.role === 'user' || item.parts.length > 0 || item.status === 'error' || item.status === 'aborted' || Boolean(item.error),
  )
}

async function readParsed(file) {
  const info = await stat(file)
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit
  if (!ZSTD_OK) {
    return {
      mtimeMs: info.mtimeMs,
      size: info.size,
      summary: { title: '新对话', createdAt: info.mtimeMs, updatedAt: info.mtimeMs, turns: 0, model: '' },
      history: [],
    }
  }
  const events = parseEvents(await readFile(file))
  const entry = {
    mtimeMs: info.mtimeMs,
    size: info.size,
    summary: summarize(events, info.mtimeMs),
    history: buildHistory(events),
  }
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
  cache.set(file, entry)
  return entry
}

async function locateLog(dataDir, userId, sessionId) {
  const root = path.join(dataDir, 'sessions', userKey(userId))
  const groups = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const dir = path.join(root, group.name, sessionId)
    const files = await readdir(dir).catch(() => [])
    const logName = files.find((name) => LOG_FILE.test(name))
    if (logName) return path.join(dir, logName)
  }
  return null
}

function checkOwnership(userId, sessionId) {
  const match = SESSION_ID.exec(String(sessionId ?? ''))
  if (!match) throw new SessionStoreError('BAD_SESSION_ID', 'malformed sessionId', 400)
  if (match[1] !== userKey(userId)) {
    throw new SessionStoreError('SESSION_FORBIDDEN', 'sessionId does not belong to this user', 403)
  }
}

/**
 * List every persisted session of one user, newest first.
 * @param {string} dataDir
 * @param {string} userId
 * @returns {Promise<Array<{sessionId: string, title: string, createdAt: number, updatedAt: number, turns: number, model: string}>>}
 */
export async function listUserSessions(dataDir, userId) {
  const key = userKey(userId)
  const root = path.join(dataDir, 'sessions', key)
  const groups = await readdir(root, { withFileTypes: true }).catch(() => [])
  const found = new Map()
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const groupDir = path.join(root, group.name)
    const entries = await readdir(groupDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = SESSION_ID.exec(entry.name)
      if (!match || match[1] !== key) continue
      const dir = path.join(groupDir, entry.name)
      const files = await readdir(dir).catch(() => [])
      const logName = files.find((name) => LOG_FILE.test(name))
      if (!logName) continue
      try {
        const parsed = await readParsed(path.join(dir, logName))
        const existing = found.get(entry.name)
        if (!existing || parsed.summary.updatedAt > existing.updatedAt) {
          found.set(entry.name, { sessionId: entry.name, ...parsed.summary })
        }
      } catch {}
    }
  }
  return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Rebuild the display history of one user's session, or null when it has no
 * persisted log yet.
 * @param {string} dataDir
 * @param {string} userId
 * @param {string} sessionId
 * @returns {Promise<object|null>}
 */
export async function readSessionHistory(dataDir, userId, sessionId) {
  checkOwnership(userId, sessionId)
  const file = await locateLog(dataDir, userId, sessionId)
  if (!file) return null
  const parsed = await readParsed(file)
  return {
    sessionId,
    ...parsed.summary,
    items: parsed.history,
  }
}
