import { createHash } from 'node:crypto'
import { deleteSessionLog } from '../engine/history.mjs'
import { PlatformError } from '../lib/errors.mjs'
import { nowIso } from '../lib/ids.mjs'

/**
 * OpenAI-compatible facade over the session/run data plane.
 *
 * `POST /v1/chat/completions` is the only endpoint external users need: any
 * OpenAI SDK can point `base_url` at this platform and keep its existing code.
 * A request is mapped onto (session -> run): the first call of a conversation
 * opens a session, later calls from the same conversation reuse it, so warm
 * workers are reused instead of spawned per request.
 *
 * OpenAI clients resend the whole transcript on every call, so a fresh session
 * receives that transcript as prompt context, while a reused session only gets
 * the newest user message (the engine already holds the earlier turns).
 */

const MAX_THREADS = 128
const MAX_TURNS_PER_THREAD = 40
const THREAD_IDLE_MS = 30 * 60 * 1000
const ROLE_LABELS = { system: '系统', user: '用户', assistant: '助手', tool: '工具' }

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part?.type === 'text' && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  if (content === null || content === undefined) return ''
  return String(content)
}

export function normalizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) {
    throw new PlatformError('VALIDATION_ERROR', 'messages 必须是非空数组，例如 [{"role":"user","content":"你好"}]', 400, { field: 'messages' })
  }
  const normalized = messages.map((item) => ({
    role: String(item?.role ?? 'user'),
    content: textOf(item?.content),
  }))
  if (!normalized.some((item) => item.role === 'user' && item.content.trim())) {
    throw new PlatformError('VALIDATION_ERROR', 'messages 里至少需要一条非空的 user 消息', 400, { field: 'messages' })
  }
  return normalized
}

/** A new session gets the client transcript as context (stateless semantics). */
export function renderTranscript(messages) {
  const last = messages[messages.length - 1]
  if (messages.length === 1 && last.role === 'user') return last.content
  const history = messages
    .slice(0, -1)
    .filter((item) => item.content.trim())
    .map((item) => `${ROLE_LABELS[item.role] ?? item.role}: ${item.content}`)
    .join('\n')
  const head = `以下是通过 OpenAI 兼容接口提交的对话上下文，请以助手身份回复最后一条用户消息。`
  return history
    ? `${head}\n\n--- 上下文 ---\n${history}\n--- 上下文结束 ---\n\n最后一条用户消息：\n${last.content}`
    : last.content
}

export class OpenAICompat {
  constructor({ store, models, service, log }) {
    this.store = store
    this.models = models
    this.service = service
    this.log = log ?? (() => {})
    this.threads = new Map()
  }

  resolveModel(ctx, requested) {
    const value = String(requested ?? '').trim()
    if (!value) {
      throw new PlatformError(
        'VALIDATION_ERROR',
        '缺少 model 参数：填控制台「模型」页里显示的模型 id 或模型名',
        400,
        { field: 'model' },
      )
    }
    // Optional escape hatch for clients whose model field carries app options.
    const exact = value.split(':')[0]
    const list = this.models.list(ctx)
    const model = list.find((item) => item.id === value)
      ?? list.find((item) => item.name === value)
      ?? list.find((item) => item.model === value)
      ?? list.find((item) => item.id === exact)
      ?? list.find((item) => item.name === exact)
      ?? list.find((item) => item.model === exact)
    if (!model) {
      throw new PlatformError(
        'MODEL_NOT_FOUND',
        `模型「${value}」没有接入当前账号：先在控制台「模型」页添加，再用返回的 id 调用`,
        404,
        {
          field: 'model',
          hint: list.length
            ? `可用模型：${list.map((item) => `${item.id}（${item.name} / ${item.model}）`).join('、')}`
            : '当前账号还没有任何模型',
        },
      )
    }
    return model
  }

  usage(run) {
    const usage = run?.usage ?? {}
    const prompt = Number(usage.input_tokens ?? 0)
    const completion = Number(usage.output_tokens ?? 0)
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: Number(usage.total_tokens ?? prompt + completion),
    }
  }

  runError(run) {
    const error = run?.error ?? {}
    return new PlatformError(
      error.code ?? 'RUN_FAILED',
      error.message ?? `run ended with ${run?.status ?? 'unknown'}`,
      502,
      { run_id: run?.id ?? null, status: run?.status ?? null },
    )
  }

  /** Reserve a pooled thread (or a short-lived session for a concurrent turn). */
  acquire(ctx, model, messages) {
    const firstUser = messages.find((item) => item.role === 'user')
    const key = `${ctx.tenant_id}|${ctx.principal_id}|${model.id}|${sha256(firstUser?.content ?? '')}`
    const now = Date.now()
    let thread = this.threads.get(key)
    if (thread && !thread.busy && (now - thread.lastUsed > THREAD_IDLE_MS || thread.runs >= MAX_TURNS_PER_THREAD)) {
      this.recycle(key, thread)
      thread = null
    }
    if (thread?.busy) {
      // Same conversation twice at once: run this turn on its own session.
      return { ephemeral: true, input: renderTranscript(messages), sessionId: null }
    }
    if (!thread) {
      thread = { key, sessionId: null, busy: true, runs: 0, lastUsed: now }
      this.threads.set(key, thread)
      this.evictIdle()
      return { thread, input: renderTranscript(messages), sessionId: null }
    }
    thread.busy = true
    thread.lastUsed = now
    const last = messages[messages.length - 1]
    // A thread that never completed a turn has no engine-side context yet, so
    // the whole transcript is still needed.
    const input = thread.runs === 0 ? renderTranscript(messages) : last.content
    return { thread, input, sessionId: thread.sessionId }
  }

  evictIdle() {
    if (this.threads.size <= MAX_THREADS) return
    const idle = [...this.threads.entries()]
      .filter(([, thread]) => !thread.busy && thread.sessionId)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [key, thread] of idle.slice(0, this.threads.size - MAX_THREADS)) {
      this.recycle(key, thread)
    }
  }

  /** Drop a pooled thread without deleting its history, so it stays inspectable. */
  recycle(key, thread) {
    if (this.threads.get(key) === thread) this.threads.delete(key)
    if (thread.sessionId) {
      this.service.closeSession({ tenant_id: thread.tenantId, principal_id: thread.principalId }, thread.sessionId)
        .catch((error) => this.log(`close compat session ${thread.sessionId}: ${error?.message ?? error}`))
    }
  }

  async openSession(ctx, model, lease) {
    if (lease.thread?.sessionId) return lease.thread.sessionId
    const session = await this.service.createSession(ctx, {
      model_ref: model.id,
      title: `API · ${model.name}`,
    })
    if (lease.thread) {
      lease.thread.sessionId = session.id
      lease.thread.tenantId = ctx.tenant_id
      lease.thread.principalId = ctx.principal_id
    }
    return session.id
  }

  async release(ctx, lease, { ok }) {
    if (lease.thread) {
      lease.thread.busy = false
      lease.thread.lastUsed = Date.now()
      if (ok) lease.thread.runs += 1
      return
    }
    const sessionId = lease.sessionId
    if (!sessionId) return
    try {
      const row = this.store.getSessionRow(ctx.tenant_id, sessionId)
      await this.service.closeSession(ctx, sessionId)
      if (row) {
        this.store.markSessionDeleted(ctx.tenant_id, sessionId, nowIso())
        await deleteSessionLog(this.service.tenantRoot(ctx.tenant_id), row.engine_session_id).catch(() => {})
      }
    } catch (error) {
      this.log(`cleanup compat session ${sessionId}: ${error?.message ?? error}`)
    }
  }

  async begin(ctx, lease) {
    try {
      return await this.service.beginMessage(ctx, lease.sessionId, { input: lease.input })
    } catch (error) {
      // The console may have closed this session; reopen it and retry once.
      if (error?.code !== 'SESSION_CLOSED') throw error
      await this.service.resumeSession(ctx, lease.sessionId)
      return this.service.beginMessage(ctx, lease.sessionId, { input: lease.input })
    }
  }

  async handle(ctx, body, { res, stream, openSse }) {
    const model = this.resolveModel(ctx, body.model)
    const messages = normalizeMessages(body.messages)
    const lease = this.acquire(ctx, model, messages)
    let ok = false
    try {
      lease.sessionId = await this.openSession(ctx, model, lease)
      const started = await this.begin(ctx, lease)
      const completionId = `chatcmpl-${started.run_id}`
      const created = Math.floor(Date.now() / 1000)
      const requestModel = String(body.model)
      if (!stream) {
        let streamed = ''
        for await (const event of started.events) {
          if (event.type === 'message.delta') streamed += event.data?.delta ?? ''
        }
        const run = await started.done
        if (run.status !== 'COMPLETED') throw this.runError(run)
        ok = true
        return {
          id: completionId,
          object: 'chat.completion',
          created,
          model: requestModel,
          choices: [{
            index: 0,
            message: { role: 'assistant', content: run.output || streamed },
            finish_reason: 'stop',
          }],
          usage: this.usage(run),
          runtime: { run_id: started.run_id, session_id: lease.sessionId, model_id: model.id },
        }
      }

      const sse = openSse(res, { 'x-run-id': started.run_id })
      const write = (payload) => {
        if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`)
      }
      const chunk = (delta, finishReason = null) => ({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: requestModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })
      try {
        write(chunk({ role: 'assistant', content: '' }))
        for await (const event of started.events) {
          if (event.type === 'message.delta' && event.data?.delta) {
            write(chunk({ content: event.data.delta }))
          }
        }
        const run = await started.done
        if (run.status !== 'COMPLETED') {
          const error = run.error ?? {}
          write({
            error: {
              message: error.message ?? `run ended with ${run.status}`,
              type: 'runtime_error',
              code: error.code ?? 'RUN_FAILED',
            },
          })
        } else {
          ok = true
          write(chunk({}, 'stop'))
          if (res.writableEnded || res.destroyed) return
          res.write('data: [DONE]\n\n')
        }
      } finally {
        sse.close()
      }
      return
    } finally {
      await this.release(ctx, lease, { ok })
    }
  }
}
