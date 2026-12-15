/**
 * Agent Engine Adapter — the deepseekRuntime's only door to DeepSeek Harness.
 *
 * Everything engine-specific lives here (one child runtime process per end
 * user, the JSON-RPC SDK client, per-user workspace and session roots, resume
 * bookkeeping). The HTTP layer talks to this class only, so a different
 * engine (or an OpenSandbox-backed one) can replace it without touching the
 * API surface.
 *
 * Engine facts this adapter depends on (verified against dsh-v0.2.1-rc.5):
 *   - SDK RPC methods: initialize, session/prompt, session/resume, session/wait,
 *     session/working-directory/{get,set}, shutdown (packages/sdk/server).
 *     There is NO cancel RPC, so {@link HarnessEngine.cancelTurn} retires the
 *     user's runtime process: the in-flight turn aborts with the process, the
 *     session log is already on disk, and the next message resumes it.
 *   - `DeepSeekHarness.run(input, { sessionId, onNotification })` resolves when
 *     the session becomes idle and returns `{ sessionId, finalResponse }`.
 */

import path from 'node:path'
import { mkdir, readdir, rm, access } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** An engine failure with a stable machine code and an HTTP status. */
export class EngineError extends Error {
  constructor(code, message, status = 500) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.status = status
  }
}

export const userKey = (userId) => createHash('sha256').update(userId).digest('hex').slice(0, 16)

const SESSION_ID = /^u([0-9a-f]{16})-[0-9a-f-]{36}$/

/** stdio bridge that replaces the local dsh bin when engines run in containers. */
const DOCKER_SHIM = fileURLToPath(new URL('./docker-bin.mjs', import.meta.url))

/**
 * One HarnessEngine instance owns the process pool for a whole runtime
 * deployment. Construct it once at boot.
 */
export class HarnessEngine {
  /**
   * @param {object} options
   * @param {string} options.cliBin - built CLI entry (apps/cli/lib/bin.js).
   * @param {string} options.sdkClient - built SDK client (packages/sdk/client/lib/index.js).
   * @param {string} options.profile - dsh profile name (usually `sdk`).
   * @param {string[]} options.patches - patch files, lowest precedence first.
   * @param {string} options.dshHome - DSH_HOME for every child.
   * @param {string} options.dataDir - runtime data root (workspaces/ + sessions/).
   * @param {string} options.provider - default provider route.
   * @param {string} options.model - default model id.
   * @param {number|undefined} options.maxTokens - optional per-request output cap.
   * @param {number} options.maxProcesses - concurrent child runtime processes.
   * @param {number} options.idleMs - reap a user process after this idle time.
   * @param {number} options.initTimeoutMs - SDK initialize handshake bound.
   * @param {'local'|'docker'} [options.engineMode] - run each user's engine as
   *   a local child (default) or in its own container via docker-bin.
   * @param {string} [options.engineImage] - image holding the built repo.
   * @param {string} [options.engineNetwork] - docker network for engines.
   * @param {string} [options.engineInnerBin] - dsh bin path inside the image.
   * @param {string} [options.enginePermissionMode] - DSH_PERMISSION_MODE for
   *   container engines (the container, not the in-process fence, is the wall).
   * @param {string} [options.hostData] - host directory behind dataDir, so the
   *   docker daemon can bind-mount it into engine containers.
   * @param {string} [options.hostDshHome] - host directory behind dshHome.
   * @param {string} [options.hostProject] - host checkout mounted read-only at
   *   <project>/repo (use a stock node image instead of a baked dsrt image).
   * @param {string} [options.hostRuntime] - host runtime dir behind <project>/
   *   runtime, used to mount patch files into the engine.
   * @param {(…parts: unknown[]) => void} options.log
   */
  constructor(options) {
    this.options = options
    this.log = options.log ?? (() => {})
    this.DeepSeekHarness = undefined
    this.dockerMode = options.engineMode === 'docker'
    /** userKey -> entry */
    this.pool = new Map()
    /** sessionId -> { state, startedAt, lastError } */
    this.status = new Map()
    this.totalProcesses = 0
    this.closing = false
    this.reaper = setInterval(() => {
      const now = Date.now()
      for (const entry of [...this.pool.values()]) {
        if (!entry.busy && now - entry.lastUsed > options.idleMs) void this.evict(entry)
      }
    }, 60_000)
    this.reaper.unref()
  }

  // ---- boot ---------------------------------------------------------------

  /**
   * Compose the profile once and boot a throwaway runtime, so a broken patch
   * or plugin surfaces at startup instead of on a user's first message.
   * @returns {Promise<void>}
   */
  async warmup() {
    this.DeepSeekHarness = (await import(pathToFileURL(this.options.sdkClient).href)).DeepSeekHarness
    this.log('warmup: initializing profile', JSON.stringify(this.options.profile))
    await this.dumpConfig()
    this.log('warmup: booting a runtime probe (mounts every plugin)')
    await this.probe()
    this.log('warmup: ok')
  }

  dumpConfig() {
    const { profile, patches, dshHome, dataDir } = this.options
    return new Promise((resolve, reject) => {
      const env = { ...process.env, DSH_HOME: dshHome, NODE_NO_WARNINGS: '1' }
      if (this.dockerMode) Object.assign(env, this.dockerEnv())
      const child = spawn(
        process.execPath,
        [this.launchBin(), '--profile', profile, ...patches.flatMap((p) => ['--patch', p]), '--dump-config'],
        {
          cwd: dataDir,
          env,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      )
      let stderr = ''
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        if (stderr.length > 20_000) stderr = stderr.slice(-20_000)
      })
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('runtime warmup timed out (profile init / patch compose)'))
      }, 90_000)
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`runtime warmup failed (exit ${code}):\n${stderr.trim()}`))
      })
    })
  }

  async probe() {
    const probe = path.join(this.options.dataDir, '_probe')
    const sessions = path.join(probe, 'sessions')
    const workspace = path.join(probe, 'workspace')
    await mkdir(sessions, { recursive: true })
    await mkdir(workspace, { recursive: true })
    const harness = new this.DeepSeekHarness(this.harnessOptions(workspace, sessions))
    try {
      await harness.start()
    } finally {
      await harness.close()
    }
  }

  // ---- sessions -----------------------------------------------------------

  /**
   * Mint a session id for this user. No child process is touched and nothing
   * is persisted until the first message.
   * @param {string} userId
   * @param {object|undefined} llm - optional per-user relay override.
   * @returns {Promise<{ sessionId: string }>}
   */
  async createSession(userId, llm) {
    const entry = await this.ensure(userId, llm)
    const sessionId = `u${entry.key}-${randomUUID()}`
    entry.seen.add(sessionId)
    this.status.set(sessionId, { state: 'idle' })
    return { sessionId }
  }

  /**
   * Restore a persisted session into this user's runtime without sending
   * input. Idempotent while the process lives.
   * @param {string} userId
   * @param {string} sessionId
   * @param {object|undefined} llm
   * @returns {Promise<{ sessionId: string }>}
   */
  async resumeSession(userId, sessionId, llm) {
    const entry = await this.ensure(userId, llm)
    if (!entry.seen.has(sessionId)) {
      try {
        await entry.harness.resumeSession(sessionId)
      } catch (error) {
        // Not persisted yet (mint-only id) or its log is gone: the next
        // message creates the session instead.
        if (!(await this.persistedSessionDirs(userId, sessionId)).length) {
          throw new EngineError('SESSION_NOT_FOUND', 'no persisted session with this id', 404)
        }
        this.log(`resume failed user=${entry.key} session=${sessionId}:`, error?.message)
      }
      entry.seen.add(sessionId)
    }
    this.status.set(sessionId, { state: 'idle' })
    return { sessionId }
  }

  /**
   * Send one message and settle when the session next becomes idle.
   * @param {string} userId
   * @param {string} sessionId
   * @param {string} input
   * @param {object} [options]
   * @param {object} [options.llm] - per-user relay override.
   * @param {(notification: object) => void} [options.onNotification] - wire events.
   * @returns {Promise<{ sessionId: string, finalResponse: string }>}
   */
  async sendMessage(userId, sessionId, input, options = {}) {
    const entry = await this.ensure(userId, options.llm)
    this.ownerCheck(entry, sessionId)
    if (entry.busy) throw new EngineError('BUSY', 'this user already has a turn in flight', 429)

    if (!entry.seen.has(sessionId)) {
      try {
        await entry.harness.resumeSession(sessionId)
      } catch {
        // Nothing persisted yet: run() creates the session.
      }
      entry.seen.add(sessionId)
    }

    entry.busy = true
    entry.lastUsed = Date.now()
    entry.cancelled = false
    this.status.set(sessionId, { state: 'running', startedAt: Date.now() })

    const track = (notification) => {
      if (notification?.method === 'session.status'
        && notification.params?.sessionId === sessionId) {
        const state = notification.params.status === 'running' ? 'running' : 'idle'
        const prev = this.status.get(sessionId) ?? {}
        this.status.set(sessionId, { ...prev, state })
      }
      options.onNotification?.(notification)
    }

    try {
      const result = await entry.harness.run(input, {
        sessionId,
        onNotification: options.onNotification ? track : undefined,
      })
      // HarnessEngine.run() resolves for every turn that reaches idle, even
      // when the model call failed: finalResponse is then ''. Surface the
      // failure carried by turn/end so callers never mistake it for an empty
      // model reply.
      const failure = turnFailure(result.events)
      if (failure) {
        if (entry.cancelled) throw new EngineError('CANCELLED', 'turn cancelled by request', 499)
        throw new EngineError(failure.code, failure.message, failure.status)
      }
      this.status.set(sessionId, { state: 'idle', lastUsedAt: Date.now() })
      return { sessionId, finalResponse: result.finalResponse }
    } catch (error) {
      if (entry.cancelled) {
        this.status.set(sessionId, { state: 'idle', cancelled: true, lastUsedAt: Date.now() })
        throw new EngineError('CANCELLED', 'turn cancelled by request', 499)
      }
      this.status.set(sessionId, {
        state: 'error',
        lastError: String(error?.message ?? error),
        lastUsedAt: Date.now(),
      })
      throw error
    } finally {
      entry.busy = false
      entry.lastUsed = Date.now()
    }
  }

  /**
   * Interrupt whatever this user's runtime is doing. The engine has no cancel
   * RPC, so the user's child process is retired; the session log is durable,
   * and the next message or resume continues from it.
   * @param {string} userId
   * @returns {Promise<{ cancelled: boolean }>}
   */
  async cancelTurn(userId) {
    const entry = this.pool.get(userKey(userId))
    if (!entry) return { cancelled: false }
    entry.cancelled = true
    await this.evict(entry)
    return { cancelled: true }
  }

  /**
   * Forget a session: retire the user's process and delete the persisted log
   * directory for that id.
   * @param {string} userId
   * @param {string} sessionId
   * @returns {Promise<{ deleted: boolean }>}
   */
  async destroySession(userId, sessionId) {
    const key = userKey(userId)
    if (!this.ownsSession(key, sessionId)) {
      throw new EngineError('SESSION_FORBIDDEN', 'sessionId does not belong to this user', 403)
    }
    const entry = this.pool.get(key)
    if (entry) await this.evict(entry)
    const dirs = await this.persistedSessionDirs(userId, sessionId)
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
    this.status.delete(sessionId)
    return { deleted: true }
  }

  /**
   * Report the session's run state without touching the engine.
   * @param {string} userId
   * @param {string} sessionId
   * @returns {Promise<{ sessionId: string, state: string, loaded: boolean, model: string, lastError?: string }>}
   */
  async sessionStatus(userId, sessionId) {
    const key = userKey(userId)
    if (!this.ownsSession(key, sessionId)) {
      throw new EngineError('SESSION_FORBIDDEN', 'sessionId does not belong to this user', 403)
    }
    const entry = this.pool.get(key)
    const loaded = entry ? entry.seen.has(sessionId) : false
    const persisted = (await this.persistedSessionDirs(userId, sessionId)).length > 0
    if (!loaded && !persisted) {
      throw new EngineError('SESSION_NOT_FOUND', 'no such session', 404)
    }
    const st = this.status.get(sessionId) ?? { state: 'idle' }
    return {
      sessionId,
      state: st.state,
      loaded,
      model: entry?.llm?.model ?? this.options.model,
      ...(st.lastError === undefined ? {} : { lastError: st.lastError }),
      ...(st.startedAt === undefined ? {} : { startedAt: st.startedAt }),
    }
  }

  /** @returns {Promise<void>} */
  async closeAll() {
    this.closing = true
    clearInterval(this.reaper)
    await Promise.allSettled([...this.pool.values()].map((entry) => this.evict(entry)))
  }

  // ---- internals ----------------------------------------------------------

  ownsSession(key, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new EngineError('BAD_SESSION_ID', 'sessionId is required', 400)
    }
    const match = SESSION_ID.exec(sessionId)
    if (!match) throw new EngineError('BAD_SESSION_ID', 'malformed sessionId', 400)
    return match[1] === key
  }

  ownerCheck(entry, sessionId) {
    if (!this.ownsSession(entry.key, sessionId)) {
      throw new EngineError('SESSION_FORBIDDEN', 'sessionId does not belong to this user', 403)
    }
  }

  async persistedSessionDirs(userId, sessionId) {
    const root = path.join(this.options.dataDir, 'sessions', userKey(userId))
    let groups
    try {
      groups = await readdir(root, { withFileTypes: true })
    } catch {
      return []
    }
    const hits = []
    for (const group of groups) {
      if (!group.isDirectory()) continue
      const dir = path.join(root, group.name, sessionId)
      try {
        await access(dir, fsConstants.F_OK)
        hits.push(dir)
      } catch {}
    }
    return hits
  }

  /** Resolve (or spawn) the user's runtime, retiring it if its relay config changed. */
  async ensure(userId, llm, sessionId) {
    if (this.closing) throw new EngineError('SHUTTING_DOWN', 'runtime is shutting down', 503)
    const key = userKey(userId)
    const sig = llm ? llmSignature(llm) : ''
    const existing = this.pool.get(key)
    if (existing) {
      // A later turn may omit llm to inherit the relay chosen at create time.
      if (llm && existing.llmSig !== sig) {
        if (existing.busy) {
          throw new EngineError(
            'BUSY',
            'the relay configuration changed while a turn is in flight; retry after it finishes or cancel it',
            429,
          )
        }
        await this.evict(existing)
      } else {
        existing.lastUsed = Date.now()
        return existing
      }
    }
    if (this.totalProcesses >= this.options.maxProcesses) {
      const victim = [...this.pool.values()]
        .filter((entry) => !entry.busy)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0]
      if (!victim) throw new EngineError('CAPACITY', 'too many active users, retry later', 429)
      await this.evict(victim)
    }
    return this.spawnEntry(userId, llm)
  }

  async spawnEntry(userId, llm) {
    const key = userKey(userId)
    const workspace = path.join(this.options.dataDir, 'workspaces', key)
    const sessions = path.join(this.options.dataDir, 'sessions', key)
    await mkdir(workspace, { recursive: true })
    await mkdir(sessions, { recursive: true })

    const harness = new this.DeepSeekHarness(this.harnessOptions(workspace, sessions, llm))
    const entry = {
      key,
      userId,
      harness,
      workspace,
      sessions,
      lastUsed: Date.now(),
      busy: false,
      cancelled: false,
      llm: llm ?? null,
      llmSig: llm ? llmSignature(llm) : '',
      seen: new Set(),
    }
    this.pool.set(key, entry)
    this.totalProcesses += 1
    this.log(`spawn user=${key} model=${llm ? llm.model : this.options.model} processes=${this.totalProcesses}`)
    return entry
  }

  async evict(entry) {
    if (!this.pool.delete(entry.key)) return
    this.totalProcesses -= 1
    this.log(`reap user=${entry.key} processes=${this.totalProcesses}`)
    try {
      await entry.harness.close()
    } catch (error) {
      this.log(`reap failed user=${entry.key}`, error?.message)
    }
  }

  harnessOptions(workspace, sessions, llm) {
    const { profile, patches, dshHome, provider, model, maxTokens, initTimeoutMs } = this.options
    const env = {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_SESSION_ROOT: sessions,
      DSH_CWD: workspace,
      NODE_NO_WARNINGS: '1',
    }
    // A per-user relay (from the web client) overrides the server-level LLM_*
    // env for this child only; runtime.patch.yml reads these variables.
    if (llm) {
      env.LLM_BASE_URL = llm.baseUrl
      env.LLM_API_KEY = llm.apiKey
      env.LLM_MODEL = llm.model
      if (llm.contextWindow !== undefined) env.LLM_CONTEXT_WINDOW = String(llm.contextWindow)
      if (llm.maxOutput !== undefined) env.LLM_MAX_OUTPUT = String(llm.maxOutput)
      if (llm.thinkingFormat) env.LLM_THINKING_FORMAT = llm.thinkingFormat
    }
    if (this.dockerMode) {
      Object.assign(env, this.dockerEnv(path.basename(workspace)))
      // Inside a per-user container the wall is the container: only this
      // user's workspace/sessions and the shared home are mounted. The
      // in-process fence would otherwise fail closed on a multi-tenant host.
      if (this.options.enginePermissionMode && process.env.DSH_PERMISSION_MODE === undefined) {
        env.DSH_PERMISSION_MODE = this.options.enginePermissionMode
      }
    }
    return {
      dshBin: this.launchBin(),
      profile,
      patches,
      dshHome,
      processCwd: workspace,
      cwd: workspace,
      provider,
      model: llm ? llm.model : model,
      initializeTimeoutMs: initTimeoutMs,
      ...(maxTokens === undefined ? {} : { maxTokens }),
      env,
    }
  }

  /** The bin the SDK client spawns: local CLI, or the docker stdio bridge. */
  launchBin() {
    return this.dockerMode ? DOCKER_SHIM : this.options.cliBin
  }

  /** DSRT_* variables docker-bin needs; `scope` names one user's container. */
  dockerEnv(scope) {
    const { cliBin, dataDir, dshHome, engineImage, engineNetwork, engineInnerBin, hostData, hostDshHome, hostProject, hostRuntime } = this.options
    return {
      DSRT_ENGINE_IMAGE: engineImage ?? 'dsrt:local',
      DSRT_ENGINE_NETWORK: engineNetwork ?? '',
      DSRT_INNER_BIN: engineInnerBin ?? '/app/repo/apps/cli/lib/bin.js',
      DSRT_PROJECT: path.resolve(this.options.projectRoot ?? path.join(dataDir, '..', '..')),
      DSRT_DATA_ROOT: dataDir,
      DSRT_DSH_HOME: dshHome,
      ...(hostData ? { DSRT_HOST_DATA: hostData } : {}),
      ...(hostDshHome ? { DSRT_HOST_DSH_HOME: hostDshHome } : {}),
      ...(hostProject ? { DSRT_HOST_PROJECT: hostProject } : {}),
      ...(hostRuntime ? { DSRT_HOST_RUNTIME: hostRuntime } : {}),
      ...(scope ? { DSRT_ENGINE_NAME: `dsrt-engine-${scope}` } : {}),
    }
  }
}

export function llmSignature(llm) {
  if (!llm) return ''
  return JSON.stringify([
    llm.baseUrl, llm.apiKey, llm.model,
    llm.contextWindow ?? null, llm.maxOutput ?? null, llm.thinkingFormat ?? null,
  ])
}

/**
 * Read the failure carried by the last turn/end event. The SDK settles a run
 * as "idle" regardless of the turn outcome, so provider/auth failures only
 * exist here as an event payload.
 * @param {Array<{ type?: string, data?: any }> | undefined} events
 * @returns {{ code: string, message: string, status: number } | null}
 */
export function turnFailure(events) {
  if (!Array.isArray(events)) return null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'turn/end') continue
    const reason = event.data?.reason
    if (reason?.kind === 'error') {
      const detail = reason.error ?? {}
      return {
        code: detail.code ?? 'UPSTREAM_ERROR',
        message: String(detail.message ?? 'model request failed'),
        // A provider 4xx/5xx is a gateway failure for our own callers.
        status: 502,
      }
    }
    if (reason?.kind === 'aborted') return {
      code: 'ABORTED',
      message: `turn aborted (${reason.reason?.kind ?? 'unknown'})`,
      status: 409,
    }
    return null
  }
  return null
}
