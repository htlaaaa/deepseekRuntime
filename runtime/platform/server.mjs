import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.mjs'
import { openDatabase } from './store/db.mjs'
import { ControlStore } from './store/store.mjs'
import { CredentialCipher } from './lib/crypto.mjs'
import { errorBody, PlatformError } from './lib/errors.mjs'
import { readJsonBody, readRawBody, sendJson, openSse } from './lib/http.mjs'
import { newId, nowIso } from './lib/ids.mjs'
import { openapiDocument } from './lib/openapi.mjs'
import { authenticate, bearerToken } from './control/auth.mjs'
import {
  CredentialManager,
  ModelManager,
  SkillManager,
  McpManager,
  WorkspaceManager,
  SandboxManager,
} from './control/resources.mjs'
import { ProfileManager, AgentManager } from './control/agents.mjs'
import { UserManager } from './control/users.mjs'
import { ApiKeyManager } from './control/api-keys.mjs'
import { OpenAICompat } from './control/openai-compat.mjs'
import { storageInfo, exportBackup } from './control/backup.mjs'
import { WorkerManager } from './control/workers.mjs'
import { EventManager, RuntimeService } from './control/runtime.mjs'
import { HarnessAdapter } from './engine/harness-adapter.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * Local web console served at `/`. The page shares the origin with /v1, so the
 * platform token and tenant context are baked in at startup. This is a
 * developer convenience: do not expose the port publicly with a token injected.
 */
function forceParam(url) {
  return ['1', 'true', 'yes'].includes(String(url.searchParams.get('force') || '').toLowerCase())
}

/**
 * Browser access is opt-in through PLATFORM_CORS_ORIGINS (comma separated,
 * `*` for any origin). Preflight requests are answered before auth because the
 * browser never sends credentials on them.
 */
function applyCors(req, res, config) {
  const origins = config.corsOrigins || []
  if (!origins.length) return false
  const origin = req.headers.origin
  const wildcard = origins.includes('*')
  if (origin) {
    if (wildcard || origins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'Origin')
      res.setHeader('access-control-expose-headers', 'x-request-id, x-run-id, x-session-id')
    }
  } else if (wildcard) {
    res.setHeader('access-control-allow-origin', '*')
  }
  if (req.method !== 'OPTIONS') return false
  res.writeHead(204, {
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-request-id, x-run-id, x-tenant-id, x-application-id, x-principal-id',
    'access-control-max-age': '600',
  })
  res.end()
  return true
}

function loadConsole(config) {
  const template = readFileSync(path.join(HERE, 'web', 'index.html'), 'utf8')
  const bootstrap = {
    service: config.serviceName,
    version: config.version,
  }
  const json = JSON.stringify(bootstrap).replace(/</g, '\\u003c')
  return template
    .replace('/* WORKSPACE_CSS */', () => readFileSync(path.join(HERE, 'web', 'workspace.css'), 'utf8'))
    .replace('/* WORKSPACE_JS */', () => readFileSync(path.join(HERE, 'web', 'workspace.js'), 'utf8'))
    .replace('<!--RUNTIME_BOOTSTRAP-->', `<script>window.__RUNTIME__=${json}</script>`)
}

/**
 * If the operator exported LLM_* environment variables, seed one model for the
 * console's tenant so a fresh console can chat immediately. The key is stored
 * through the credential manager (encrypted at rest) and never echoed.
 */
async function seedEnvModel({ store, credentials, models, config, log }) {
  const fallback = config.defaultModel
  if (!fallback?.apiKey) return
  const ctx = {
    tenant_id: config.uiTenantId,
    application_id: config.uiApplicationId,
    principal_id: config.uiPrincipalId,
  }
  const now = nowIso()
  store.ensureTenant(ctx.tenant_id, ctx.tenant_id, now)
  store.ensureApplication(ctx.tenant_id, ctx.application_id, ctx.application_id, now)
  store.ensurePrincipal(ctx.tenant_id, ctx.principal_id, ctx.application_id, ctx.principal_id, now)
  let credential = store.listCredentials(ctx.tenant_id).find((item) => item.name === 'env-llm-key')
  if (!credential) {
    credential = credentials.create(ctx, {
      name: 'env-llm-key',
      kind: 'api_key',
      value: fallback.apiKey,
      metadata: { source: 'LLM_API_KEY environment variable' },
    })
  }
  const existing = store.listModels(ctx.tenant_id).find((item) => item.name === 'env-default')
  if (!existing) {
    models.create(ctx, {
      name: 'env-default',
      vendor: 'env',
      model: fallback.model,
      base_url: fallback.baseUrl,
      api: fallback.api,
      credential_id: credential.id,
      context_window: fallback.contextWindow,
      max_output: fallback.maxOutput,
    })
    log(`seeded model env-default (${fallback.model}) for tenant ${ctx.tenant_id}`)
  }
}

/**
 * First-run account. The console has no anonymous access, so a fresh database
 * gets one admin account bound to the console tenant (which may already hold
 * resources created before user accounts existed).
 */
function seedAdminUser({ store, users, config, log }) {
  if (store.listUsers().length) return
  const username = process.env.PLATFORM_ADMIN_USERNAME || 'admin'
  const password = process.env.PLATFORM_ADMIN_PASSWORD || 'admin123'
  users.create(
    { via: 'platform', tenant_id: config.uiTenantId, application_id: config.uiApplicationId, principal_id: 'system' },
    {
      username,
      password,
      display_name: '管理员',
      tenant_id: config.uiTenantId,
      application_id: config.uiApplicationId,
    },
  )
  log(`seeded console user "${username}" on tenant ${config.uiTenantId}; set PLATFORM_ADMIN_PASSWORD to change the default password`)
}

export async function createPlatform(config = loadConfig()) {
  const log = (...args) => console.error('[platform]', ...args)
  const db = openDatabase(config.dbFile)
  const store = new ControlStore(db)
  const cipher = new CredentialCipher({ dataDir: config.dataDir, key: config.encryptionKey })
  const credentials = new CredentialManager({ store, cipher, config })
  const users = new UserManager({ store, config })
  const apiKeys = new ApiKeyManager({ store })
  const models = new ModelManager({ store, credentials, config })
  const skills = new SkillManager({ store, config })
  const mcp = new McpManager({ store, credentials })
  const workspaces = new WorkspaceManager({ store, config })
  const sandboxes = new SandboxManager({ store })
  const workers = new WorkerManager({ store, config })
  const adapter = new HarnessAdapter({ config, store, credentials, workers, log })
  await adapter.initialize()
  try {
    await seedEnvModel({ store, credentials, models, config, log })
  } catch (error) {
    log(`env model seeding skipped: ${error?.message ?? error}`)
  }
  try {
    seedAdminUser({ store, users, config, log })
  } catch (error) {
    log(`admin user seeding skipped: ${error?.message ?? error}`)
  }
  const profiles = new ProfileManager({ store, config, skills })
  const agents = new AgentManager({ store, config, profiles, skills, workspaces, adapter })
  const events = new EventManager({ store })
  const service = new RuntimeService({ store, config, profiles, agents, workspaces, adapter, workers, events, log })
  const compat = new OpenAICompat({ store, models, service, log })
  const interrupted = store.failInterruptedRuns(nowIso())
  if (interrupted) log(`marked ${interrupted} interrupted run(s) as FAILED`)

  const resources = { credentials, users, apiKeys, models, skills, mcp, workspaces, sandboxes }

  let consoleHtml = ''
  try {
    consoleHtml = loadConsole(config)
  } catch (error) {
    log(`web console unavailable: ${error?.message ?? error}`)
  }

  async function route(req, res) {
    const url = new URL(req.url || '/', 'http://runtime.local')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const method = req.method || 'GET'

    // 每个响应都带 request id，外部调用可以拿它对着日志排查问题。
    const requestId = String(req.headers['x-request-id'] || '').trim().slice(0, 120) || newId('req')
    res.setHeader('x-request-id', requestId)
    if (applyCors(req, res, config)) return

    if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
      if (!consoleHtml) throw new PlatformError('UI_UNAVAILABLE', 'web console is not available', 404)
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(consoleHtml),
      })
      return res.end(consoleHtml)
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204)
      return res.end()
    }
    if (pathname === '/healthz' && method === 'GET') {
      return sendJson(res, 200, await service.health())
    }
    if (!pathname.startsWith('/v1')) {
      throw new PlatformError('NOT_FOUND', 'route not found', 404)
    }
    if (pathname === '/v1/openapi.json' && method === 'GET') {
      return sendJson(res, 200, openapiDocument(config))
    }
    if (pathname === '/v1/auth/login' && method === 'POST') {
      return sendJson(res, 200, users.login(await readJsonBody(req)))
    }
    const ctx = authenticate(req, { config, store, users, apiKeys })
    const parts = pathname.split('/').filter(Boolean).slice(1)
    if (!parts.length) throw new PlatformError('NOT_FOUND', 'route not found', 404)
    const [collection, id, sub, subId] = parts
    // The skill archive endpoint consumes the raw request stream itself.
    const rawUpload = collection === 'skills' && id === 'upload' && method === 'POST'
    const body = !rawUpload && ['POST', 'PUT', 'PATCH'].includes(method) ? await readJsonBody(req) : {}

    if (collection === 'auth') {
      if (id === 'me' && method === 'GET') {
        return sendJson(res, 200, {
          user: ctx.user ?? { id: ctx.principal_id, username: ctx.principal_id, display_name: ctx.principal_id },
          context: { tenant_id: ctx.tenant_id, application_id: ctx.application_id, principal_id: ctx.principal_id },
          via: ctx.via ?? 'platform',
        })
      }
      if (id === 'logout' && method === 'POST') {
        return sendJson(res, 200, users.logout(bearerToken(req)))
      }
    }
    if (collection === 'users') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: users.list() })
        if (method === 'POST') return sendJson(res, 201, users.create(ctx, body))
      } else if (!sub && method === 'GET') {
        return sendJson(res, 200, users.get(id))
      }
    }

    if (collection === 'api-keys') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: apiKeys.list(ctx) })
        if (method === 'POST') return sendJson(res, 201, apiKeys.create(ctx, body))
      } else if (!sub && method === 'DELETE') {
        return sendJson(res, 200, apiKeys.revoke(ctx, id))
      }
    }
    if (collection === 'chat' && id === 'completions' && !sub && method === 'POST') {
      // OpenAI-compatible entry point: any OpenAI SDK can point its base_url
      // here and keep using chat.completions. Streaming writes the SSE itself.
      const payload = await compat.handle(ctx, body, { res, stream: body.stream === true, openSse })
      return payload === undefined ? undefined : sendJson(res, 200, payload)
    }

    if (collection === 'credentials') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: credentials.list(ctx) })
        if (method === 'POST') return sendJson(res, 201, credentials.create(ctx, body))
      } else if (!sub) {
        if (method === 'GET') return sendJson(res, 200, credentials.get(ctx, id))
        if (method === 'PATCH' || method === 'PUT') return sendJson(res, 200, credentials.update(ctx, id, body))
        if (method === 'DELETE') return sendJson(res, 200, credentials.delete(ctx, id, { force: forceParam(url) }))
      }
    }
    if (collection === 'models') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: models.list(ctx) })
        if (method === 'POST') return sendJson(res, 201, models.create(ctx, body))
      } else if (id === 'test' && !sub && method === 'POST') {
        // Probe exactly what the console form currently holds; nothing is saved.
        return sendJson(res, 200, await models.probeDraft(ctx, body))
      } else if (!sub) {
        if (method === 'GET') return sendJson(res, 200, models.get(ctx, id))
        if (method === 'PATCH' || method === 'PUT') return sendJson(res, 200, models.update(ctx, id, body))
        if (method === 'DELETE') return sendJson(res, 200, models.delete(ctx, id, { force: forceParam(url) }))
      } else if (sub === 'test' && method === 'POST') {
        return sendJson(res, 200, await models.test(ctx, id))
      }
    }
    if (collection === 'skills') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: skills.list(ctx) })
        if (method === 'POST') return sendJson(res, 201, await skills.register(ctx, body))
      } else if (id === 'upload' && !sub && method === 'POST') {
        const archive = await readRawBody(req, { limit: 16 * 1024 * 1024 })
        const created = await skills.registerArchive(ctx, {
          archive,
          name: url.searchParams.get('name') ?? undefined,
          version: url.searchParams.get('version') ?? undefined,
          description: url.searchParams.get('description') ?? undefined,
        })
        return sendJson(res, 201, created)
      } else if (!sub) {
        if (method === 'GET') return sendJson(res, 200, skills.get(ctx, id))
        if (method === 'PATCH' || method === 'PUT') return sendJson(res, 200, skills.update(ctx, id, body))
        if (method === 'DELETE') return sendJson(res, 200, skills.delete(ctx, id, { force: forceParam(url) }))
      }
    }
    if (collection === 'mcp-servers') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: mcp.list(ctx) })
        if (method === 'POST') return sendJson(res, 201, mcp.create(ctx, body))
      } else if (!sub) {
        if (method === 'GET') return sendJson(res, 200, mcp.get(ctx, id))
        if (method === 'PATCH' || method === 'PUT') return sendJson(res, 200, mcp.update(ctx, id, body))
        if (method === 'DELETE') return sendJson(res, 200, mcp.delete(ctx, id, { force: forceParam(url) }))
      } else if (sub === 'discover' && method === 'POST') {
        return sendJson(res, 200, await mcp.discover(ctx, id))
      } else if (sub === 'tools' && method === 'PATCH') {
        return sendJson(res, 200, mcp.updateTools(ctx, id, body))
      }
    }
    if (collection === 'agent-profiles') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: profiles.list(ctx) })
        if (method === 'POST') return sendJson(res, 201, await profiles.create(ctx, body))
      } else if (!sub) {
        if (method === 'GET') return sendJson(res, 200, profiles.get(ctx, id))
        if (method === 'PUT') return sendJson(res, 200, await profiles.update(ctx, id, body))
        if (method === 'DELETE') return sendJson(res, 200, profiles.delete(ctx, id))
      } else if (sub === 'versions' && subId && method === 'GET') {
        return sendJson(res, 200, profiles.getVersion(ctx, id, subId))
      }
    }
    if (collection === 'agents') {
      if (!id) {
        if (method === 'GET') return sendJson(res, 200, { items: agents.list(ctx) })
        if (method === 'POST') return sendJson(res, 201, await agents.create(ctx, body))
      } else if (!sub) {
        if (method === 'GET') return sendJson(res, 200, agents.get(ctx, id))
        if (method === 'DELETE') return sendJson(res, 200, await service.deleteAgent(ctx, id))
      }
    }
    if (collection === 'sessions') {
      if (!id) {
        if (method === 'GET') {
          return sendJson(res, 200, { items: service.listSessions(ctx, { agent_id: url.searchParams.get('agent_id') || undefined }) })
        }
        if (method === 'POST') return sendJson(res, 201, await service.createSession(ctx, body))
      } else if (!sub) {
        if (method === 'GET') return sendJson(res, 200, service.getSession(ctx, id))
        if (method === 'DELETE') return sendJson(res, 200, await service.deleteSession(ctx, id))
      } else if (sub === 'messages' && !subId) {
        if (method === 'GET') return sendJson(res, 200, await service.listMessages(ctx, id))
        if (method === 'POST') return handlePostMessage(req, res, ctx, id, body, url)
      } else if (sub === 'cancel' && method === 'POST' && !subId) {
        return sendJson(res, 200, await service.cancelSessionActiveRun(ctx, id))
      } else if (sub === 'close' && method === 'POST' && !subId) {
        return sendJson(res, 200, await service.closeSession(ctx, id))
      } else if (sub === 'resume' && method === 'POST' && !subId) {
        return sendJson(res, 200, await service.resumeSession(ctx, id))
      }
    }
    if (collection === 'runs') {
      if (id && !sub && method === 'GET') return sendJson(res, 200, service.getRun(ctx, id))
      if (id && sub === 'events' && !subId && method === 'GET') {
        const after = Number(url.searchParams.get('after_seq') || 0)
        return sendJson(res, 200, { items: service.listRunEvents(ctx, id, after) })
      }
      if (id && sub === 'cancel' && method === 'POST') {
        return sendJson(res, 200, await service.cancelRunById(ctx, id))
      }
    }
    if (collection === 'workspaces') {
      if (!id && method === 'GET') return sendJson(res, 200, { items: workspaces.list(ctx) })
      if (id && !sub && method === 'GET') return sendJson(res, 200, workspaces.get(ctx, id))
      if (id && !sub && method === 'DELETE') return sendJson(res, 200, await workspaces.delete(ctx, id))
    }
    if (collection === 'sandboxes' && method === 'GET' && !id) {
      return sendJson(res, 200, { items: sandboxes.list(ctx) })
    }
    if (collection === 'workers') {
      if (!id && method === 'GET') return sendJson(res, 200, { items: workers.list(ctx) })
      if (id && !sub && method === 'GET') return sendJson(res, 200, workers.get(ctx, id))
    }
    if (collection === 'usage' && method === 'GET' && !id) {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100)))
      return sendJson(res, 200, { items: store.listUsage(ctx.tenant_id, limit) })
    }
    if (collection === 'system' && id === 'storage' && !sub && method === 'GET') {
      return sendJson(res, 200, storageInfo({ store, config, ctx }))
    }
    if (collection === 'backup' && id === 'export' && !sub && method === 'GET') {
      const bundle = exportBackup({ store, config, ctx })
      const payload = JSON.stringify(bundle, null, 2)
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="runtime-backup-${String(bundle.exported_at).replace(/[:.]/g, '-')}.json"`,
        'content-length': Buffer.byteLength(payload),
      })
      return res.end(payload)
    }
    throw new PlatformError('NOT_FOUND', 'route not found', 404)
  }

  function handlePostMessage(req, res, ctx, sessionId, body, url) {
    const wantsStream = !(
      body.stream === false
      || url.searchParams.get('stream') === '0'
      || url.searchParams.get('stream') === 'false'
    )
    // Validation and run creation happen before SSE headers so busy/closed/
    // validation errors still return normal JSON HTTP errors.
    return (async () => {
      const { run_id, run, events, done } = await service.beginMessage(ctx, sessionId, body)
      if (!wantsStream) {
        const collected = []
        for await (const event of events) collected.push(event)
        const finalRun = await done
        return sendJson(res, 200, {
          run_id,
          status: finalRun.status,
          output: finalRun.output,
          usage: finalRun.usage,
          tool_calls: finalRun.tool_calls,
          error: finalRun.error,
          model: finalRun.model,
          run: finalRun,
          events: collected,
        })
      }
      const sse = openSse(res, { 'x-run-id': run_id, 'x-session-id': sessionId })
      try {
        for await (const event of events) sse.write(event)
      } catch (error) {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`event: error\ndata: ${JSON.stringify(errorBody(error).body)}\n\n`)
        }
      } finally {
        sse.close()
      }
    })()
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      const { status, body } = errorBody(error)
      if (status >= 500) log(`request failed ${req.method} ${req.url}:`, error?.stack ?? error)
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      const requestId = res.getHeader('x-request-id')
      if (requestId) body.error.request_id = requestId
      sendJson(res, status, body)
    })
  })

  async function close() {
    await service.close()
    try {
      db.close()
    } catch {}
  }

  return { server, service, config, store, resources, adapter, close }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const config = loadConfig()
  if (!config.token && process.env.PLATFORM_LOCAL_SESSION === '1') config.token = randomUUID()
  const platform = await createPlatform(config)
  platform.server.listen(config.port, config.bind, () => {
    if (process.platform === 'win32' && process.env.RUNTIME_OPEN_BROWSER === '1') {
      const url = 'http://127.0.0.1:' + platform.server.address().port + '/'
      const opener = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true, stdio: 'ignore' })
      opener.on('error', () => console.error('Open ' + url + ' in your browser'))
      opener.unref()
    }
    console.error(`[platform] listening on http://${config.bind}:${config.port} (data=${config.dataDir})`)
  })
  const shutdown = async (signal) => {
    console.error(`[platform] ${signal} received, shutting down`)
    try {
      await platform.close()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', () => { void shutdown('SIGINT') })
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
}
