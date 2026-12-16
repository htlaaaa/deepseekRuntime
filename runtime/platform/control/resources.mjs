import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { PlatformError } from '../lib/errors.mjs'
import { newId, nowIso, safeSegment } from '../lib/ids.mjs'
import { requireOwner } from './auth.mjs'
import { assertDeletable, describeReferences } from './references.mjs'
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

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'])

/**
 * Base URL is the field browsers love to autofill with the account name, so it
 * is validated strictly and failures name the field and the offending value.
 */
function validateBaseUrl(raw) {
  const value = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!value) {
    throw new PlatformError('VALIDATION_ERROR', 'Base URL 是必填项，例如 https://api.deepseek.com/v1（本机 Ollama 用 http://localhost:11434/v1）', 400, { field: 'base_url' })
  }
  if (/\s/.test(value)) {
    throw new PlatformError('VALIDATION_ERROR', `Base URL 里不能有空格或换行：当前值「${value}」`, 400, { field: 'base_url' })
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new PlatformError(
      'VALIDATION_ERROR',
      `Base URL 不是一个合法地址：当前值「${value}」。它必须以 http:// 或 https:// 开头，例如 https://api.deepseek.com/v1；本机 Ollama 用 http://localhost:11434/v1`,
      400,
      { field: 'base_url' },
    )
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new PlatformError('VALIDATION_ERROR', `Base URL 只支持 http / https：当前值「${value}」`, 400, { field: 'base_url' })
  }
  const host = parsed.hostname.toLowerCase()
  const looksLikeHost = LOCAL_HOSTS.has(host) || host.includes('.') || host.endsWith('.local')
  if (!looksLikeHost) {
    throw new PlatformError(
      'VALIDATION_ERROR',
      `Base URL 的主机名「${host}」不是一个域名或 IP，看起来是把账号名之类的内容填进来了：当前值「${value}」。正确示例 https://api.deepseek.com/v1`,
      400,
      { field: 'base_url' },
    )
  }
  return value
}

function validateModelName(raw) {
  const value = String(raw ?? '').trim()
  if (!value) {
    throw new PlatformError('VALIDATION_ERROR', '模型 ID 是必填项，例如 deepseek-chat', 400, { field: 'model' })
  }
  if (/\s/.test(value)) {
    throw new PlatformError('VALIDATION_ERROR', `模型 ID 里不能有空格：当前值「${value}」`, 400, { field: 'model' })
  }
  if (/^https?:\/\//i.test(value)) {
    throw new PlatformError('VALIDATION_ERROR', `模型 ID 看起来是一个 URL（当前值「${value}」），请填模型名，例如 deepseek-chat`, 400, { field: 'model' })
  }
  if (value.length > 200) {
    throw new PlatformError('VALIDATION_ERROR', '模型 ID 太长了（超过 200 字符）', 400, { field: 'model' })
  }
  return value
}

function validateApi(raw) {
  const api = typeof raw === 'string' && raw.trim() ? raw.trim() : 'openai-completions'
  if (!PROVIDER_APIS.has(api)) {
    throw new PlatformError('VALIDATION_ERROR', `协议必须是 ${[...PROVIDER_APIS].join(' / ')} 之一：当前值「${raw}」`, 400, { field: 'api' })
  }
  return api
}

const AUTH_MODES = new Set(['key', 'none'])

/** `auth_mode: 'none'` covers local gateways (Ollama, vLLM) that ignore Authorization. */
function validateAuthMode(body) {
  const raw = body?.auth_mode ?? body?.authMode ?? (body?.requires_key === false ? 'none' : undefined)
  if (raw === undefined || raw === null || raw === '') return 'key'
  const value = String(raw).trim().toLowerCase()
  if (AUTH_MODES.has(value)) return value
  if (['no-auth', 'noauth', 'disabled'].includes(value)) return 'none'
  if (['api_key', 'apikey', 'bearer', 'required'].includes(value)) return 'key'
  throw new PlatformError('VALIDATION_ERROR', `鉴权方式只能是 key 或 none：当前值「${raw}」`, 400, { field: 'auth_mode' })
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

  /** Rotate the secret / rename in place; referencing models and MCP servers pick it up on next use. */
  update(ctx, id, body) {
    const existing = this.get(ctx, id)
    const name = body.name === undefined ? existing.name : requireString(body.name, 'name')
    const kind = body.kind === undefined ? existing.kind : requireString(body.kind, 'kind')
    if (body.value === undefined) {
      throw new PlatformError('VALIDATION_ERROR', 'value is required to rotate a credential', 400, { field: 'value' })
    }
    const metadata = body.metadata === undefined ? existing.metadata : optionalObject(body.metadata, 'metadata')
    const updated = this.store.updateCredentialRow(ctx.tenant_id, id, {
      name,
      kind,
      metadata,
      secret_enc: this.cipher.encrypt(body.value),
      updated_at: nowIso(),
    })
    return {
      ...updated,
      note: '已重新加密保存；引用该凭据的模型 / MCP Server 在下一次请求时使用新值。',
    }
  }

  delete(ctx, id, { force = false } = {}) {
    const row = this.get(ctx, id)
    const references = assertDeletable({
      store: this.store,
      tenantId: ctx.tenant_id,
      resourceType: 'credential',
      resourceId: id,
      label: `凭据「${row.name}」`,
      consequence: '强制删除后，引用它的模型会发生「凭据缺失」错误、MCP Server 会鉴权失败，需要重新绑定凭据。',
      force,
    })
    this.store.deleteCredential(ctx.tenant_id, id)
    this.store.deleteBindingsForOwner(ctx.tenant_id, 'credential', id)
    return { deleted: true, id, force, affected: references }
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

  /**
   * A key typed straight into the model form must survive the save. It becomes a
   * tenant credential (encrypted, never echoed) that the model then binds to.
   */
  saveInlineCredential(ctx, { apiKey, displayName, modelName, existingCredentialId }) {
    const secret = String(apiKey ?? '').trim()
    if (!secret) return null
    const label = String(displayName || modelName || '模型').trim()
    const hint = `…${secret.slice(-4)}`
    const existingId = existingCredentialId && this.store.getCredential(ctx.tenant_id, existingCredentialId)
      ? existingCredentialId
      : null
    if (existingId) {
      const current = this.store.getCredential(ctx.tenant_id, existingId)
      const rotated = this.credentials.update(ctx, existingId, {
        value: secret,
        metadata: { ...(current.metadata || {}), source: 'model form', hint },
      })
      return { id: rotated.id, name: rotated.name, created: false, rotated_key: true }
    }
    const name = `${label} 的 Key`
    const sameName = this.store.listCredentials(ctx.tenant_id).find((item) => item.name === name)
    if (sameName) {
      const rotated = this.credentials.update(ctx, sameName.id, {
        value: secret,
        metadata: { ...(sameName.metadata || {}), source: 'model form', hint },
      })
      return { id: rotated.id, name: rotated.name, created: false, rotated_key: true }
    }
    const created = this.credentials.create(ctx, {
      name,
      kind: 'api_key',
      value: secret,
      metadata: { source: 'model form', hint },
    })
    return { id: created.id, name: created.name, created: true, rotated_key: true }
  }

  authModeOf(row) {
    return (row?.parameters || {}).auth_mode === 'none' ? 'none' : 'key'
  }

  create(ctx, body) {
    const name = requireString(body.name ?? body.model, 'name')
    const modelName = validateModelName(body.model)
    const baseUrl = validateBaseUrl(body.base_url)
    const vendor = typeof body.vendor === 'string' && body.vendor.trim()
      ? body.vendor.trim()
      : 'custom'
    // The engine route name is fixed by runtime.patch.yml; the vendor/API pair
    // selects the wire protocol inside that route.
    const provider = this.config.provider || 'relay'
    const api = validateApi(body.api)
    const authMode = validateAuthMode(body)
    let credentialId = body.credential_id ? requireString(body.credential_id, 'credential_id') : null
    if (credentialId) {
      const cred = this.store.getCredential(ctx.tenant_id, credentialId)
      if (!cred) throw new PlatformError('VALIDATION_ERROR', 'credential_id does not exist in this tenant', 400, { field: 'credential_id' })
    }
    const savedCredential = this.saveInlineCredential(ctx, {
      apiKey: body.api_key,
      displayName: name,
      modelName,
      existingCredentialId: credentialId,
    })
    if (savedCredential) credentialId = savedCredential.id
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
      parameters: { ...parameters, vendor, auth_mode: authMode },
      capabilities: optionalObject(body.capabilities, 'capabilities'),
      created_at: now,
      updated_at: now,
    })
    if (credentialId) {
      this.store.addBindings(ctx.tenant_id, 'model', created.id, 1, [
        { resource_type: 'credential', resource_id: credentialId },
      ], now)
    }
    return { ...created, saved_credential: savedCredential }
  }

  /**
   * Probe the saved record: only its own base_url/model/api/credential are
   * used. Nothing is mocked and nothing is defaulted.
   */
  async test(ctx, id) {
    const row = this.get(ctx, id)
    const credential = row.credential_id ? this.store.getCredential(ctx.tenant_id, row.credential_id) : null
    if (row.credential_id && !credential) {
      throw new PlatformError(
        'MODEL_CREDENTIAL_MISSING',
        `模型「${row.name}」绑定的凭据（${row.credential_id}）已被删除，请到「模型提供商」重新绑定 API Key 后再测试`,
        409,
        { model_id: row.id, credential_id: row.credential_id },
      )
    }
    const spec = this.resolveForExecution(ctx.tenant_id, row)
    const result = await probeModel({
      ...spec,
      credential: credential
        ? { id: credential.id, name: credential.name, source: (credential.metadata || {}).source || 'tenant credential' }
        : null,
    })
    return { ...result, persisted: true, model_id: row.id, model_name: row.name }
  }

  /**
   * Probe exactly what the console form currently holds. Nothing is mocked and
   * no seeded model is reused. When the user typed an API key, it is encrypted
   * into a tenant credential (unless save_credential is false) so the value they
   * just proved works is also the value the model will run with.
   */
  async probeDraft(ctx, body) {
    const baseUrl = validateBaseUrl(body.base_url)
    const modelName = validateModelName(body.model)
    const api = validateApi(body.api)
    const authMode = validateAuthMode(body)
    let apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''
    let credential = null
    if (body.credential_id) {
      const credentialId = requireString(body.credential_id, 'credential_id')
      const row = this.store.getCredential(ctx.tenant_id, credentialId)
      if (!row) throw new PlatformError('VALIDATION_ERROR', '所选凭据不存在于当前租户', 400, { field: 'credential_id' })
      const resolved = this.credentials.resolveString(ctx.tenant_id, credentialId)
      apiKey = apiKey || resolved
      credential = { id: row.id, name: row.name, source: (row.metadata || {}).source || 'tenant credential' }
    }
    const shouldSave = body.save_credential !== false
    const plannedName = credential?.name || `${String(body.name || modelName).trim()} 的 Key`
    const result = await probeModel({
      base_url: baseUrl,
      api,
      model: modelName,
      api_key: authMode === 'none' ? '' : apiKey,
      auth_mode: authMode,
      credential: !credential && apiKey && shouldSave
        ? { id: null, name: plannedName, source: 'model form（测试通过后保存）' }
        : credential,
    })
    // Only persist a key that actually worked: a failed probe must not leave a
    // junk credential behind.
    let saved = null
    if (result.ok && shouldSave) {
      saved = this.saveInlineCredential(ctx, {
        apiKey,
        displayName: body.name,
        modelName,
        existingCredentialId: body.credential_id || null,
      })
      if (saved) {
        result.steps.push({
          id: 'persist',
          label: '保存凭据',
          ok: true,
          detail: `${saved.created ? '已保存为凭据' : '已更新凭据'}「${saved.name}」，保存模型后会自动绑定`,
        })
      }
    }
    return { ...result, persisted: false, saved_credential: saved }
  }

  /** Edit the record in place: profiles reference it by id, so this is live. */
  update(ctx, id, body) {
    const existing = this.get(ctx, id)
    const name = body.name === undefined ? existing.name : requireString(body.name, 'name')
    const modelName = body.model === undefined ? existing.model : validateModelName(body.model)
    const baseUrl = body.base_url === undefined ? existing.base_url : validateBaseUrl(body.base_url)
    const api = body.api === undefined ? existing.api : validateApi(body.api)
    const authMode = body.auth_mode === undefined && body.requires_key === undefined
      ? this.authModeOf(existing)
      : validateAuthMode(body)
    let credentialId = existing.credential_id
    if (body.credential_id !== undefined) {
      credentialId = body.credential_id ? requireString(body.credential_id, 'credential_id') : null
      if (credentialId && !this.store.getCredential(ctx.tenant_id, credentialId)) {
        throw new PlatformError('VALIDATION_ERROR', 'credential_id does not exist in this tenant', 400, { field: 'credential_id' })
      }
    }
    const savedCredential = this.saveInlineCredential(ctx, {
      apiKey: body.api_key,
      displayName: name,
      modelName,
      existingCredentialId: credentialId,
    })
    if (savedCredential) credentialId = savedCredential.id
    const baseParameters = body.parameters === undefined
      ? existing.parameters
      : { ...optionalObject(body.parameters, 'parameters'), vendor: (existing.parameters || {}).vendor ?? 'custom' }
    const parameters = { ...baseParameters, auth_mode: authMode }
    if (body.vendor !== undefined && body.vendor) parameters.vendor = String(body.vendor)
    const now = nowIso()
    const updated = this.store.updateModelRow(ctx.tenant_id, id, {
      name,
      model: modelName,
      base_url: baseUrl,
      api,
      credential_id: credentialId,
      context_window: body.context_window === undefined ? existing.context_window : (Number(body.context_window) || null),
      max_output: body.max_output === undefined ? existing.max_output : (Number(body.max_output) || null),
      parameters,
      updated_at: now,
    })
    if (credentialId !== existing.credential_id) {
      this.store.deleteBindingsForOwner(ctx.tenant_id, 'model', id)
      if (credentialId) {
        this.store.addBindings(ctx.tenant_id, 'model', id, 1, [{ resource_type: 'credential', resource_id: credentialId }], now)
      }
    }
    this.store.ensureProvider(ctx.tenant_id, existing.provider, api, baseUrl, now, newId('mdlp'))
    const references = describeReferences(this.store, ctx.tenant_id, 'model', id)
    return {
      ...updated,
      saved_credential: savedCredential,
      affected_profiles: references,
      note: 'Agent Profile 通过 id 引用该模型，新会话会直接使用更新后的配置；已启动的旧 Worker 会在下次建会话时按新配置重建。',
    }
  }

  list(ctx) {
    return this.store.listModels(ctx.tenant_id)
  }

  get(ctx, id) {
    return requireOwner(this.store.getModel(ctx.tenant_id, id), ctx, { code: 'MODEL_NOT_FOUND' })
  }

  delete(ctx, id, { force = false } = {}) {
    const row = this.get(ctx, id)
    const references = assertDeletable({
      store: this.store,
      tenantId: ctx.tenant_id,
      resourceType: 'model',
      resourceId: id,
      label: `模型「${row.name}」`,
      consequence: '强制删除后这些 Agent Profile 会变成「待修复」状态，新建会话时会明确提示重新绑定模型。',
      force,
    })
    this.store.deleteModel(ctx.tenant_id, id)
    this.store.deleteBindingsForOwner(ctx.tenant_id, 'model', id)
    return { deleted: true, id, force, affected_profiles: references }
  }

  resolveForExecution(tenantId, modelRow) {
    if (!modelRow) throw new PlatformError('MODEL_NOT_FOUND', 'model not found', 404)
    let apiKey = ''
    if (modelRow.credential_id) {
      try {
        apiKey = this.credentials.resolveString(tenantId, modelRow.credential_id)
      } catch (error) {
        throw new PlatformError(
          'MODEL_CREDENTIAL_MISSING',
          `模型「${modelRow.name}」绑定的凭据（${modelRow.credential_id}）不存在或无法解密，请到「模型提供商」重新绑定 API Key（${error?.message ?? error}）`,
          409,
          { model_id: modelRow.id, credential_id: modelRow.credential_id },
        )
      }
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
      auth_mode: this.authModeOf(modelRow),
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

  /** Skill content is immutable per version; only descriptive metadata is editable. */
  update(ctx, id, body) {
    const existing = this.get(ctx, id)
    const description = body.description === undefined ? existing.description : String(body.description)
    const metadata = body.metadata === undefined ? existing.metadata : optionalObject(body.metadata, 'metadata')
    const updated = this.store.updateSkillMeta(ctx.tenant_id, id, description, { ...metadata }, nowIso())
    return {
      ...updated,
      note: 'Skill 内容按版本不可变；需要改内容请上传一个新版本（例如 1.1.0）。',
      affected_profiles: describeReferences(this.store, ctx.tenant_id, 'skill', id),
    }
  }

  delete(ctx, id, { force = false } = {}) {
    const row = this.get(ctx, id)
    const references = assertDeletable({
      store: this.store,
      tenantId: ctx.tenant_id,
      resourceType: 'skill',
      resourceId: id,
      label: `Skill「${row.name}@${row.version}」`,
      consequence: '强制删除后这些 Agent Profile 会变成「待修复」状态，新建会话时会提示重新绑定 Skill。',
      force,
    })
    this.store.deleteSkill(ctx.tenant_id, id)
    this.store.deleteBindingsForOwner(ctx.tenant_id, 'skill', id)
    return { deleted: true, id, force, affected_profiles: references }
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

  /**
   * The console no longer exposes a credential page, so a secret typed into an
   * MCP form is encrypted into a tenant credential right here.
   */
  saveAuthCredential(ctx, { secret, headerName, envVar, existingCredentialId, serverName }) {
    const value = String(secret ?? '').trim()
    if (!value) return null
    const hint = `…${value.slice(-4)}`
    const extra = {
      source: 'mcp form',
      hint,
      ...(headerName ? { header_name: headerName } : {}),
      ...(envVar ? { env_var: envVar } : {}),
    }
    if (existingCredentialId) {
      const current = this.store.getCredential(ctx.tenant_id, existingCredentialId)
      if (current) {
        const rotated = this.credentials.update(ctx, existingCredentialId, {
          value,
          metadata: { ...(current.metadata || {}), ...extra },
        })
        return { id: rotated.id, name: rotated.name, created: false }
      }
    }
    const name = `${String(serverName || 'MCP').trim()} 的 Key`
    const sameName = this.store.listCredentials(ctx.tenant_id).find((item) => item.name === name)
    if (sameName) {
      const rotated = this.credentials.update(ctx, sameName.id, {
        value,
        metadata: { ...(sameName.metadata || {}), ...extra },
      })
      return { id: rotated.id, name: rotated.name, created: false }
    }
    const created = this.credentials.create(ctx, { name, kind: 'api_key', value, metadata: extra })
    return { id: created.id, name: created.name, created: true }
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
      const saved = this.saveAuthCredential(ctx, {
        secret: rawAuth.secret ?? body.api_key,
        headerName: rawAuth.header_name,
        envVar: rawAuth.env_var,
        existingCredentialId: rawAuth.credential_id,
        serverName: name,
      })
      auth.credential_id = saved ? saved.id : requireString(rawAuth.credential_id, 'auth.credential_id')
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

  /** Edit connection details in place; discovered tools reset when the target changes. */
  update(ctx, id, body) {
    const existing = this.get(ctx, id)
    const name = body.name === undefined ? existing.name : requireString(body.name, 'name')
    const transport = body.transport === undefined
      ? existing.transport
      : (String(body.transport).trim() === 'streamable-http' ? 'http' : String(body.transport).trim())
    if (!['stdio', 'http'].includes(transport)) {
      throw new PlatformError('VALIDATION_ERROR', 'transport must be stdio or http', 400, { field: 'transport' })
    }
    const config = { ...(existing.config || {}) }
    if (transport === 'stdio') {
      if (body.command !== undefined) config.command = requireString(body.command, 'command')
      if (body.args !== undefined) {
        if (!Array.isArray(body.args) || body.args.some((item) => typeof item !== 'string')) {
          throw new PlatformError('VALIDATION_ERROR', 'args must be an array of strings', 400, { field: 'args' })
        }
        config.args = body.args
      }
      if (body.env !== undefined) config.env = optionalObject(body.env, 'env')
      if (body.cwd !== undefined) config.cwd = String(body.cwd)
      delete config.url
      delete config.headers
      config.command = requireString(config.command, 'command')
    } else {
      if (body.url !== undefined) config.url = requireString(body.url, 'url')
      if (body.headers !== undefined) {
        if (!isObject(body.headers) || Object.values(body.headers).some((value) => typeof value !== 'string')) {
          throw new PlatformError('VALIDATION_ERROR', 'headers must be an object of strings', 400, { field: 'headers' })
        }
        for (const key of Object.keys(body.headers)) {
          if (/authorization|api[-_]?key|token|secret/i.test(key)) {
            throw new PlatformError('VALIDATION_ERROR', 'secrets must be supplied through auth/credential_id, not config.headers', 400, { field: 'headers' })
          }
        }
        config.headers = body.headers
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
      delete config.command
      delete config.args
      delete config.env
      delete config.cwd
    }
    let auth = { ...(existing.auth || { type: 'none' }) }
    if (body.auth !== undefined) {
      const rawAuth = optionalObject(body.auth, 'auth')
      const authType = rawAuth.type ?? 'none'
      if (!MCP_AUTH_TYPES.has(authType)) {
        throw new PlatformError('VALIDATION_ERROR', 'auth.type must be none, api_key, bearer, custom_header, or oauth2', 400, { field: 'auth.type' })
      }
      auth = { type: authType }
      if (authType !== 'none') {
        const saved = this.saveAuthCredential(ctx, {
          secret: rawAuth.secret ?? body.api_key,
          headerName: rawAuth.header_name,
          envVar: rawAuth.env_var,
          existingCredentialId: rawAuth.credential_id || (existing.auth || {}).credential_id,
          serverName: name,
        })
        auth.credential_id = saved ? saved.id : requireString(rawAuth.credential_id, 'auth.credential_id')
        if (!this.store.getCredential(ctx.tenant_id, auth.credential_id)) {
          throw new PlatformError('VALIDATION_ERROR', 'auth.credential_id does not exist in this tenant', 400, { field: 'auth.credential_id' })
        }
        if (rawAuth.header_name !== undefined) auth.header_name = requireString(rawAuth.header_name, 'auth.header_name')
        if (rawAuth.env_var !== undefined) auth.env_var = requireString(rawAuth.env_var, 'auth.env_var')
      }
    }
    const fingerprint = (value) => JSON.stringify({ transport, config, auth })
    const changedTarget = fingerprint(null) !== JSON.stringify({
      transport: existing.transport,
      config: existing.config || {},
      auth: existing.auth || { type: 'none' },
    })
    const now = nowIso()
    const updated = this.store.updateMcpServerRow(ctx.tenant_id, id, {
      name,
      transport,
      config,
      auth,
      tools: changedTarget ? [] : existing.tools || [],
      updated_at: now,
    })
    if (JSON.stringify(auth) !== JSON.stringify(existing.auth || {})) {
      this.store.deleteBindingsForOwner(ctx.tenant_id, 'mcp_server', id)
      if (auth.credential_id) {
        this.store.addBindings(ctx.tenant_id, 'mcp_server', id, 1, [{ resource_type: 'credential', resource_id: auth.credential_id }], now)
      }
    }
    return {
      ...updated,
      tools_reset: changedTarget,
      note: changedTarget ? '连接参数已更新，工具列表已清空，请重新「发现工具」并授权。' : '连接参数未变，已保留工具授权。',
      affected_profiles: describeReferences(this.store, ctx.tenant_id, 'mcp_server', id),
    }
  }

  delete(ctx, id, { force = false } = {}) {
    const row = this.get(ctx, id)
    const references = assertDeletable({
      store: this.store,
      tenantId: ctx.tenant_id,
      resourceType: 'mcp_server',
      resourceId: id,
      label: `MCP Server「${row.name}」`,
      consequence: '强制删除后这些 Agent Profile 会变成「待修复」状态，新建会话时会提示重新绑定 MCP Server。',
      force,
    })
    this.store.deleteMcpServer(ctx.tenant_id, id)
    this.store.deleteBindingsForOwner(ctx.tenant_id, 'mcp_server', id)
    return { deleted: true, id, force, affected_profiles: references }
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
  const resolveCredential = () => {
    try {
      return credentials.resolveSecret(tenantId, auth.credential_id)
    } catch (error) {
      throw new PlatformError(
        'MCP_CREDENTIAL_MISSING',
        `MCP Server「${mcpRow.name}」的认证凭据（${auth.credential_id}）不存在或无法解密，请到「MCP Server」重新绑定凭据（${error?.message ?? error}）`,
        409,
        { mcp_server_id: mcpRow.id, credential_id: auth.credential_id },
      )
    }
  }
  const engineConfig = { serverName: mcpServerName(mcpRow.name) }
  if (mcpRow.transport === 'stdio') {
    engineConfig.transport = 'stdio'
    engineConfig.command = config.command
    engineConfig.args = Array.isArray(config.args) ? [...config.args] : []
    engineConfig.env = { ...(config.env || {}) }
    if (config.cwd) engineConfig.cwd = config.cwd
    if (auth.type !== 'none') {
      const secret = extractSecretString(resolveCredential())
      const envVar = auth.env_var || (auth.type === 'api_key' ? 'API_KEY' : auth.type === 'custom_header' ? 'AUTH_VALUE' : 'API_TOKEN')
      engineConfig.env[envVar] = secret
    }
  } else {
    engineConfig.transport = 'streamable-http'
    engineConfig.url = config.url
    const headers = { ...(config.headers || {}) }
    if (auth.type !== 'none') {
      const resolved = resolveCredential()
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
