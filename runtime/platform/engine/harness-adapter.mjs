import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { EngineAdapter } from './engine-adapter.mjs'
import { EngineError, PlatformError } from '../lib/errors.mjs'
import { mapHarnessEvent, turnFailure } from './event-mapping.mjs'
import {
  materializeExecutionSpec,
  buildWorkerPatch,
  buildWorkerEnv,
  stageSkills,
} from './worker-config.mjs'
import { readSessionHistory, deleteSessionLog, locateSessionLog } from './history.mjs'
import { safeSegment } from '../lib/ids.mjs'

const CLOSED = Symbol('queue-closed')

class AsyncEventQueue {
  constructor() {
    this.items = []
    this.closed = false
    this.wake = null
  }

  push(item) {
    if (this.closed) return
    this.items.push(item)
    if (this.wake) {
      const wake = this.wake
      this.wake = null
      wake()
    }
  }

  close() {
    this.closed = true
    if (this.wake) {
      const wake = this.wake
      this.wake = null
      wake()
    }
  }

  async shift() {
    while (!this.items.length && !this.closed) {
      await new Promise((resolve) => { this.wake = resolve })
    }
    if (this.items.length) return this.items.shift()
    return CLOSED
  }
}

/**
 * DeepSeek Harness implementation of EngineAdapter.
 *
 * Process model (V0.1):
 *   - one Worker record owns one Harness child process (`dsh --profile sdk`
 *     layered with runtime.patch.yml + a generated per-worker patch),
 *   - worker identity = (tenant, execution config signature, workspace); sessions
 *     of the same agent/config/workspace share a worker process,
 *   - each Runtime Session maps to one Harness Session id; a Harness child can
 *     host several Sessions (multi-session process reuse within a trust boundary),
 *   - credentials/secrets only live in child env / in-memory patch configs,
 *   - cancel has no Harness RPC: the worker child is retired and the next run
 *     resumes the durable Harness session log.
 */
export class HarnessAdapter extends EngineAdapter {
  constructor({ config, store, credentials, workers, log }) {
    super(config)
    this.store = store
    this.credentials = credentials
    this.workers = workers
    this.log = log ?? (() => {})
    this.DeepSeekHarness = null
    this.agents = new Map()
    this.sessions = new Map()
    this.workerEntries = new Map()
    this.closing = false
    this.reaper = null
  }

  async initialize() {
    const mod = await import(pathToFileURL(this.config.sdkClient).href)
    if (typeof mod.DeepSeekHarness !== 'function') {
      throw new EngineError('SDK_UNAVAILABLE', `DeepSeekHarness export not found in ${this.config.sdkClient}`)
    }
    this.DeepSeekHarness = mod.DeepSeekHarness
    await mkdir(this.config.dshHome, { recursive: true })
    await mkdir(path.join(this.config.dataDir, 'sessions'), { recursive: true })
    await mkdir(path.join(this.config.dataDir, 'workers'), { recursive: true })
    const interval = Math.max(200, Math.min(30_000, Math.floor(this.config.idleMs / 3) || 1000))
    this.reaper = setInterval(() => { void this.reapIdle() }, interval)
    this.reaper.unref?.()
    this.log(`engine initialized: profile=${this.config.profile} sdk=${this.config.sdkClient}`)
  }

  sessionRoot(tenantId) {
    return path.join(this.config.dataDir, 'sessions', safeSegment(tenantId, 'tenant'))
  }

  // ---- EngineAdapter contract ------------------------------------------------

  async createAgent({ agentId, tenantId, spec, workspacePath, workspaceId }) {
    const handle = {
      agent_id: agentId,
      tenant_id: tenantId,
      spec,
      workspace_path: workspacePath,
      workspace_id: workspaceId,
    }
    this.agents.set(agentId, handle)
    return handle
  }

  async createSession(agent, config) {
    const sessionId = config.sessionId
    const engineSessionId = config.engineSessionId
    const materialized = materializeExecutionSpec({
      spec: agent.spec,
      tenantId: agent.tenant_id,
      credentials: this.credentials,
      config: this.config,
      workspacePath: agent.workspace_path,
    })
    let worker = null
    if (config.existingWorkerId) {
      worker = this.store.getWorker(agent.tenant_id, config.existingWorkerId)
    }
    if (!worker) {
      const result = this.workers.getOrCreate({
        tenant_id: agent.tenant_id,
        engine_type: agent.spec?.engine_type || 'harness',
        signature: materialized.signature,
        workspace_id: agent.workspace_id,
        workspace_path: agent.workspace_path,
        sandbox_mode: materialized.sandbox_mode,
      })
      worker = result.worker
    }
    const handle = {
      session_id: sessionId,
      sessionId,
      engine_session_id: engineSessionId,
      engineSessionId,
      agent_id: agent.agent_id,
      tenant_id: agent.tenant_id,
      worker_id: worker.id,
      workspace_path: agent.workspace_path,
    }
    this.sessions.set(sessionId, handle)
    this.getOrCreateWorkerEntry(worker.id, { agent, materialized })
    return {
      session_id: sessionId,
      engine_session_id: engineSessionId,
      worker_id: worker.id,
    }
  }

  async resumeSession(session) {
    const handle = this.resolveSession(session)
    this.getOrCreateWorkerEntryById(handle)
    return handle
  }

  async *sendMessage(session, message) {
    const handle = this.resolveSession(session)
    if (handle.inFlight) {
      throw new EngineError('SESSION_BUSY', 'session already has a run in flight', 409)
    }
    handle.inFlight = true
    handle.cancelled = false
    let entry
    let harness
    try {
      entry = this.getOrCreateWorkerEntryById(handle)
      try {
        harness = await this.ensureWorkerProcess(entry)
      } catch (error) {
        if (handle.cancelled) {
          handle.inFlight = false
          handle.cancelled = false
          yield { type: 'run.cancelled', data: { reason: 'cancelled by request' } }
          return
        }
        throw new EngineError(
          error?.code ?? 'WORKER_START_FAILED',
          `启动执行 Worker 失败（模型 ${entry.materialized.model.model}）：${error?.message ?? error}`,
          502,
          { stage: 'worker_start', worker_id: entry.worker_id, model: entry.materialized.model.model },
        )
      }
      if (handle.cancelled) {
        await this.closeChild(entry, 'cancel')
        handle.inFlight = false
        handle.cancelled = false
        yield { type: 'run.cancelled', data: { reason: 'cancelled by request' } }
        return
      }
    } catch (error) {
      handle.inFlight = false
      throw error
    }
    const state = { skillCalls: new Set() }
    const queue = new AsyncEventQueue()
    handle.runId = message.runId ?? null
    const generation = entry.generation
    entry.activeRuns += 1
    entry.lastUsed = Date.now()
    this.workers.markRunning(entry.tenant_id, entry.worker_id, { pid: entry.pid })

    const runPromise = (async () => {
      try {
        if (!entry.seenSessions.has(handle.engine_session_id)) {
          try {
            await harness.resumeSession(handle.engine_session_id)
          } catch (error) {
            const persisted = await locateSessionLog(this.sessionRoot(entry.tenant_id), handle.engine_session_id)
            if (persisted) this.log(`resume ${handle.engine_session_id} failed (will try fresh run): ${error?.message}`)
          }
          entry.seenSessions.add(handle.engine_session_id)
        }
        const result = await harness.run(message.input, {
          sessionId: handle.engine_session_id,
          onNotification: (notification) => {
            if (notification?.method !== 'session.event') return
            if (notification.params?.sessionId !== handle.engine_session_id) return
            for (const draft of mapHarnessEvent(notification.params.event, state)) queue.push(draft)
          },
        })
        return { ok: true, result }
      } catch (error) {
        return { ok: false, error }
      }
    })()
    runPromise.then(() => queue.close(), () => queue.close())

    try {
      while (true) {
        const item = await queue.shift()
        if (item === CLOSED) break
        yield item
      }
      const outcome = await runPromise
      if (handle.cancelled) {
        yield { type: 'run.cancelled', data: { reason: 'cancelled by request' } }
      } else if (!outcome.ok) {
        const error = outcome.error
        yield {
          type: 'run.failed',
          data: {
            error: {
              code: String(error?.code ?? (error?.name === 'TransportClosedError' ? 'ENGINE_CLOSED' : 'ENGINE_ERROR')),
              message: String(error?.message ?? error ?? 'engine failure'),
              status: 502,
              details: {
                stage: 'engine_run',
                model: entry.materialized.model.model,
                api: entry.materialized.model.api,
                base_url: entry.materialized.model.base_url,
              },
            },
          },
        }
      } else {
        const failure = turnFailure(outcome.result.events)
        if (failure) {
          yield { type: 'run.failed', data: { error: { ...failure, status: 502 } } }
        } else {
          yield {
            type: 'run.completed',
            data: { output: String(outcome.result.finalResponse ?? '') },
          }
        }
      }
    } finally {
      entry.activeRuns = Math.max(0, entry.activeRuns - 1)
      entry.lastUsed = Date.now()
      handle.inFlight = false
      handle.runId = null
      if (entry.harness === harness && entry.generation === generation) {
        if (entry.activeRuns === 0) {
          this.workers.markIdle(entry.tenant_id, entry.worker_id, { pid: entry.pid })
        } else {
          this.workers.touch(entry.tenant_id, entry.worker_id)
        }
      }
    }
  }

  async cancelRun(session, runId) {
    const handle = this.resolveSession(session)
    if (!handle.inFlight) return { cancelled: false }
    if (runId && handle.runId && handle.runId !== runId) return { cancelled: false }
    handle.cancelled = true
    const entry = this.workerEntries.get(handle.worker_id)
    if (entry) {
      entry.cancelled = true
      await this.closeChild(entry, 'cancel')
    }
    return { cancelled: true }
  }

  async getSessionHistory(session) {
    const handle = this.resolveSession(session)
    return readSessionHistory(this.sessionRoot(handle.tenant_id), handle.engine_session_id)
  }

  async closeSession(session) {
    const handle = this.resolveSession(session)
    this.sessions.delete(handle.session_id)
    const entry = this.workerEntries.get(handle.worker_id)
    if (!entry) return { closed: true }
    const stillUsed = [...this.sessions.values()].some((item) => item.worker_id === handle.worker_id)
    if (!stillUsed && entry.activeRuns === 0) {
      await this.closeChild(entry, 'session closed')
    }
    return { closed: true }
  }

  async destroySessionHistory(session) {
    const handle = this.resolveSession(session)
    return { deleted: await deleteSessionLog(this.sessionRoot(handle.tenant_id), handle.engine_session_id) }
  }

  async destroyAgent(agent) {
    const agentId = typeof agent === 'string' ? agent : agent.agent_id
    for (const session of [...this.sessions.values()]) {
      if (session.agent_id === agentId) await this.closeSession(session)
    }
    this.agents.delete(agentId)
    return { destroyed: true }
  }

  async healthCheck() {
    return {
      ok: Boolean(this.DeepSeekHarness),
      engine: 'harness',
      profile: this.config.profile,
      sdk_client: this.config.sdkClient,
      active_workers: [...this.workerEntries.values()].filter((entry) => entry.harness).length,
      max_processes: this.config.maxProcesses,
    }
  }

  async close() {
    this.closing = true
    if (this.reaper) clearInterval(this.reaper)
    await Promise.allSettled([...this.workerEntries.values()].map((entry) => this.closeChild(entry, 'shutdown')))
  }

  // ---- internals -------------------------------------------------------------

  resolveSession(session) {
    const id = typeof session === 'string' ? session : session?.sessionId ?? session?.session_id
    const handle = this.sessions.get(id)
    if (!handle) throw new PlatformError('SESSION_NOT_HYDRATED', `engine session handle for ${id} is not loaded`, 409)
    return handle
  }

  getOrCreateWorkerEntry(workerId, { agent, materialized }) {
    const existing = this.workerEntries.get(workerId)
    if (existing) {
      existing.lastUsed = Date.now()
      return existing
    }
    const workerDir = path.join(this.config.dataDir, 'workers', workerId)
    const entry = {
      worker_id: workerId,
      tenant_id: agent.tenant_id,
      workspace_id: agent.workspace_id,
      workspace_path: agent.workspace_path,
      agent_id: agent.agent_id,
      materialized,
      workerDir,
      patchPath: path.join(workerDir, 'patch.yml'),
      stagedSkillsDir: path.join(workerDir, 'skills'),
      harness: null,
      starting: null,
      seenSessions: new Set(),
      activeRuns: 0,
      lastUsed: Date.now(),
      cancelled: false,
      generation: 0,
      pid: null,
    }
    this.workerEntries.set(workerId, entry)
    return entry
  }

  getOrCreateWorkerEntryById(handle) {
    const existing = this.workerEntries.get(handle.worker_id)
    if (existing) return existing
    const row = this.store.getWorkerRow(handle.tenant_id, handle.worker_id)
    if (!row) throw new EngineError('WORKER_NOT_FOUND', `worker ${handle.worker_id} no longer exists`, 410)
    const agent = this.agents.get(handle.agent_id)
    if (!agent) throw new PlatformError('AGENT_NOT_HYDRATED', 'agent handle is not loaded', 409)
    const materialized = materializeExecutionSpec({
      spec: agent.spec,
      tenantId: agent.tenant_id,
      credentials: this.credentials,
      config: this.config,
      workspacePath: agent.workspace_path,
    })
    return this.getOrCreateWorkerEntry(handle.worker_id, { agent, materialized })
  }

  async ensureWorkerProcess(entry) {
    if (this.closing) throw new EngineError('SHUTTING_DOWN', 'engine is shutting down', 503)
    if (entry.harness) {
      entry.lastUsed = Date.now()
      return entry.harness
    }
    if (entry.starting) return entry.starting
    entry.starting = this.spawnHarness(entry).finally(() => { entry.starting = null })
    return entry.starting
  }

  async spawnHarness(entry) {
    const spawnGeneration = entry.generation
    const live = [...this.workerEntries.values()].filter((item) => item.harness && item.worker_id !== entry.worker_id)
    if (live.length >= this.config.maxProcesses) {
      const victim = live
        .filter((item) => item.activeRuns === 0 && !item.starting)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0]
      if (!victim) throw new EngineError('CAPACITY', 'too many active workers, retry later', 429)
      await this.closeChild(victim, 'capacity')
    }
    await mkdir(entry.workerDir, { recursive: true })
    await mkdir(entry.workspace_path, { recursive: true })
    await mkdir(this.sessionRoot(entry.tenant_id), { recursive: true })
    await mkdir(this.config.dshHome, { recursive: true })
    const stagedSkillsDir = await stageSkills(entry.workerDir, entry.materialized.skills)
    const patch = buildWorkerPatch(entry.materialized, { stagedSkillsDir, config: this.config })
    await writeFile(entry.patchPath, patch, 'utf8')
    const env = buildWorkerEnv({
      materialized: entry.materialized,
      config: this.config,
      sessionRoot: this.sessionRoot(entry.tenant_id),
      workspacePath: entry.workspace_path,
    })
    const options = {
      dshBin: this.config.cliBin,
      profile: this.config.profile,
      patches: [...this.config.basePatches, entry.patchPath],
      dshHome: this.config.dshHome,
      processCwd: entry.workspace_path,
      cwd: entry.workspace_path,
      provider: entry.materialized.model.provider || this.config.provider,
      model: entry.materialized.model.model,
      initializeTimeoutMs: this.config.initTimeoutMs,
      ...(entry.materialized.model.max_output ? { maxTokens: entry.materialized.model.max_output } : {}),
      env,
    }
    let harness
    try {
      harness = new this.DeepSeekHarness(options)
    } catch (error) {
      this.workers.markError(entry.tenant_id, entry.worker_id, error)
      throw error
    }
    if (this.closing || entry.generation !== spawnGeneration) {
      try {
        await harness.close()
      } catch {}
      throw new EngineError('CANCELLED', 'worker was retired while starting', 499)
    }
    entry.harness = harness
    entry.generation += 1
    entry.seenSessions = new Set()
    entry.cancelled = false
    this.log(`worker spawn ${entry.worker_id} tenant=${entry.tenant_id} model=${entry.materialized.model.model}`)
    return harness
  }

  async closeChild(entry, reason) {
    const harness = entry.harness
    entry.harness = null
    entry.starting = null
    entry.seenSessions = new Set()
    entry.generation += 1
    if (harness) {
      try {
        await harness.close()
      } catch (error) {
        this.log(`worker close failed ${entry.worker_id} (${reason}): ${error?.message}`)
      }
    }
    entry.pid = null
    try {
      this.workers.markStopped(entry.tenant_id, entry.worker_id, {})
    } catch {}
    if (harness) this.log(`worker stopped ${entry.worker_id} reason=${reason}`)
  }

  async reapIdle() {
    if (this.closing) return
    const now = Date.now()
    for (const entry of [...this.workerEntries.values()]) {
      if (!entry.harness || entry.activeRuns > 0 || entry.starting) continue
      if (now - entry.lastUsed > this.config.idleMs) {
        await this.closeChild(entry, 'idle')
      }
    }
  }
}
