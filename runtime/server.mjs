#!/usr/bin/env node
/**
 * deepseekRuntime HTTP API.
 *
 * Exposes a versioned, engine-agnostic API over DeepSeek Harness. The engine
 * lives behind runtime/engine/adapter.mjs; this file only maps HTTP to it.
 *
 *   GET    /healthz
 *
 *   POST   /v1/sessions                     { llm? }            -> 201 { sessionId }
 *   GET    /v1/sessions                                          -> { sessions: [...] }
 *   GET    /v1/sessions/:id                                      -> { sessionId, state, loaded, model }
 *   GET    /v1/sessions/:id/history                              -> { sessionId, title, items: [...] }
 *   POST   /v1/sessions/:id/messages        { input, llm? }     -> { sessionId, finalResponse }
 *   POST   /v1/sessions/:id/messages/stream { input, llm? }     -> SSE
 *   POST   /v1/sessions/:id/cancel                               -> { cancelled }
 *   POST   /v1/sessions/:id/resume          { llm? }            -> { sessionId }
 *   DELETE /v1/sessions/:id                                      -> { deleted }
 *
 *   POST   /v1/runs         { input, sessionId?, llm? }          (legacy alias)
 *   POST   /v1/runs/stream  { input, sessionId?, llm? }          (legacy alias)
 *
 *   GET    /  /app.js  /styles.css  /favicon.svg                 (built-in web UI)
 *
 * Auth: `Authorization: Bearer $RUNTIME_TOKEN` (when RUNTIME_TOKEN is set)
 * plus `X-User-Id`, which the web backend sets after authenticating the
 * browser user. All paths and session ids derive from that id; no
 * caller-supplied cwd is accepted.
 *
 * SSE shapes:
 *   event: notification  data: <sdk notification>
 *   event: result        data: { sessionId, finalResponse }
 *   event: cancelled     data: { sessionId, message }
 *   event: error         data: { code, message }
 */

import http from 'node:http'
import path from 'node:path'
import { mkdir, readFile, access } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { HarnessEngine, EngineError } from './engine/adapter.mjs'
import { listUserSessions, readSessionHistory, SessionStoreError } from './engine/session-store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(HERE, '..')
const REPO = path.join(PROJECT, 'repo')
const CLI_BIN = path.join(REPO, 'apps', 'cli', 'lib', 'bin.js')
const SDK_CLIENT = path.join(REPO, 'packages', 'sdk', 'client', 'lib', 'index.js')
const PATCH_SRC = path.join(HERE, 'runtime.patch.yml')
const SHARED_SKILLS = path.join(HERE, 'shared-skills')
const WEB_DIR = path.join(HERE, 'web')
const WEB_CONTENT_TYPES = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'application/javascript; charset=utf-8',
  'styles.css': 'text/css; charset=utf-8',
  'favicon.svg': 'image/svg+xml',
}

try {
  process.loadEnvFile(path.join(HERE, '.env'))
} catch {}

const config = {
  port: Number(process.env.RUNTIME_PORT ?? 8787),
  bind: process.env.RUNTIME_BIND ?? '127.0.0.1',
  token: process.env.RUNTIME_TOKEN ?? '',
  profile: process.env.RUNTIME_PROFILE ?? 'sdk',
  provider: process.env.RUNTIME_PROVIDER ?? 'relay',
  model: process.env.LLM_MODEL || 'deepseek-chat',
  maxTokens: process.env.RUNTIME_MAX_OUTPUT_TOKENS ? Number(process.env.RUNTIME_MAX_OUTPUT_TOKENS) : undefined,
  maxProcesses: Number(process.env.RUNTIME_MAX_PROCESSES ?? 4),
  idleMs: Number(process.env.RUNTIME_IDLE_MS ?? 900_000),
  initTimeoutMs: Number(process.env.RUNTIME_INIT_TIMEOUT_MS ?? 90_000),
  maxInputBytes: Number(process.env.RUNTIME_MAX_INPUT_BYTES ?? 200_000),
  dshHome: path.resolve(process.env.DSH_HOME ?? path.join(HERE, 'dsh-home')),
  dataDir: path.resolve(process.env.RUNTIME_DATA_DIR ?? path.join(HERE, 'data')),
  // Engine placement: `local` runs one child per user; `docker` runs one
  // container per user through engine/docker-bin.mjs (needs docker.sock).
  engineMode: process.env.RUNTIME_ENGINE ?? 'local',
  engineImage: process.env.RUNTIME_ENGINE_IMAGE ?? 'dsrt:local',
  engineNetwork: process.env.RUNTIME_ENGINE_NETWORK ?? '',
  engineInnerBin: process.env.RUNTIME_ENGINE_INNER_BIN ?? '',
  enginePermissionMode: process.env.RUNTIME_ENGINE_PERMISSION_MODE ?? 'danger-full-access',
  // Host directories behind dataDir/dshHome: the docker daemon bind-mounts
  // them into engine containers, so they must be daemon-visible paths.
  hostData: process.env.RUNTIME_HOST_DATA ?? '',
  hostDshHome: process.env.RUNTIME_HOST_DSH_HOME ?? '',
  // Optional host checkout of the built repo (mounted read-only at the image
  // project path's /repo) — lets a stock node image act as the engine image.
  hostProject: process.env.RUNTIME_HOST_PROJECT ?? '',
  // Optional host runtime dir behind <project>/runtime (patch-file mounts).
  hostRuntime: process.env.RUNTIME_HOST_RUNTIME ?? '',
  // Extra patch overlays applied above runtime.patch.yml, in order
  // (path-delimited). Used for test overlays or the optional E2B swap.
  extraPatches: (process.env.RUNTIME_PATCHES ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((p) => path.resolve(HERE, p)),
}

const log = (...parts) => console.error(new Date().toISOString(), ...parts)
const startedAt = Date.now()

async function exists(file) {
  try {
    await access(file, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

// Open the built-in chat page in the default browser (opt-in, so headless
// deployments are unaffected).
function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
  } catch {}
}

const engine = new HarnessEngine({
  cliBin: CLI_BIN,
  sdkClient: SDK_CLIENT,
  profile: config.profile,
  patches: [PATCH_SRC, ...config.extraPatches],
  dshHome: config.dshHome,
  dataDir: config.dataDir,
  projectRoot: PROJECT,
  provider: config.provider,
  model: config.model,
  maxTokens: config.maxTokens,
  maxProcesses: config.maxProcesses,
  idleMs: config.idleMs,
  initTimeoutMs: config.initTimeoutMs,
  engineMode: config.engineMode,
  engineImage: config.engineImage,
  engineNetwork: config.engineNetwork,
  engineInnerBin: config.engineInnerBin || undefined,
  enginePermissionMode: config.enginePermissionMode,
  hostData: config.hostData || undefined,
  hostDshHome: config.hostDshHome || undefined,
  hostProject: config.hostProject || undefined,
  hostRuntime: config.hostRuntime || undefined,
  log,
})

async function ensureLayout() {
  if (!(await exists(CLI_BIN)) || !(await exists(SDK_CLIENT))) {
    throw new Error(
      `runtime is not built: missing ${CLI_BIN}\n` +
        `run the install/build steps first (see runtime/README.zh.md)`,
    )
  }
  await mkdir(config.dshHome, { recursive: true })
  await mkdir(path.join(config.dshHome, 'skills'), { recursive: true })
  await mkdir(path.join(config.dataDir, 'workspaces'), { recursive: true })
  await mkdir(path.join(config.dataDir, 'sessions'), { recursive: true })
  await mkdir(SHARED_SKILLS, { recursive: true })
  // Skills live in $DSH_HOME/skills (shared) and runtime/shared-skills by
  // default; operators can extend with DSH_SKILL_DIRS (JSON array) in .env.
  if (!process.env.DSH_SKILL_DIRS) process.env.DSH_SKILL_DIRS = JSON.stringify([SHARED_SKILLS])
}

// ---- HTTP helpers -----------------------------------------------------------

// The API is meant to be called by a backend or a browser page. Auth is a
// bearer header (never a cookie), so a permissive CORS policy is safe and lets
// any origin talk to the runtime directly.
function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-user-id',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-max-age': '86400',
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...corsHeaders(),
  })
  res.end(payload)
}

function sendText(res, status, text, contentType) {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...corsHeaders(),
  })
  res.end(text)
}

function fail(res, status, code, message) {
  sendJson(res, status, { error: { code, message } })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > config.maxInputBytes) {
        reject(Object.assign(new Error('request body too large'), { status: 413, code: 'TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const raw = await readBody(req)
  if (!raw.trim()) return {}
  let data
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw new EngineError('BAD_REQUEST', `body must be JSON: ${error.message}`, 400)
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new EngineError('BAD_REQUEST', 'body must be a JSON object', 400)
  }
  return data
}

function authenticate(req, res) {
  if (config.token) {
    const header = req.headers.authorization ?? ''
    if (header !== `Bearer ${config.token}`) {
      fail(res, 401, 'UNAUTHORIZED', 'missing or invalid bearer token')
      return null
    }
  }
  const userId = String(req.headers['x-user-id'] ?? '').trim()
  if (!userId) {
    fail(res, 400, 'MISSING_USER', 'X-User-Id header is required')
    return null
  }
  return userId
}

function positiveInt(value) {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : NaN
}

// Optional per-user relay override. When present, this user's runtime child
// is (re)spawned with these LLM_* values; when absent, the server env is used.
function parseLlm(raw) {
  if (raw === undefined || raw === null) return { llm: undefined }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'llm must be an object' }
  }
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : ''
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!/^https?:\/\//i.test(baseUrl)) return { error: 'llm.baseUrl must be an http(s) URL' }
  if (!apiKey) return { error: 'llm.apiKey is required' }
  const contextWindow = positiveInt(raw.contextWindow)
  const maxOutput = positiveInt(raw.maxOutput)
  if (Number.isNaN(contextWindow)) return { error: 'llm.contextWindow must be a positive integer' }
  if (Number.isNaN(maxOutput)) return { error: 'llm.maxOutput must be a positive integer' }
  return {
    llm: {
      baseUrl,
      apiKey,
      model: model || config.model,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxOutput === undefined ? {} : { maxOutput }),
      ...(typeof raw.thinkingFormat === 'string' && raw.thinkingFormat.trim()
        ? { thinkingFormat: raw.thinkingFormat.trim() }
        : {}),
    },
  }
}

function parseInput(data) {
  if (typeof data.input !== 'string' || !data.input.trim()) {
    return { error: 'input must be a non-empty string' }
  }
  if (data.input.length > config.maxInputBytes) return { error: 'input too large' }
  if (data.sessionId !== undefined && typeof data.sessionId !== 'string') {
    return { error: 'sessionId must be a string' }
  }
  const parsed = parseLlm(data.llm)
  if (parsed.error) return parsed
  return { input: data.input, sessionId: data.sessionId, llm: parsed.llm }
}

function sendEngineError(res, error) {
  if (error instanceof EngineError) return fail(res, error.status, error.code, error.message)
  if (error instanceof SessionStoreError) return fail(res, error.status, error.code, error.message)
  if (error?.status) return fail(res, error.status, error.code ?? 'BAD_REQUEST', String(error.message ?? error))
  log('request failed', error?.stack ?? error)
  return fail(res, 500, 'INTERNAL', String(error?.message ?? error))
}

// ---- Endpoints --------------------------------------------------------------

async function handleCreateSession(req, res, userId) {
  const data = await readJsonBody(req)
  const parsed = parseLlm(data.llm)
  if (parsed.error) return fail(res, 400, 'BAD_REQUEST', parsed.error)
  const { sessionId } = await engine.createSession(userId, parsed.llm)
  return sendJson(res, 201, { sessionId })
}

async function handleListSessions(res, userId) {
  const sessions = await listUserSessions(config.dataDir, userId)
  for (const session of sessions) {
    const status = engine.status.get(session.sessionId)
    session.state = status?.state ?? 'idle'
  }
  return sendJson(res, 200, { sessions })
}

async function handleSessionHistory(res, userId, sessionId) {
  const history = await readSessionHistory(config.dataDir, userId, sessionId)
  if (!history) return fail(res, 404, 'SESSION_NOT_FOUND', 'no persisted session with this id')
  return sendJson(res, 200, history)
}

async function handleSessionStatus(res, userId, sessionId) {
  const status = await engine.sessionStatus(userId, sessionId)
  return sendJson(res, 200, status)
}

async function handleResume(req, res, userId, sessionId) {
  const data = await readJsonBody(req)
  const parsed = parseLlm(data.llm)
  if (parsed.error) return fail(res, 400, 'BAD_REQUEST', parsed.error)
  const result = await engine.resumeSession(userId, sessionId, parsed.llm)
  return sendJson(res, 200, result)
}

async function handleCancel(res, userId) {
  const result = await engine.cancelTurn(userId)
  return sendJson(res, 200, result)
}

async function handleDeleteSession(res, userId, sessionId) {
  const result = await engine.destroySession(userId, sessionId)
  return sendJson(res, 200, result)
}

async function handleMessage(req, res, userId, sessionId, stream) {
  const data = await readJsonBody(req)
  const parsed = parseInput(data)
  if (parsed.error) return fail(res, 400, 'BAD_REQUEST', parsed.error)
  return runMessage(res, userId, sessionId, parsed.input, parsed.llm, stream)
}

// Shared by the session-scoped route and the legacy /v1/runs aliases.
async function runMessage(res, userId, sessionId, input, llm, stream) {
  let heartbeat
  if (stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...corsHeaders(),
    })
    res.write(': connected\n\n')
    heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n')
    }, 15_000)
  }

  const writeEvent = (event, data) => {
    if (!stream || res.writableEnded) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  try {
    const result = await engine.sendMessage(userId, sessionId, input, {
      llm,
      onNotification: stream ? (notification) => writeEvent('notification', notification) : undefined,
    })
    if (stream) {
      writeEvent('result', result)
      res.end()
    } else {
      sendJson(res, 200, result)
    }
  } catch (error) {
    if (error instanceof EngineError) {
      if (stream) {
        if (error.code === 'CANCELLED') writeEvent('cancelled', { sessionId, message: error.message })
        else writeEvent('error', { code: error.code, message: error.message })
        res.end()
        return
      }
      return fail(res, error.status, error.code, error.message)
    }
    log(`run failed user=${userId}`, error?.stack ?? error)
    if (stream) {
      writeEvent('error', { code: 'RUN_FAILED', message: String(error?.message ?? error) })
      res.end()
    } else {
      fail(res, 500, 'RUN_FAILED', String(error?.message ?? error))
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat)
  }
}

// Legacy: /v1/runs accepts an optional sessionId (mint one per new conversation).
async function handleRunLegacy(req, res, userId, stream) {
  const data = await readJsonBody(req)
  const parsed = parseInput(data)
  if (parsed.error) return fail(res, 400, 'BAD_REQUEST', parsed.error)
  let sessionId = parsed.sessionId
  if (!sessionId) {
    sessionId = (await engine.createSession(userId, parsed.llm)).sessionId
  }
  return runMessage(res, userId, sessionId, parsed.input, parsed.llm, stream)
}

const SESSION_ROUTE = /^\/v1\/sessions\/([^/]+?)(\/messages\/stream|\/messages|\/cancel|\/resume|\/history)?$/

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

    // CORS preflight.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders())
      return res.end()
    }

    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204, corsHeaders())
      return res.end()
    }

    // Built-in chat page and its static assets (same origin as the API).
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      try {
        return sendText(res, 200, await readFile(path.join(WEB_DIR, 'index.html'), 'utf8'), WEB_CONTENT_TYPES['index.html'])
      } catch {
        return fail(res, 500, 'NO_PAGE', 'web/index.html is missing')
      }
    }
    if (req.method === 'GET' && Object.hasOwn(WEB_CONTENT_TYPES, url.pathname.slice(1))) {
      const name = url.pathname.slice(1)
      if (name !== 'index.html') {
        try {
          return sendText(res, 200, await readFile(path.join(WEB_DIR, name), 'utf8'), WEB_CONTENT_TYPES[name])
        } catch {}
        return fail(res, 404, 'NOT_FOUND', 'no such asset')
      }
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        provider: config.provider,
        model: config.model,
        engine: config.engineMode,
        ...(config.engineMode === 'docker' ? { engineImage: config.engineImage } : {}),
        users: engine.pool.size,
        maxProcesses: config.maxProcesses,
        uptimeMs: Date.now() - startedAt,
      })
    }

    if (!url.pathname.startsWith('/v1/')) return fail(res, 404, 'NOT_FOUND', 'no such route')
    if (engine.closing) return fail(res, 503, 'SHUTTING_DOWN', 'runtime is shutting down')

    const userId = authenticate(req, res)
    if (!userId) return

    if (url.pathname === '/v1/sessions') {
      if (req.method === 'GET') return await handleListSessions(res, userId)
      if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'use GET or POST')
      return await handleCreateSession(req, res, userId)
    }

    if (url.pathname === '/v1/runs' || url.pathname === '/v1/runs/stream') {
      if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'use POST')
      return await handleRunLegacy(req, res, userId, url.pathname.endsWith('/stream'))
    }

    const match = SESSION_ROUTE.exec(url.pathname)
    if (!match) return fail(res, 404, 'NOT_FOUND', 'no such route')
    const sessionId = decodeURIComponent(match[1])
    const action = match[2] ?? ''
    if (!sessionId) return fail(res, 400, 'BAD_REQUEST', 'sessionId is required')

    if (action === '' && req.method === 'GET') {
      return await handleSessionStatus(res, userId, sessionId)
    }
    if (action === '/history' && req.method === 'GET') {
      return await handleSessionHistory(res, userId, sessionId)
    }
    if (action === '' && req.method === 'DELETE') {
      return await handleDeleteSession(res, userId, sessionId)
    }
    if (action === '/cancel' && req.method === 'POST') {
      return await handleCancel(res, userId)
    }
    if (action === '/resume' && req.method === 'POST') {
      return await handleResume(req, res, userId, sessionId)
    }
    if ((action === '/messages' || action === '/messages/stream') && req.method === 'POST') {
      return await handleMessage(req, res, userId, sessionId, action === '/messages/stream')
    }
    return fail(res, 405, 'METHOD_NOT_ALLOWED', 'unsupported method for this route')
  } catch (error) {
    if (!res.headersSent) sendEngineError(res, error)
    else res.end()
  }
})

async function main() {
  await ensureLayout()
  await engine.warmup()
  server.listen(config.port, config.bind, () => {
    log(`deepseekRuntime listening on http://${config.bind}:${config.port}`)
    log(`provider=${config.provider} model=${config.model} maxProcesses=${config.maxProcesses} engine=${config.engineMode}${config.engineMode === 'docker' ? ` image=${config.engineImage} network=${config.engineNetwork || '-'}` : ''} dshHome=${config.dshHome}`)
    const open = process.env.RUNTIME_OPEN_BROWSER
    if (open === '1' || open === 'true') {
      const target = `http://127.0.0.1:${config.port}/`
      log(`opening browser: ${target}`)
      openBrowser(target)
    }
  })
}

async function shutdown(signal) {
  if (engine.closing) return
  log(`${signal} received, shutting down`)
  server.close()
  await engine.closeAll()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))

main().catch((error) => {
  log('fatal:', error?.stack ?? error)
  process.exit(1)
})
