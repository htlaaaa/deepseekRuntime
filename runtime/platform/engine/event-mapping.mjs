import { PlatformError } from '../lib/errors.mjs'
import { mapUsage, contentText } from './history.mjs'

/**
 * Convert a persisted / live Harness SessionEvent into zero or more unified
 * RuntimeEvent drafts ({ type, data }) with snake_case payloads.
 * The Harness SDK does not stream token deltas; message.delta carries the
 * completed assistant segment (mode: 'complete_message').
 */
export function mapHarnessEvent(event, state = {}) {
  const drafts = []
  const type = event?.type
  const data = event?.data ?? {}
  if (type === 'assistant/message') {
    const message = data.message ?? {}
    const parts = Array.isArray(message.content) ? message.content : []
    const texts = []
    const reasonings = []
    const toolCalls = []
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
      else if (part.type === 'reasoning' && typeof part.text === 'string') reasonings.push(part.text)
      else if (part.type === 'tool-call' && (part.name || part.toolName)) {
        const args = typeof part.arguments === 'string' ? part.arguments : JSON.stringify(part.arguments ?? {})
        toolCalls.push({
          call_id: String(part.id ?? part.callId ?? ''),
          name: String(part.name ?? part.toolName),
          arguments: args,
        })
      }
    }
    const text = texts.join('')
    const reasoning = reasonings.join('\n')
    drafts.push({ type: 'message.started', data: { turn: data.turn ?? null, step: data.step ?? null } })
    if (text || reasoning) {
      drafts.push({
        type: 'message.delta',
        data: {
          turn: data.turn ?? null,
          step: data.step ?? null,
          delta: text,
          reasoning_delta: reasoning,
          mode: 'complete_message',
        },
      })
    }
    const usage = mapUsage(data.usage)
    drafts.push({
      type: 'message.completed',
      data: {
        turn: data.turn ?? null,
        step: data.step ?? null,
        content: text,
        text,
        ...(reasoning ? { reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        ...(usage ? { usage } : {}),
        ...(data.interrupted ? { interrupted: true } : {}),
      },
    })
  } else if (type === 'tool/call') {
    const callId = String(data.callId ?? '')
    const name = String(data.name ?? 'tool')
    const rawArgs = data.arguments
    let parsedArgs = rawArgs
    if (typeof rawArgs === 'string') {
      try {
        parsedArgs = JSON.parse(rawArgs)
      } catch {
        parsedArgs = rawArgs
      }
    }
    drafts.push({
      type: 'tool.started',
      data: { call_id: callId, name, arguments: parsedArgs ?? null, turn: data.turn ?? null, step: data.step ?? null },
    })
    if (name === 'skill') {
      state.skillCalls ??= new Set()
      if (callId) state.skillCalls.add(callId)
      const skillName = typeof parsedArgs === 'string'
        ? ''
        : String(parsedArgs?.name ?? parsedArgs?.skill ?? parsedArgs?.skill_name ?? '')
      drafts.push({
        type: 'skill.started',
        data: { call_id: callId, skill_name: skillName, arguments: parsedArgs ?? null },
      })
    }
  } else if (type === 'tool/result') {
    const callId = String(data.message?.toolCallId ?? data.toolCallId ?? data.callId ?? '')
    const content = contentText(data.message?.content, '\n')
    const isError = Boolean(data.message?.isError ?? data.error)
    drafts.push({
      type: 'tool.completed',
      data: {
        call_id: callId,
        content,
        is_error: isError,
        ...(data.error ? { error: data.error } : {}),
        turn: data.turn ?? null,
        step: data.step ?? null,
      },
    })
    if (state.skillCalls?.has(callId)) {
      drafts.push({
        type: 'skill.completed',
        data: { call_id: callId, content, is_error: isError, ...(data.error ? { error: data.error } : {}) },
      })
    }
  } else if (typeof type === 'string' && type.startsWith('approval')) {
    drafts.push({ type: 'approval.required', data: { ...data } })
  }
  return drafts
}

export function turnFailure(events) {
  if (!Array.isArray(events)) return null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'turn/end') continue
    const reason = event.data?.reason
    if (reason?.kind === 'error') {
      const detail = reason.error ?? {}
      const upstreamStatus = Number(detail.status) || null
      return {
        code: detail.code ?? 'UPSTREAM_ERROR',
        message: upstreamStatus
          ? `模型请求失败（HTTP ${upstreamStatus}）：${detail.message ?? 'no upstream message'}`
          : String(detail.message ?? 'model request failed'),
        details: { stage: 'llm_request', upstream_status: upstreamStatus, upstream_code: detail.code ?? null },
      }
    }
    if (reason?.kind === 'aborted') {
      return {
        code: 'ABORTED',
        message: `turn aborted (${reason.reason?.kind ?? 'unknown'})`,
      }
    }
    return null
  }
  return null
}

export function assertInput(input) {
  if (typeof input === 'string' && input.trim()) return input
  if (Array.isArray(input) && input.length) return input
  throw new PlatformError('VALIDATION_ERROR', 'input must be a non-empty string or content block array', 400, { field: 'input' })
}
