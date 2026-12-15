import path from 'node:path'
import { PlatformError } from '../lib/errors.mjs'
import { newEngineSessionId, newId, nowIso, safeSegment } from '../lib/ids.mjs'
import { assertInput } from '../engine/event-mapping.mjs'
import { readSessionHistory, deleteSessionLog } from '../engine/history.mjs'

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED'])

export class EventManager {
  constructor({ store }) {
    this.store = store
  }

  append({ tenantId, sessionId, runId, type, data, timestamp }) {
    return this.store.insertEvent({
      id: newId('evt'),
      run_id: runId,
      session_id: sessionId,
      tenant_id: tenantId,
      type,
      data,
      created_at: timestamp ?? nowIso(),
    })
  }

  listForRun(tenantId, runId, afterSeq = 0) {
    const run = this.store.getRunRow(tenantId, runId)
    if (!run) return null
    return this.store.listEvents(runId, afterSeq)
  }
}

function addUsage(target, usage) {
  if (!usage || typeof usage !== 'object') return
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens']) {
    if (usage[key] !== undefined) {
      target[key] = (Number(target[key]) || 0) + (Number(usage[key]) || 0)
    }
  }
  if (target.total_tokens === undefined) {
    target.total_tokens = (target.input_tokens || 0) + (target.output_tokens || 0)
  }
}

export class RuntimeService {
  constructor({ store, config, profiles, agents, workspaces, adapter, workers, events, log }) {
    this.store = store
    this.config = config
    this.profiles = profiles
    this.agents = agents
    this.workspaces = workspaces
    this.adapter = adapter
    this.workers = workers
    this.events = events
    this.log = log ?? (() => {})
    this.activeRuns = new Map()
    this.runSettled = new Map()
  }

  tenantRoot(tenantId) {
    return path.join(this.config.dataDir, 'sessions', safeSegment(tenantId, 'tenant'))
  }

  // ---- sessions ---------------------------------------------------------------

  getSessionRow(ctx, id) {
    const row = this.store.getSessionRow(ctx.tenant_id, id)
    if (!row || row.principal_id !== ctx.principal_id) {
      throw new PlatformError('SESSION_NOT_FOUND', 'session not found', 404)
    }
    return row
  }

  async hydrateSession(row) {
    const agentRow = this.store.getAgentRow(row.tenant_id, row.agent_instance_id)
    if (!agentRow) throw new PlatformError('AGENT_NOT_FOUND', 'agent instance for this session was deleted', 409)
    const agentHandle = await this.agents.hydrate(agentRow)
    const handle = await this.adapter.createSession(agentHandle, {
      sessionId: row.id,
      engineSessionId: row.engine_session_id,
      existingWorkerId: row.worker_id,
    })
    if (handle.worker_id && handle.worker_id !== row.worker_id) {
      this.store.updateSession(row.tenant_id, row.id, { worker_id: handle.worker_id, updated_at: nowIso() })
    }
    return handle
  }

  async createSession(ctx, body) {
    let agentRow
    if (typeof body.agent_id === 'string' && body.agent_id.trim()) {
      agentRow = this.agents.getRow(ctx, body.agent_id.trim())
    } else if (typeof body.profile_id === 'string' && body.profile_id.trim()) {
      const agent = await this.agents.create(ctx, { profile_id: body.profile_id.trim(), name: body.agent_name })
      agentRow = this.store.getAgentRow(ctx.tenant_id, agent.id)
    } else if (typeof body.model_ref === 'string' && body.model_ref.trim()) {
      // Chat-first flow: model + optional skills/MCP chosen in the chat page.
      const agent = await this.agents.ensureChatAgent(ctx, {
        model_ref: body.model_ref.trim(),
        skill_refs: Array.isArray(body.skill_refs) ? body.skill_refs : [],
        mcp_refs: Array.isArray(body.mcp_refs) ? body.mcp_refs : [],
      })
      agentRow = this.store.getAgentRow(ctx.tenant_id, agent.id)
    } else {
      throw new PlatformError('VALIDATION_ERROR', 'agent_id, profile_id or model_ref is required', 400, { field: 'agent_id' })
    }
    const id = newId('ses')
    const now = nowIso()
    const engineSessionId = newEngineSessionId()
    const title = typeof body.title === 'string' && body.title.trim()
      ? body.title.trim()
      : (typeof body.model_name === 'string' ? body.model_name.trim() : '')
    this.store.insertSession({
      id,
      tenant_id: ctx.tenant_id,
      application_id: agentRow.application_id,
      principal_id: ctx.principal_id,
      agent_profile_id: agentRow.agent_profile_id,
      agent_instance_id: agentRow.id,
      engine_type: agentRow.spec_json ? (JSON.parse(agentRow.spec_json).engine_type || 'harness') : 'harness',
      engine_session_id: engineSessionId,
      workspace_id: agentRow.workspace_id,
      worker_id: null,
      title,
      created_at: now,
      updated_at: now,
    })
    try {
      const handle = await this.hydrateSession(this.store.getSessionRow(ctx.tenant_id, id))
      if (handle.worker_id) {
        this.store.updateSession(ctx.tenant_id, id, { worker_id: handle.worker_id, updated_at: nowIso() })
      }
    } catch (error) {
      this.store.markSessionDeleted(ctx.tenant_id, id, nowIso())
      throw error
    }
    return this.store.getSession(ctx.tenant_id, id)
  }

  listSessions(ctx, query = {}) {
    return this.store.listSessions({
      tenantId: ctx.tenant_id,
      principalId: ctx.principal_id,
      applicationId: ctx.application_id,
      agentId: query.agent_id,
    })
  }

  getSession(ctx, id) {
    return this.store.sessionFromRow(this.getSessionRow(ctx, id))
  }

  async closeSession(ctx, id) {
    const row = this.getSessionRow(ctx, id)
    const active = this.activeRuns.get(row.id)
    if (active?.runId) await this.cancelRunById(ctx, active.runId)
    try {
      await this.hydrateSession(row)
      await this.adapter.closeSession(row.id)
    } catch (error) {
      this.log(`close session ${row.id}: ${error?.message}`)
    }
    const now = nowIso()
    return this.store.updateSession(ctx.tenant_id, row.id, {
      status: 'closed',
      closed_at: now,
      updated_at: now,
    })
  }

  async resumeSession(ctx, id) {
    const row = this.getSessionRow(ctx, id)
    await this.hydrateSession(row)
    await this.adapter.resumeSession(row.id)
    if (row.status !== 'active') {
      this.store.updateSession(ctx.tenant_id, row.id, {
        status: 'active',
        closed_at: null,
        updated_at: nowIso(),
      })
    }
    return this.store.getSession(ctx.tenant_id, row.id)
  }

  async deleteSession(ctx, id) {
    const row = this.getSessionRow(ctx, id)
    const active = this.activeRuns.get(row.id)
    if (active?.runId) await this.cancelRunById(ctx, active.runId)
    try {
      await this.hydrateSession(row)
      await this.adapter.destroySessionHistory(row.id)
      await this.adapter.closeSession(row.id)
    } catch (error) {
      this.log(`delete session cleanup fallback ${row.id}: ${error?.message}`)
      await deleteSessionLog(this.tenantRoot(row.tenant_id), row.engine_session_id).catch(() => {})
    }
    this.store.markSessionDeleted(ctx.tenant_id, row.id, nowIso())
    return { deleted: true, session_id: row.id }
  }

  async listMessages(ctx, id) {
    const row = this.getSessionRow(ctx, id)
    try {
      await this.hydrateSession(row)
      const history = await this.adapter.getSessionHistory(row.id)
      return { session_id: row.id, engine_session_id: row.engine_session_id, ...history, messages: history.messages ?? [] }
    } catch (error) {
      if (error?.code === 'ENGINE_SESSION_NOT_HYDRATED' || error?.code === 'SESSION_NOT_HYDRATED' || error?.code === 'AGENT_NOT_FOUND' || error?.code === 'AGENT_NOT_HYDRATED') {
        const history = await readSessionHistory(this.tenantRoot(row.tenant_id), row.engine_session_id)
        return { session_id: row.id, engine_session_id: row.engine_session_id, ...history, messages: history.messages ?? [] }
      }
      throw error
    }
  }

  // ---- runs ---------------------------------------------------------------------

  async beginMessage(ctx, sessionId, body) {
    const rawInput = body.input ?? body.content ?? body.message
    const input = assertInput(rawInput)
    const inputText = typeof input === 'string' ? input : JSON.stringify(input)
    const row = this.getSessionRow(ctx, sessionId)
    const agentRow = this.store.getAgentRow(ctx.tenant_id, row.agent_instance_id)
    if (!agentRow) throw new PlatformError('AGENT_NOT_FOUND', 'agent instance was deleted', 409)
    if (row.status === 'closed') {
      throw new PlatformError('SESSION_CLOSED', 'session is closed; resume it before sending messages', 409)
    }
    if (this.activeRuns.has(row.id)) {
      throw new PlatformError('SESSION_BUSY', 'session already has a run in flight', 409)
    }
    const reservation = { runId: null, done: null }
    this.activeRuns.set(row.id, reservation)
    try {
      await this.hydrateSession(row)
    } catch (error) {
      this.activeRuns.delete(row.id)
      throw error
    }
    const spec = JSON.parse(agentRow.spec_json || '{}')
    const modelName = spec.model?.model ?? ''
    const runId = newId('run')
    const created = nowIso()
    this.store.insertRun({
      id: runId,
      tenant_id: ctx.tenant_id,
      application_id: row.application_id,
      principal_id: ctx.principal_id,
      session_id: row.id,
      agent_instance_id: row.agent_instance_id,
      status: 'CREATED',
      input_text: inputText,
      output_text: '',
      model: modelName,
      usage: {},
      tool_calls: [],
      error: null,
      cancel_requested: false,
      created_at: created,
      updated_at: created,
    })
    const startedAt = nowIso()
    this.store.updateRun(ctx.tenant_id, runId, {
      status: 'RUNNING',
      started_at: startedAt,
      updated_at: startedAt,
    })
    const startedEvent = this.events.append({
      tenantId: ctx.tenant_id,
      sessionId: row.id,
      runId,
      type: 'run.started',
      data: { model: modelName, agent_instance_id: row.agent_instance_id },
      timestamp: startedAt,
    })
    let resolveDone
    const done = new Promise((resolve) => { resolveDone = resolve })
    reservation.runId = runId
    reservation.done = done
    this.runSettled.set(runId, { sessionId: row.id, tenantId: ctx.tenant_id, promise: done, resolve: resolveDone })

    const events = this.runEvents({
      ctx,
      row,
      runId,
      input,
      startedEvent,
      reservation,
    })
    return { run_id: runId, run: this.store.getRun(ctx.tenant_id, runId), events, done }
  }

  async *runEvents({ ctx, row, runId, input, startedEvent, reservation }) {
    const state = { output: '', usage: {}, toolCalls: [] }
    let terminal = null
    let finalized = false
    const finalize = () => {
      if (finalized) return
      finalized = true
      const tenantId = ctx.tenant_id
      const now = nowIso()
      let status = 'FAILED'
      let error = { code: 'ENGINE_ERROR', message: 'run ended without a terminal event' }
      let output = state.output
      if (terminal?.type === 'run.completed') {
        status = 'COMPLETED'
        error = null
        output = String(terminal.data?.output ?? output)
      } else if (terminal?.type === 'run.failed') {
        status = 'FAILED'
        error = terminal.data?.error ?? error
      } else if (terminal?.type === 'run.cancelled') {
        status = 'CANCELLED'
        error = null
        output = state.output
      }
      const usage = { ...state.usage }
      if (usage.total_tokens === undefined && (usage.input_tokens !== undefined || usage.output_tokens !== undefined)) {
        usage.total_tokens = (usage.input_tokens || 0) + (usage.output_tokens || 0)
      }
      const finalRun = this.store.updateRun(tenantId, runId, {
        status,
        output_text: output,
        usage_json: JSON.stringify(usage),
        tool_calls_json: JSON.stringify(state.toolCalls),
        error_json: error ? JSON.stringify(error) : null,
        ...(status === 'CANCELLED' ? { cancel_requested: 1 } : {}),
        ended_at: now,
        updated_at: now,
      })
      if (Object.keys(usage).length) {
        this.store.insertUsage({
          id: newId('usg'),
          tenant_id: tenantId,
          application_id: row.application_id,
          principal_id: row.principal_id,
          run_id: runId,
          session_id: row.id,
          agent_instance_id: row.agent_instance_id,
          model: finalRun.model || '',
          input_tokens: usage.input_tokens ?? 0,
          output_tokens: usage.output_tokens ?? 0,
          total_tokens: usage.total_tokens ?? 0,
          created_at: now,
        })
      }
      this.store.updateSession(tenantId, row.id, { last_run_at: now, updated_at: now })
      const active = this.activeRuns.get(row.id)
      if (active?.runId === runId) this.activeRuns.delete(row.id)
      const settled = this.runSettled.get(runId)
      if (settled) {
        this.runSettled.delete(runId)
        settled.resolve(finalRun)
      }
    }
    const track = (event) => {
      if (event.type === 'message.completed') {
        if (event.data?.text) state.output += `${state.output ? '\n' : ''}${event.data.text}`
        addUsage(state.usage, event.data?.usage)
      } else if (event.type === 'tool.started') {
        state.toolCalls.push({
          call_id: event.data?.call_id ?? '',
          name: event.data?.name ?? 'tool',
          arguments: event.data?.arguments ?? null,
          status: 'running',
          started_at: event.timestamp,
        })
      } else if (event.type === 'tool.completed') {
        const callId = event.data?.call_id ?? ''
        let item = [...state.toolCalls].reverse().find((entry) => entry.call_id === callId)
        if (!item) {
          item = { call_id: callId, name: 'tool', arguments: null, started_at: event.timestamp }
          state.toolCalls.push(item)
        }
        item.status = event.data?.is_error ? 'error' : 'completed'
        item.result = String(event.data?.content ?? '').slice(0, 4000)
        if (event.data?.error) item.error = event.data.error
        item.completed_at = event.timestamp
      }
    }
    try {
      yield startedEvent
      for await (const draft of this.adapter.sendMessage(row.id, { input, runId })) {
        const event = this.events.append({
          tenantId: ctx.tenant_id,
          sessionId: row.id,
          runId,
          type: draft.type,
          data: draft.data,
        })
        track(event)
        yield event
        if (draft.type === 'run.completed' || draft.type === 'run.failed' || draft.type === 'run.cancelled') {
          terminal = draft
          break
        }
      }
      if (!terminal) {
        const event = this.events.append({
          tenantId: ctx.tenant_id,
          sessionId: row.id,
          runId,
          type: 'run.failed',
          data: { error: { code: 'ENGINE_ENDED_WITHOUT_RESULT', message: 'engine stream ended without a terminal event' } },
        })
        terminal = { type: 'run.failed', data: event.data }
        yield event
      }
    } catch (error) {
      const data = {
        error: {
          code: String(error?.code ?? 'ENGINE_ERROR'),
          message: String(error?.message ?? error),
        },
      }
      const event = this.events.append({
        tenantId: ctx.tenant_id,
        sessionId: row.id,
        runId,
        type: 'run.failed',
        data,
      })
      terminal = { type: 'run.failed', data }
      yield event
    } finally {
      finalize()
    }
  }

  cancelRunById(ctx, runId, { waitMs = 30_000 } = {}) {
    const row = this.store.getRunRow(ctx.tenant_id, runId)
    if (!row || row.principal_id !== ctx.principal_id) {
      throw new PlatformError('RUN_NOT_FOUND', 'run not found', 404)
    }
    if (TERMINAL.has(row.status)) {
      return Promise.resolve({ cancelled: false, run: this.store.runFromRow(row) })
    }
    const settled = this.runSettled.get(runId)
    if (!settled) {
      const now = nowIso()
      const updated = this.store.updateRun(ctx.tenant_id, runId, {
        status: 'CANCELLED',
        cancel_requested: 1,
        ended_at: now,
        updated_at: now,
      })
      return Promise.resolve({ cancelled: true, run: updated })
    }
    this.store.updateRun(ctx.tenant_id, runId, {
      cancel_requested: 1,
      updated_at: nowIso(),
    })
    return (async () => {
      try {
        await this.adapter.cancelRun(settled.sessionId, runId)
      } catch (error) {
        this.log(`cancel run ${runId}: ${error?.message}`)
      }
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), waitMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        settled.promise.then((run) => ({ timedOut: false, run })),
        timeout,
      ])
      clearTimeout(timer)
      const current = this.store.getRun(ctx.tenant_id, runId)
      return { cancelled: true, ...(outcome.timedOut ? { timed_out: true } : {}), run: current }
    })()
  }

  async cancelSessionActiveRun(ctx, sessionId, options) {
    const row = this.getSessionRow(ctx, sessionId)
    const active = this.activeRuns.get(row.id)
    if (!active?.runId) return { cancelled: false, run: null }
    return this.cancelRunById(ctx, active.runId, options)
  }

  getRun(ctx, runId) {
    const row = this.store.getRunRow(ctx.tenant_id, runId)
    if (!row || row.principal_id !== ctx.principal_id) {
      throw new PlatformError('RUN_NOT_FOUND', 'run not found', 404)
    }
    return this.store.runFromRow(row)
  }

  listRunEvents(ctx, runId, afterSeq = 0) {
    const row = this.store.getRunRow(ctx.tenant_id, runId)
    if (!row || row.principal_id !== ctx.principal_id) {
      throw new PlatformError('RUN_NOT_FOUND', 'run not found', 404)
    }
    return this.store.listEvents(runId, afterSeq)
  }

  // ---- agents -------------------------------------------------------------------

  async deleteAgent(ctx, agentId) {
    const agentRow = this.agents.getRow(ctx, agentId)
    const sessions = this.store.listSessions({
      tenantId: ctx.tenant_id,
      principalId: ctx.principal_id,
      applicationId: agentRow.application_id,
    }).filter((session) => session.agent_instance_id === agentRow.id)
    for (const session of sessions) {
      const active = this.activeRuns.get(session.id)
      if (active?.runId) await this.cancelRunById(ctx, active.runId)
      try {
        await this.adapter.closeSession(session.id)
      } catch {}
      this.store.updateSession(ctx.tenant_id, session.id, {
        status: 'closed',
        closed_at: nowIso(),
        updated_at: nowIso(),
      })
    }
    await this.adapter.destroyAgent(agentRow.id)
    this.agents.markDeleted(ctx, agentId)
    return { deleted: true, agent_id: agentId }
  }

  async health() {
    const engine = await this.adapter.healthCheck()
    return {
      ok: true,
      service: this.config.serviceName,
      version: this.config.version,
      engine,
      active_sessions: this.activeRuns.size,
      node: process.version,
    }
  }

  async close() {
    for (const [runId, settled] of this.runSettled) {
      try {
        await this.adapter.cancelRun(settled.sessionId, runId)
      } catch {}
    }
    await this.adapter.close()
  }
}
