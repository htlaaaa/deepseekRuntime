import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { decodeLog } from '../../engine/session-store.mjs'

const LOG_FILE = /^session\..*\.jsonl\.zstd$/
const ENGINE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function contentText(content, sep = '') {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join(sep)
}

export function parseEvents(buffer) {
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

export async function locateSessionLog(tenantRoot, engineSessionId) {
  if (!ENGINE_SESSION_ID.test(String(engineSessionId ?? ''))) return null
  const groups = await readdir(tenantRoot, { withFileTypes: true }).catch(() => [])
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const groupDir = path.join(tenantRoot, group.name)
    const dir = path.join(groupDir, engineSessionId)
    const files = await readdir(dir).catch(() => [])
    const logName = files.find((name) => LOG_FILE.test(name))
    if (logName) return path.join(dir, logName)
  }
  // Compatibility fallback: some layouts keep sessions directly under root.
  const direct = path.join(tenantRoot, engineSessionId)
  const files = await readdir(direct).catch(() => [])
  const logName = files.find((name) => LOG_FILE.test(name))
  return logName ? path.join(direct, logName) : null
}

export async function readSessionHistory(tenantRoot, engineSessionId) {
  const file = await locateSessionLog(tenantRoot, engineSessionId)
  if (!file) return { engine_session_id: engineSessionId, messages: [], turns: 0, model: '', exists: false }
  const buffer = await readFile(file)
  const events = parseEvents(buffer)
  const messages = []
  const callNames = new Map()
  let turns = 0
  let model = ''
  let createdAt = null

  for (const event of events) {
    const data = event.data ?? {}
    if (event.type === 'session' && event.createdAt) createdAt = event.createdAt
    if (event.type === 'request/header' && data.header?.config?.model) {
      model = String(data.header.config.model)
    }
    if (event.type === 'turn/start') {
      turns = Math.max(turns, Number(data.turn) || 0)
    } else if (event.type === 'user/message') {
      if (data.source?.kind !== 'user') continue
      const text = contentText(data.content)
      if (!text.trim()) continue
      messages.push({
        role: 'user',
        content: text,
        timestamp: event.time ?? null,
        turn: data.turn ?? null,
      })
    } else if (event.type === 'assistant/message') {
      const parts = Array.isArray(data.message?.content) ? data.message.content : []
      const texts = []
      const reasonings = []
      const toolCalls = []
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'text' && typeof part.text === 'string' && part.text) texts.push(part.text)
        else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text) reasonings.push(part.text)
        else if (part.type === 'tool-call' && (part.name || part.toolName)) {
          const callId = String(part.id ?? part.callId ?? '')
          const name = String(part.name ?? part.toolName)
          const args = typeof part.arguments === 'string' ? part.arguments : JSON.stringify(part.arguments ?? {})
          callNames.set(callId, name)
          toolCalls.push({ call_id: callId, name, arguments: args })
        }
      }
      const message = {
        role: 'assistant',
        content: texts.join(''),
        timestamp: event.time ?? null,
        turn: data.turn ?? null,
        step: data.step ?? null,
      }
      if (reasonings.length) message.reasoning = reasonings.join('\n')
      if (toolCalls.length) message.tool_calls = toolCalls
      if (data.usage) message.usage = mapUsage(data.usage)
      if (data.interrupted) message.interrupted = true
      messages.push(message)
    } else if (event.type === 'tool/call') {
      if (data.callId && data.name) callNames.set(String(data.callId), String(data.name))
    } else if (event.type === 'tool/result') {
      const callId = String(data.message?.toolCallId ?? data.toolCallId ?? data.callId ?? '')
      messages.push({
        role: 'tool',
        tool_call_id: callId,
        name: callNames.get(callId) ?? 'tool',
        content: contentText(data.message?.content, '\n'),
        is_error: Boolean(data.message?.isError ?? data.error),
        ...(data.error ? { error: data.error } : {}),
        timestamp: event.time ?? null,
      })
    }
  }

  return {
    engine_session_id: engineSessionId,
    exists: true,
    created_at: createdAt,
    turns,
    model,
    messages,
  }
}

export function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const out = {}
  if (usage.inputTokens !== undefined) out.input_tokens = Number(usage.inputTokens) || 0
  if (usage.outputTokens !== undefined) out.output_tokens = Number(usage.outputTokens) || 0
  if (usage.totalTokens !== undefined) out.total_tokens = Number(usage.totalTokens) || 0
  if (usage.cacheReadTokens !== undefined) out.cache_read_tokens = Number(usage.cacheReadTokens) || 0
  if (usage.cacheWriteTokens !== undefined) out.cache_write_tokens = Number(usage.cacheWriteTokens) || 0
  if (usage.reasoningTokens !== undefined) out.reasoning_tokens = Number(usage.reasoningTokens) || 0
  if (out.total_tokens === undefined && (out.input_tokens !== undefined || out.output_tokens !== undefined)) {
    out.total_tokens = (out.input_tokens || 0) + (out.output_tokens || 0)
  }
  return out
}

export async function deleteSessionLog(tenantRoot, engineSessionId) {
  if (!ENGINE_SESSION_ID.test(String(engineSessionId ?? ''))) return false
  const { rm } = await import('node:fs/promises')
  const groups = await readdir(tenantRoot, { withFileTypes: true }).catch(() => [])
  let removed = false
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const dir = path.join(tenantRoot, group.name, engineSessionId)
    const files = await readdir(dir).catch(() => null)
    if (!files) continue
    await rm(dir, { recursive: true, force: true })
    removed = true
  }
  const direct = path.join(tenantRoot, engineSessionId)
  const directFiles = await readdir(direct).catch(() => null)
  if (directFiles) {
    await rm(direct, { recursive: true, force: true })
    removed = true
  }
  return removed
}
