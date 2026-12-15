import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { PlatformError } from '../lib/errors.mjs'
import { newId, nowIso, safeSegment } from '../lib/ids.mjs'
import { requireOwner } from './auth.mjs'
import { extractZip } from '../lib/zip.mjs'
import { discoverTools } from '../lib/mcp-transport.mjs'
import { probeModel } from '../lib/llm-probe.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MCP_PROXY_PATH = path.join(HERE, '..', 'lib', 'mcp-proxy.mjs')

const PROVIDER_APIS = new Set([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'mistral-conversations',
])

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
    const baseUrl = requireString(body.base_url, 'base_url').replace(/\/+$/, '')
    try {
      const parsed = new URL(baseUrl)
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol')
    } catch {
      throw new PlatformError('VALIDATION_ERROR', 'base_url must be a valid http(s) URL', 400, { field: 'base_url' })
    }
    const vendor = typeof body.vendor === 'string' && body.vendor.trim()
      ? body.vendor.trim()
      : 'custom'
    // The engine route name is fixed by runtime.patch.yml; the vendor/API pair
    // selects the wire protocol inside that route.
    const provider = this.config.provider || 'relay'
    const api = typeof body.api === 'string' && body.api.trim() ? body.api.trim() : 'openai-completions'
    if (!PROVIDER_APIS.has(api)) {
      throw new PlatformError('VALIDATION_ERROR', `api must be one of ${[...PROVIDER_APIS].join(', ')}`, 400, { field: 'api' })
    }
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
    const parameters = optionalObject(body.parameters, 'parameters')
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
      parameters: { ...parameters, vendor },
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

  /** One real non-streaming completion against the tenant's provider. */
  async test(ctx, id) {
    const row = this.get(ctx, id)
    return probeModel(this.resolveForExecution(ctx.tenant_id, row))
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

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const SKILL_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/

function normalizeEntries(entries) {
  const files = entries.filter((entry) => entry.path && !entry.path.endsWith('/'))
  const roots = new Set(files.map((entry) => entry.path.split('/')[0]))
  const hasRootSkill = files.some((entry) => entry.path === 'SKILL.md')
  // zips produced by Finder/Explorer usually wrap the skill in one directory;
  // unwrap it so the registered skill root is the directory holding SKILL.md.
  if (!hasRootSkill && roots.size === 1) {
    const [root] = roots
    const unwrapped = files.map((entry) => ({
      ...entry,
      path: entry.path.slice(root.length + 1),
    }))
    if (unwrapped.some((entry) => entry.path === 'SKILL.md')) return unwrapped
  }
  return files
}

export class SkillManager {
  constructor({ store, config }) {
    this.store = store
    this.config = config ?? {}
  }

  managedRoot(tenantId) {
    const dataDir = this.config.dataDir || path.join(process.cwd(), 'data')
    return path.join(dataDir, 'skills', safeSegment(tenantId, 'tenant'))
  }

  assertVersionFree(ctx, name, version) {
    const existing = this.store.findSkillByNameVersion(ctx.tenant_id, name, version)
    if (existing) {
      throw new PlatformError(
        'SKILL_VERSION_EXISTS',
        `skill ${name}@${version} is already registered (${existing.id}); bump the version`,
        409,
        { skill_id: existing.id },
      )
    }
  }

  async register(ctx, body) {
    if (body.path !== undefined) return this.registerFromDirectory(ctx, body)
    if (body.archive_base64 !== undefined || Array.isArray(body.files)) return this.registerFromUpload(ctx, body)
    throw new PlatformError('VALIDATION_ERROR', 'provide path, files, or an archive upload', 400, { field: 'path' })
  }

  async registerFromDirectory(ctx, body) {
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
    const name = this.normalizeName(body.name ?? parsed.name ?? path.basename(skillPath))
    const version = this.normalizeVersion(body.version ?? parsed.frontmatter.version ?? '1.0.0')
    this.assertVersionFree(ctx, name, version)
    return this.insert(ctx, {
      name,
      version,
      parsed,
      body,
      skillPath,
      metadata: { source: 'directory', ...optionalObject(body.metadata, 'metadata') },
    })
  }

  async registerFromUpload(ctx, body) {
    let entries
    if (typeof body.archive_base64 === 'string' && body.archive_base64.trim()) {
      let buffer
      try {
        buffer = Buffer.from(body.archive_base64, 'base64')
      } catch {
        throw new PlatformError('VALIDATION_ERROR', 'archive_base64 is not valid base64', 400, { field: 'archive_base64' })
      }
      entries = this.unzip(buffer)
    } else {
      entries = this.entriesFromBody(body.files)
    }
    return this.storeEntries(ctx, entries, { ...body, source: 'upload' })
  }

  async registerArchive(ctx, { archive, name, version, description }) {
    const entries = this.unzip(archive)
    return this.storeEntries(ctx, entries, { name, version, description, source: 'archive' })
  }

  unzip(buffer) {
    try {
      return extractZip(buffer).map((entry) => ({ path: entry.path, data: entry.data }))
    } catch (error) {
      throw new PlatformError('INVALID_ARCHIVE', `unable to read zip: ${error.message}`, 400, { field: 'archive' })
    }
  }

  entriesFromBody(rawFiles) {
    if (!Array.isArray(rawFiles) || !rawFiles.length) {
      throw new PlatformError('VALIDATION_ERROR', 'files must be a non-empty array', 400, { field: 'files' })
    }
    if (rawFiles.length > 500) {
      throw new PlatformError('VALIDATION_ERROR', 'files may contain at most 500 entries', 400, { field: 'files' })
    }
    let bytes = 0
    return rawFiles.map((file) => {
      const rel = typeof file?.path === 'string' ? file.path.replace(/\\/g, '/') : ''
      if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) {
        throw new PlatformError('VALIDATION_ERROR', 'each file needs a relative path inside the skill', 400, { field: 'files.path' })
      }
      let data
      if (typeof file.content_base64 === 'string') data = Buffer.from(file.content_base64, 'base64')
      else if (typeof file.content === 'string') data = Buffer.from(file.content, 'utf8')
      else throw new PlatformError('VALIDATION_ERROR', 'each file needs content or content_base64', 400, { field: 'files.content' })
      bytes += data.length
      return { path: rel, data }
    }).map((entry) => {
      if (bytes > 8 * 1024 * 1024) {
        throw new PlatformError('BODY_TOO_LARGE', 'skill upload exceeds 8 MiB', 413)
      }
      return entry
    })
  }

  async storeEntries(ctx, rawEntries, { name, version, description, metadata, scope, scope_id, source }) {
    const entries = normalizeEntries(rawEntries)
    const skillEntry = entries.find((entry) => entry.path === 'SKILL.md')
    if (!skillEntry) {
      throw new PlatformError('VALIDATION_ERROR', 'skill archive must contain SKILL.md at its root', 400, { field: 'files' })
    }
    const parsed = parseSkillMetadata(skillEntry.data.toString('utf8'))
    const finalName = this.normalizeName(name ?? parsed.name)
    const finalVersion = this.normalizeVersion(version ?? parsed.frontmatter.version ?? '1.0.0')
    this.assertVersionFree(ctx, finalName, finalVersion)
    const skillPath = path.join(this.managedRoot(ctx.tenant_id), finalName, finalVersion)
    await rm(skillPath, { recursive: true, force: true })
    await mkdir(skillPath, { recursive: true })
    let bytes = 0
    for (const entry of entries) {
      const target = path.resolve(skillPath, entry.path)
      if (!target.startsWith(path.resolve(skillPath) + path.sep)) {
        throw new PlatformError('VALIDATION_ERROR', `skill entry escapes the skill root: ${entry.path}`, 400)
      }
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, entry.data)
      bytes += entry.data.length
    }
    return this.insert(ctx, {
      name: finalName,
      version: finalVersion,
      parsed,
      body: { description, metadata, scope, scope_id },
      skillPath,
      metadata: {
        source,
        files: entries.length,
        bytes,
        ...optionalObject(metadata, 'metadata'),
      },
    })
  }

  normalizeName(value) {
    const name = requireString(value, 'name').trim()
    if (!SKILL_NAME_RE.test(name)) {
      throw new PlatformError('VALIDATION_ERROR', 'skill name must be lowercase kebab-case (a-z, 0-9, -)', 400, { field: 'name' })
    }
    return name
  }

  normalizeVersion(value) {
    const version = typeof value === 'string' && value.trim() ? value.trim() : '1.0.0'
    if (!SKILL_VERSION_RE.test(version)) {
      throw new PlatformError('VALIDATION_ERROR', 'version must match [0-9A-Za-z][0-9A-Za-z._-]*', 400, { field: 'version' })
    }
    return version
  }

  insert(ctx, { name, version, parsed, body, skillPath, metadata }) {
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
      version,
      description: typeof body.description === 'string' && body.description.trim()
        ? body.description
        : parsed.description,
      path: skillPath,
      metadata: { ...metadata, frontmatter: parsed.frontmatter },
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
      for (const key of ['command', 'args', 'env', 'cwd']) {
        if (body[key] !== undefined) config[key] = body[key]
      }
      config.command = requireString(config.command, 'command')
      if (config.args !== undefined) {
        if (!Array.isArray(config.args) || config.args.some((item) => typeof item !== 'string')) {
          throw new PlatformError('VALIDATION_ERROR', 'args must be an array of strings', 400, { field: 'args' })
        }
      }
      if (config.env !== undefined) config.env = optionalObject(config.env, 'env')
      if (typeof config.cwd === 'string' && config.cwd.trim()) config.cwd = path.resolve(config.cwd)
    } else {
      for (const key of ['url', 'headers']) {
        if (body[key] !== undefined) config[key] = body[key]
      }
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

  /**
   * Connect to the real server with the tenant's credential, run `initialize`
   * and `tools/list`, and persist the discovered tools. Tools that were already
   * authorized keep their flag; new tools start authorized.
   */
  async discover(ctx, id) {
    const row = this.get(ctx, id)
    const engineConfig = materializeMcpEngineConfig(this.credentials, ctx.tenant_id, row)
    const upstream = { ...engineConfig.engine_config }
    delete upstream.serverName
    let result
    try {
      result = await discoverTools(upstream)
    } catch (error) {
      throw new PlatformError(
        error?.code ?? 'MCP_DISCOVERY_FAILED',
        `MCP discovery failed: ${error?.message ?? error}`,
        error?.status ?? 502,
      )
    }
    const previous = new Map((row.tools ?? []).map((tool) => [String(tool.name), tool]))
    const tools = result.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
      enabled: previous.get(tool.name)?.enabled !== false,
    }))
    const updated = this.store.updateMcpTools(ctx.tenant_id, id, tools, nowIso())
    return { server: result.server, tools, mcp_server: updated }
  }

  /** Re-authorize individual tools without reconnecting. */
  updateTools(ctx, id, body) {
    const row = this.get(ctx, id)
    const incoming = Array.isArray(body?.tools) ? body.tools : null
    if (!incoming) throw new PlatformError('VALIDATION_ERROR', 'tools must be an array', 400, { field: 'tools' })
    const current = new Map((row.tools ?? []).map((tool) => [String(tool.name), tool]))
    if (!current.size) {
      throw new PlatformError('MCP_TOOLS_UNDISCOVERED', 'discover tools for this server before authorizing them', 409)
    }
    for (const item of incoming) {
      const name = typeof item?.name === 'string' ? item.name : ''
      const tool = current.get(name)
      if (!tool) throw new PlatformError('VALIDATION_ERROR', `unknown tool ${name}`, 400, { field: 'tools' })
      tool.enabled = item.enabled !== false
    }
    const tools = [...current.values()]
    const updated = this.store.updateMcpTools(ctx.tenant_id, id, tools, nowIso())
    return { tools, mcp_server: updated }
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

export function mcpServerName(name) {
  // The engine namespaces MCP tools as mcp__<serverName>__<tool>; serverName is
  // restricted to [A-Za-z0-9_-]{1,32}, so a human-friendly name is normalized.
  const normalized = String(name || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return normalized || 'mcp'
}

export function materializeMcpEngineConfig(credentials, tenantId, mcpRow) {
  if (!mcpRow) throw new PlatformError('MCP_SERVER_NOT_FOUND', 'MCP server not found', 404)
  // Accept both hydrated rows (config/auth objects) and raw store rows
  // (config_json/auth_json strings) so callers never depend on row shape.
  const config = jsonField(mcpRow.config, mcpRow.config_json, {})
  const auth = jsonField(mcpRow.auth, mcpRow.auth_json, { type: 'none' })
  const engineConfig = { serverName: mcpServerName(mcpRow.name) }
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
  const effective = applyToolAuthorization(engineConfig, jsonField(mcpRow.tools, mcpRow.tools_json, []), mcpRow)
  return {
    id: mcpRow.id,
    name: mcpRow.name,
    transport: mcpRow.transport,
    engine_config: effective,
  }
}

/**
 * A discovered-and-authorized tool subset is enforced with a stdio proxy: the
 * engine's MCP client has no per-tool filter, so unauthorized tools would
 * otherwise stay visible to the model. Servers with no recorded tools (never
 * discovered) are injected unchanged.
 */
function applyToolAuthorization(engineConfig, tools, mcpRow) {
  const list = Array.isArray(tools) ? tools.filter((tool) => tool && typeof tool.name === 'string') : []
  if (!list.length) return engineConfig
  const allow = list.filter((tool) => tool.enabled !== false).map((tool) => tool.name)
  if (allow.length === list.length) return engineConfig
  if (!allow.length) {
    throw new PlatformError(
      'MCP_TOOLS_UNAUTHORIZED',
      `MCP server ${mcpRow.name} has no authorized tools; authorize at least one`,
      409,
    )
  }
  const upstream = { ...engineConfig }
  delete upstream.serverName
  return {
    serverName: engineConfig.serverName,
    transport: 'stdio',
    command: process.execPath,
    args: [MCP_PROXY_PATH],
    cwd: upstream.cwd || process.cwd(),
    env: {
      DSRT_MCP_PROXY: JSON.stringify({ upstream, allow }),
    },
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
