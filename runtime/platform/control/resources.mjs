import path from 'node:path'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { PlatformError } from '../lib/errors.mjs'
import { newId, nowIso, safeSegment } from '../lib/ids.mjs'
import { requireOwner } from './auth.mjs'
import { str } from '../store/store.mjs'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function requireString(value, field, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new PlatformError('VALIDATION_ERROR', `${field} must be a non-empty string`, 400, { field })
  }
  return value.trim()
}

function optionalObject(value, field) {
  if (value === undefined || value === null) return {}
  if (!isObject(value)) throw new PlatformError('VALIDATION_ERROR', `${field} must be an object`, 400, { field })
  return value
}

function extractSecretString(value) {
  if (typeof value === 'string') return value
  if (isObject(value)) {
    for (const key of ['api_key', 'apiKey', 'token', 'access_token', 'value', 'secret', 'key']) {
      if (typeof value[key] === 'string') return value[key]
    }
  }
  throw new PlatformError('INVALID_CREDENTIAL', 'credential value does not contain a usable secret string', 400)
}

export class CredentialManager {
  constructor({ store, cipher, config }) {
    this.store = store
    this.cipher = cipher
    this.config = config
  }

  create(ctx, body) {
    const name = requireString(body.name, 'name')
    const kind = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : 'api_key'
    if (body.value === undefined || body.value === null) {
      throw new PlatformError('VALIDATION_ERROR', 'value is required', 400, { field: 'value' })
    }
    const metadata = optionalObject(body.metadata, 'metadata')
    const now = nowIso()
    const secretEnc = this.cipher.encrypt(body.value)
    return this.store.insertCredential({
      id: newId('cred'),
      tenant_id: ctx.tenant_id,
      name,
      kind,
      metadata,
      secret_enc: secretEnc,
      created_at: now,
      updated_at: now,
    })
  }

  list(ctx) {
    return this.store.listCredentials(ctx.tenant_id)
  }

  get(ctx, id) {
    return requireOwner(this.store.getCredential(ctx.tenant_id, id), ctx, { code: 'CREDENTIAL_NOT_FOUND' })
  }

  delete(ctx, id) {
    this.get(ctx, id)
    const refs = this.store.findBindingsForResource(ctx.tenant_id, 'credential', id)
    if (refs.length) {
      throw new PlatformError('RESOURCE_IN_USE', 'credential is referenced by a model or MCP server', 409)
    }
    this.store.deleteCredential(ctx.tenant_id, id)
    return { deleted: true, id }
  }

  resolveSecret(tenantId, id) {
    const row = this.store.getCredentialRow(tenantId, id)
    if (!row) throw new PlatformError('CREDENTIAL_NOT_FOUND', `credential ${id} not found`, 404)
    try {
      return this.cipher.decrypt(row.secret_enc)
    } catch {
      throw new PlatformError('CREDENTIAL_DECRYPT_FAILED', `credential ${id} could not be decrypted`, 500)
    }
  }

  resolveString(tenantId, id) {
    return extractSecretString(this.resolveSecret(tenantId, id))
  }
}

export class ModelManager {
  constructor({ store, credentials, config }) {
    this.store = store
    this.credentials = credentials
    this.config = config ?? {}
  }

  create(ctx, body) {
    const name = requireString(body.name ?? body.model, 'name')
    const modelName = requireString(body.model, 'model')
    const baseUrl = requireString(body.base_url, 'base_url')
    const provider = typeof body.provider === 'string' && body.provider.trim()
      ? body.provider.trim()
      : (this.config.provider || 'relay')
    const api = typeof body.api === 'string' && body.api.trim() ? body.api.trim() : 'openai-completions'
    const credentialId = body.credential_id ? requireString(body.credential_id, 'credential_id') : null
    if (credentialId) {
      const cred = this.store.getCredential(ctx.tenant_id, credentialId)
      if (!cred) throw new PlatformError('VALIDATION_ERROR', 'credential_id does not exist in this tenant', 400, { field: 'credential_id' })
    }
    const positiveInt = (value, field) => {
      if (value === undefined || value === null) return null
      const num = Number(value)
      if (!Number.isInteger(num) || num <= 0) {
        throw new PlatformError('VALIDATION_ERROR', `${field} must be a positive integer`, 400, { field })
      }
      return num
    }
    const now = nowIso()
    this.store.ensureProvider(ctx.tenant_id, provider, api, baseUrl, now, newId('mdlp'))
    const created = this.store.insertModel({
      id: newId('mdl'),
      tenant_id: ctx.tenant_id,
      name,
      provider,
      model: modelName,
      base_url: baseUrl,
      api,
      credential_id: credentialId,
      context_window: positiveInt(body.context_window, 'context_window'),
      max_output: positiveInt(body.max_output, 'max_output'),
      parameters: optionalObject(body.parameters, 'parameters'),
      capabilities: optionalObject(body.capabilities, 'capabilities'),
      created_at: now,
      updated_at: now,
    })
    if (credentialId) {
      this.store.addBindings(ctx.tenant_id, 'model', created.id, 1, [
        { resource_type: 'credential', resource_id: credentialId },
      ], now)
    }
    return created
  }

  list(ctx) {
    return this.store.listModels(ctx.tenant_id)
  }

  get(ctx, id) {
    return requireOwner(this.store.getModel(ctx.tenant_id, id), ctx, { code: 'MODEL_NOT_FOUND' })
  }

  delete(ctx, id) {
    this.get(ctx, id)
    const refs = this.store.findBindingsForResource(ctx.tenant_id, 'model', id)
    if (refs.length) throw new PlatformError('RESOURCE_IN_USE', 'model is referenced by an agent profile', 409)
    this.store.deleteModel(ctx.tenant_id, id)
    return { deleted: true, id }
  }

  resolveForExecution(tenantId, modelRow) {
    if (!modelRow) throw new PlatformError('MODEL_NOT_FOUND', 'model not found', 404)
    let apiKey = ''
    if (modelRow.credential_id) {
      apiKey = this.credentials.resolveString(tenantId, modelRow.credential_id)
    }
    const params = modelRow.parameters || {}
    return {
      ref: modelRow.id,
      name: modelRow.name,
      provider: modelRow.provider,
      api: modelRow.api,
      model: modelRow.model,
      base_url: modelRow.base_url,
      api_key: apiKey,
      credential_id: modelRow.credential_id,
      context_window: modelRow.context_window ?? params.context_window ?? null,
      max_output: modelRow.max_output ?? params.max_output ?? null,
      thinking_format: params.thinking_format ?? params.thinkingFormat ?? null,
      parameters: params,
    }
  }
}

const FRONTMATTER = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/

function parseSkillMetadata(text) {
  const match = FRONTMATTER.exec(text)
  const frontmatter = {}
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
      if (!pair) continue
      let value = pair[2].trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      frontmatter[pair[1]] = value
    }
  }
  const body = match ? text.slice(match[0].length) : text
  const heading = /^#\s+(.+)$/m.exec(body)
  return {
    frontmatter,
    name: typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '',
    description: typeof frontmatter.description === 'string'
      ? frontmatter.description.trim()
      : (heading ? heading[1].trim() : ''),
  }
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/

export class SkillManager {
  constructor({ store }) {
    this.store = store
  }

  async register(ctx, body) {
    const rawPath = requireString(body.path, 'path')
    const skillPath = path.resolve(rawPath)
    try {
      await access(path.join(skillPath, 'SKILL.md'), fsConstants.R_OK)
    } catch {
      throw new PlatformError('VALIDATION_ERROR', 'path must be a directory containing SKILL.md', 400, { field: 'path' })
    }
    let text = ''
    try {
      text = await readFile(path.join(skillPath, 'SKILL.md'), 'utf8')
    } catch (error) {
      throw new PlatformError('VALIDATION_ERROR', `unable to read SKILL.md: ${error.message}`, 400, { field: 'path' })
    }
    const parsed = parseSkillMetadata(text)
    const name = requireString(body.name ?? parsed.name ?? path.basename(skillPath), 'name')
    if (!SKILL_NAME_RE.test(name)) {
      throw new PlatformError('VALIDATION_ERROR', 'skill name must be lowercase kebab-case', 400, { field: 'name' })
    }
    const scope = body.scope ?? 'tenant'
    if (!['platform', 'tenant', 'application', 'agent'].includes(scope)) {
      throw new PlatformError('VALIDATION_ERROR', 'scope must be platform, tenant, application, or agent', 400, { field: 'scope' })
    }
    const now = nowIso()
    return this.store.insertSkill({
      id: newId('skl'),
      tenant_id: ctx.tenant_id,
      scope,
      scope_id: body.scope_id ?? (scope === 'application' ? ctx.application_id : null),
      name,
      version: typeof body.version === 'string' && body.version.trim() ? body.version.trim() : '1.0.0',
      description: typeof body.description === 'string' ? body.description : parsed.description,
      path: skillPath,
      metadata: { ...optionalObject(body.metadata, 'metadata'), frontmatter: parsed.frontmatter },
      created_at: now,
      updated_at: now,
    })
  }

  list(ctx) {
    return this.store.listSkills(ctx.tenant_id)
  }

  get(ctx, id) {
    return requireOwner(this.store.getSkill(ctx.tenant_id, id), ctx, { code: 'SKILL_NOT_FOUND' })
  }

  delete(ctx, id) {
    this.get(ctx, id)
    const refs = this.store.findBindingsForResource(ctx.tenant_id, 'skill', id)
    if (refs.length) throw new PlatformError('RESOURCE_IN_USE', 'skill is referenced by an agent profile', 409)
    this.store.deleteSkill(ctx.tenant_id, id)
    return { deleted: true, id }
  }

  async resolveForExecution(tenantId, skillRow) {
    if (!skillRow) throw new PlatformError('SKILL_NOT_FOUND', 'skill not found', 404)
    try {
      await access(path.join(skillRow.path, 'SKILL.md'), fsConstants.R_OK)
    } catch {
      throw new PlatformError('SKILL_PATH_MISSING', `skill ${skillRow.name} (${skillRow.id}) directory is missing SKILL.md`, 409)
    }
    return {
      id: skillRow.id,
      name: skillRow.name,
      version: skillRow.version,
      description: skillRow.description,
      path: skillRow.path,
    }
  }
}

const MCP_AUTH_TYPES = new Set(['none', 'api_key', 'bearer', 'custom_header', 'oauth2'])

function jsonField(value, raw, fallback) {
  if (value !== undefined && value !== null) return value
  if (typeof raw !== 'string' || !raw) return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export class McpManager {
  constructor({ store, credentials }) {
    this.store = store
    this.credentials = credentials
  }

  create(ctx, body) {
    const name = requireString(body.name, 'name')
    const rawTransport = String(body.transport ?? '').trim()
    const transport = rawTransport === 'streamable-http' ? 'http' : rawTransport
    if (!['stdio', 'http'].includes(transport)) {
      throw new PlatformError('VALIDATION_ERROR', 'transport must be stdio or http', 400, { field: 'transport' })
    }
    const config = { ...optionalObject(body.config, 'config') }
    if (transport === 'stdio') {
      if (body.command !== undefined) config.command = body.command
      config.command = requireString(config.command, 'command')
      if (config.args !== undefined) {
        if (!Array.isArray(config.args) || config.args.some((item) => typeof item !== 'string')) {
          throw new PlatformError('VALIDATION_ERROR', 'args must be an array of strings', 400, { field: 'args' })
        }
      }
      if (config.env !== undefined) config.env = optionalObject(config.env, 'env')
      if (typeof config.cwd === 'string' && config.cwd.trim()) config.cwd = path.resolve(config.cwd)
    } else {
      if (body.url !== undefined) config.url = body.url
      config.url = requireString(config.url, 'url')
      let parsed
      try {
        parsed = new URL(config.url)
      } catch {
        throw new PlatformError('VALIDATION_ERROR', 'url must be a valid http(s) URL', 400, { field: 'url' })
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new PlatformError('VALIDATION_ERROR', 'url must be http or https', 400, { field: 'url' })
      }
      if (config.headers !== undefined) {
        if (!isObject(config.headers) || Object.values(config.headers).some((value) => typeof value !== 'string')) {
          throw new PlatformError('VALIDATION_ERROR', 'headers must be an object of strings', 400, { field: 'headers' })
        }
        for (const key of Object.keys(config.headers)) {
          if (/authorization|api[-_]?key|token|secret/i.test(key)) {
            throw new PlatformError('VALIDATION_ERROR', 'secrets must be supplied through auth/credential_id, not config.headers', 400, { field: 'headers' })
          }
        }
      }
    }
    const rawAuth = optionalObject(body.auth, 'auth')
    const authType = rawAuth.type ?? 'none'
    if (!MCP_AUTH_TYPES.has(authType)) {
      throw new PlatformError('VALIDATION_ERROR', 'auth.type must be none, api_key, bearer, custom_header, or oauth2', 400, { field: 'auth.type' })
    }
    const auth = { type: authType }
    if (authType !== 'none') {
      auth.credential_id = requireString(rawAuth.credential_id, 'auth.credential_id')
      if (!this.store.getCredential(ctx.tenant_id, auth.credential_id)) {
        throw new PlatformError('VALIDATION_ERROR', 'auth.credential_id does not exist in this tenant', 400, { field: 'auth.credential_id' })
      }
      if (rawAuth.header_name !== undefined) auth.header_name = requireString(rawAuth.header_name, 'auth.header_name')
      if (rawAuth.env_var !== undefined) auth.env_var = requireString(rawAuth.env_var, 'auth.env_var')
    }
    const now = nowIso()
    const created = this.store.insertMcpServer({
      id: newId('mcp'),
      tenant_id: ctx.tenant_id,
      name,
      transport,
      config,
      auth,
      tools: [],
      created_at: now,
      updated_at: now,
    })
    for (const authRef of [auth.credential_id].filter(Boolean)) {
      this.store.addBindings(ctx.tenant_id, 'mcp_server', created.id, 1, [
        { resource_type: 'credential', resource_id: authRef },
      ], now)
    }
    return created
  }

  list(ctx) {
    return this.store.listMcpServers(ctx.tenant_id)
  }

  get(ctx, id) {
    return requireOwner(this.store.getMcpServer(ctx.tenant_id, id), ctx, { code: 'MCP_SERVER_NOT_FOUND' })
  }

  delete(ctx, id) {
    this.get(ctx, id)
    const refs = this.store.findBindingsForResource(ctx.tenant_id, 'mcp_server', id)
    if (refs.length) throw new PlatformError('RESOURCE_IN_USE', 'MCP server is referenced by an agent profile', 409)
    this.store.deleteMcpServer(ctx.tenant_id, id)
    return { deleted: true, id }
  }

  resolveForExecution(tenantId, mcpRow) {
    if (!mcpRow) throw new PlatformError('MCP_SERVER_NOT_FOUND', 'MCP server not found', 404)
    return materializeMcpEngineConfig(this.credentials, tenantId, mcpRow)
  }
}

export function materializeMcpEngineConfig(credentials, tenantId, mcpRow) {
  if (!mcpRow) throw new PlatformError('MCP_SERVER_NOT_FOUND', 'MCP server not found', 404)
  // Accept both hydrated rows (config/auth objects) and raw store rows
  // (config_json/auth_json strings) so callers never depend on row shape.
  const config = jsonField(mcpRow.config, mcpRow.config_json, {})
  const auth = jsonField(mcpRow.auth, mcpRow.auth_json, { type: 'none' })
  const engineConfig = { serverName: mcpRow.name }
  if (mcpRow.transport === 'stdio') {
    engineConfig.transport = 'stdio'
    engineConfig.command = config.command
    engineConfig.args = Array.isArray(config.args) ? [...config.args] : []
    engineConfig.env = { ...(config.env || {}) }
    if (config.cwd) engineConfig.cwd = config.cwd
    if (auth.type !== 'none') {
      const secret = credentials.resolveString(tenantId, auth.credential_id)
      const envVar = auth.env_var || (auth.type === 'api_key' ? 'API_KEY' : auth.type === 'custom_header' ? 'AUTH_VALUE' : 'API_TOKEN')
      engineConfig.env[envVar] = secret
    }
  } else {
    engineConfig.transport = 'streamable-http'
    engineConfig.url = config.url
    const headers = { ...(config.headers || {}) }
    if (auth.type !== 'none') {
      const resolved = credentials.resolveSecret(tenantId, auth.credential_id)
      if (auth.type === 'bearer' || auth.type === 'oauth2') {
        headers.Authorization = `Bearer ${extractSecretString(resolved)}`
      } else if (auth.type === 'custom_header') {
        if (resolved && typeof resolved === 'object' && !Array.isArray(resolved) && isObject(resolved.headers)) {
          for (const [key, value] of Object.entries(resolved.headers)) headers[key] = String(value)
        } else {
          headers[auth.header_name || 'X-API-Key'] = extractSecretString(resolved)
        }
      } else {
        headers[auth.header_name || 'X-API-Key'] = extractSecretString(resolved)
      }
    }
    engineConfig.headers = headers
  }
  return {
    id: mcpRow.id,
    name: mcpRow.name,
    transport: mcpRow.transport,
    engine_config: engineConfig,
  }
}

export class WorkspaceManager {
  constructor({ store, config }) {
    this.store = store
    this.config = config
  }

  async create(ctx, { agent_instance_id = null } = {}) {
    const id = newId('ws')
    const dir = path.join(this.config.dataDir, 'workspaces', safeSegment(ctx.tenant_id, 'tenant'), id)
    await mkdir(dir, { recursive: true })
    const now = nowIso()
    return this.store.insertWorkspace({
      id,
      tenant_id: ctx.tenant_id,
      application_id: ctx.application_id,
      principal_id: ctx.principal_id,
      agent_instance_id,
      path: dir,
      created_at: now,
      updated_at: now,
    })
  }

  list(ctx) {
    return this.store.listWorkspaces(ctx.tenant_id)
  }

  get(ctx, id) {
    return requireOwner(this.store.getWorkspace(ctx.tenant_id, id), ctx, { code: 'WORKSPACE_NOT_FOUND' })
  }

  async delete(ctx, id) {
    const row = this.get(ctx, id)
    await rm(row.path, { recursive: true, force: true })
    this.store.deleteWorkspaceRow(ctx.tenant_id, id, nowIso())
    return { deleted: true, id }
  }
}

export class SandboxManager {
  constructor({ store }) {
    this.store = store
  }

  list(ctx) {
    return this.store.listSandboxes(ctx.tenant_id)
  }
}

export { requireString, optionalObject, extractSecretString }
