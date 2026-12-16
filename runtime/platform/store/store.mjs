import { PlatformError } from '../lib/errors.mjs'

const norm = (value) => {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

const parseJson = (text, fallback) => {
  if (text === null || text === undefined || text === '') return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

const str = (value, fallback = '') => (value === null || value === undefined ? fallback : String(value))

export class ControlStore {
  constructor(db) {
    this.db = db
  }

  get(sql, params = []) {
    return this.db.prepare(sql).get(...params.map(norm))
  }

  all(sql, params = []) {
    return this.db.prepare(sql).all(...params.map(norm))
  }

  run(sql, params = []) {
    return this.db.prepare(sql).run(...params.map(norm))
  }

  tx(fn) {
    this.db.exec('BEGIN')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ---- tenant context -------------------------------------------------------

  ensureTenant(id, name = id, now) {
    const existing = this.get('SELECT * FROM tenants WHERE id = ?', [id])
    if (existing) return existing
    this.run(
      'INSERT INTO tenants (id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [id, name, 'active', now, now],
    )
    return this.get('SELECT * FROM tenants WHERE id = ?', [id])
  }

  ensureApplication(tenantId, id, name = id, now) {
    const existing = this.get('SELECT * FROM applications WHERE tenant_id = ? AND id = ?', [tenantId, id])
    if (existing) return existing
    this.run(
      'INSERT INTO applications (tenant_id, id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [tenantId, id, name, 'active', now, now],
    )
    return this.get('SELECT * FROM applications WHERE tenant_id = ? AND id = ?', [tenantId, id])
  }

  ensurePrincipal(tenantId, id, applicationId, name = id, now) {
    const existing = this.get('SELECT * FROM principals WHERE tenant_id = ? AND id = ?', [tenantId, id])
    if (existing) return existing
    this.run(
      'INSERT INTO principals (tenant_id, id, application_id, name, roles_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [tenantId, id, applicationId, name, '[]', 'active', now, now],
    )
    return this.get('SELECT * FROM principals WHERE tenant_id = ? AND id = ?', [tenantId, id])
  }

  listTenants() {
    return this.all('SELECT * FROM tenants ORDER BY created_at')
  }

  // ---- credentials ----------------------------------------------------------

  // ---- users ---------------------------------------------------------------

  insertUser(row) {
    this.run(
      `INSERT INTO users (id, tenant_id, username, display_name, password_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      [row.id, row.tenant_id, row.username, row.display_name ?? '', row.password_hash, row.created_at, row.updated_at],
    )
    return this.getUser(row.id)
  }

  userFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      username: row.username,
      display_name: row.display_name,
      status: row.status,
      last_login_at: row.last_login_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  getUser(id) {
    return this.userFromRow(this.get('SELECT * FROM users WHERE id = ?', [id]))
  }

  getUserRow(id) {
    return this.get('SELECT * FROM users WHERE id = ?', [id])
  }

  getUserByUsername(username) {
    return this.get('SELECT * FROM users WHERE lower(username) = lower(?)', [String(username || '').trim()])
  }

  listUsers() {
    return this.all('SELECT * FROM users WHERE status != ? ORDER BY created_at', ['deleted'])
      .map((row) => this.userFromRow(row))
  }

  touchUserLogin(id, now) {
    this.run('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [now, now, id])
    return this.getUser(id)
  }

  insertUserToken(row) {
    this.run(
      'INSERT INTO user_tokens (token_hash, user_id, tenant_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      [row.token_hash, row.user_id, row.tenant_id, row.created_at, row.expires_at ?? null],
    )
  }

  getUserToken(tokenHash) {
    return this.get('SELECT * FROM user_tokens WHERE token_hash = ?', [tokenHash])
  }

  touchUserToken(tokenHash, now) {
    this.run('UPDATE user_tokens SET last_used_at = ? WHERE token_hash = ?', [now, tokenHash])
  }

  deleteUserToken(tokenHash) {
    return this.run('DELETE FROM user_tokens WHERE token_hash = ?', [tokenHash])
  }

  // ---- api keys ------------------------------------------------------------

  insertApiKey(row) {
    this.run(
      `INSERT INTO api_keys (id, tenant_id, application_id, user_id, name, key_hash, key_prefix, scopes_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [
        row.id, row.tenant_id, row.application_id, row.user_id, row.name ?? '',
        row.key_hash, row.key_prefix, JSON.stringify(row.scopes ?? []), row.created_at,
      ],
    )
    return this.getApiKey(row.id)
  }

  apiKeyFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      application_id: row.application_id,
      user_id: row.user_id,
      name: row.name,
      key_prefix: row.key_prefix,
      scopes: parseJson(row.scopes_json, []),
      status: row.status,
      last_used_at: row.last_used_at,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
    }
  }

  getApiKeyRow(id) {
    return this.get('SELECT * FROM api_keys WHERE id = ?', [id])
  }

  getApiKey(id) {
    return this.apiKeyFromRow(this.getApiKeyRow(id))
  }

  getApiKeyRowByHash(keyHash) {
    return this.get('SELECT * FROM api_keys WHERE key_hash = ?', [keyHash])
  }

  listApiKeys(tenantId, userId) {
    return this.all(
      'SELECT * FROM api_keys WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC',
      [tenantId, userId],
    ).map((row) => this.apiKeyFromRow(row))
  }

  touchApiKey(id, now) {
    this.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [now, id])
  }

  revokeApiKey(id, now) {
    this.run("UPDATE api_keys SET status = 'revoked', revoked_at = ? WHERE id = ?", [now, id])
    return this.getApiKey(id)
  }

  // ---- credentials ---------------------------------------------------------

  insertCredential(row) {
    this.run(
      `INSERT INTO credentials (id, tenant_id, name, kind, metadata_json, secret_enc, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [row.id, row.tenant_id, row.name, row.kind, JSON.stringify(row.metadata ?? {}), row.secret_enc, row.created_at, row.updated_at],
    )
    return this.getCredential(row.tenant_id, row.id)
  }

  getCredentialRow(tenantId, id) {
    return this.get('SELECT * FROM credentials WHERE tenant_id = ? AND id = ? AND status != ?', [tenantId, id, 'deleted'])
  }

  getCredential(tenantId, id, { includeSecret = false } = {}) {
    const row = this.getCredentialRow(tenantId, id)
    if (!row) return null
    const out = this.credentialFromRow(row)
    if (includeSecret) out._secret_enc = row.secret_enc
    return out
  }

  credentialFromRow(row) {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      name: row.name,
      kind: row.kind,
      metadata: parseJson(row.metadata_json, {}),
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  listCredentials(tenantId) {
    return this.all('SELECT * FROM credentials WHERE tenant_id = ? AND status != ? ORDER BY created_at', [tenantId, 'deleted'])
      .map((row) => this.credentialFromRow(row))
  }

  deleteCredential(tenantId, id) {
    return this.run('UPDATE credentials SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', [
      'deleted', new Date().toISOString(), tenantId, id,
    ])
  }

  updateCredentialRow(tenantId, id, fields) {
    this.run(
      'UPDATE credentials SET name = ?, kind = ?, metadata_json = ?, secret_enc = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
      [fields.name, fields.kind, JSON.stringify(fields.metadata ?? {}), fields.secret_enc, fields.updated_at, tenantId, id],
    )
    return this.getCredential(tenantId, id)
  }

  // ---- models ---------------------------------------------------------------

  ensureProvider(tenantId, name, api, baseUrl, now, id) {
    const existing = this.get('SELECT * FROM model_providers WHERE tenant_id = ? AND name = ?', [tenantId, name])
    if (existing) {
      if (existing.api !== api || existing.base_url !== baseUrl) {
        this.run(
          'UPDATE model_providers SET api = ?, base_url = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
          [api, baseUrl, now, tenantId, existing.id],
        )
        return this.get('SELECT * FROM model_providers WHERE tenant_id = ? AND name = ?', [tenantId, name])
      }
      return existing
    }
    this.run(
      'INSERT INTO model_providers (id, tenant_id, name, api, base_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, tenantId, name, api, baseUrl, now, now],
    )
    return this.get('SELECT * FROM model_providers WHERE tenant_id = ? AND name = ?', [tenantId, name])
  }

  insertModel(row) {
    this.run(
      `INSERT INTO model_configs
       (id, tenant_id, name, provider, model, base_url, api, credential_id, context_window, max_output, parameters_json, capabilities_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [
        row.id, row.tenant_id, row.name, row.provider, row.model, row.base_url, row.api ?? 'openai-completions',
        row.credential_id ?? null, row.context_window ?? null, row.max_output ?? null,
        JSON.stringify(row.parameters ?? {}), JSON.stringify(row.capabilities ?? {}), row.created_at, row.updated_at,
      ],
    )
    return this.getModel(row.tenant_id, row.id)
  }

  getModelRow(tenantId, id) {
    return this.get('SELECT * FROM model_configs WHERE tenant_id = ? AND id = ? AND status != ?', [tenantId, id, 'deleted'])
  }

  modelFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      name: row.name,
      provider: row.provider,
      model: row.model,
      base_url: row.base_url,
      api: row.api,
      credential_id: row.credential_id,
      context_window: row.context_window,
      max_output: row.max_output,
      parameters: parseJson(row.parameters_json, {}),
      capabilities: parseJson(row.capabilities_json, {}),
      auth_mode: (parseJson(row.parameters_json, {}).auth_mode === 'none' ? 'none' : 'key'),
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  getModel(tenantId, id) {
    return this.modelFromRow(this.getModelRow(tenantId, id))
  }

  listModels(tenantId) {
    return this.all('SELECT * FROM model_configs WHERE tenant_id = ? AND status != ? ORDER BY created_at', [tenantId, 'deleted'])
      .map((row) => this.modelFromRow(row))
  }

  deleteModel(tenantId, id) {
    return this.run('UPDATE model_configs SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', [
      'deleted', new Date().toISOString(), tenantId, id,
    ])
  }

  updateModelRow(tenantId, id, fields) {
    this.run(
      `UPDATE model_configs SET name = ?, model = ?, base_url = ?, api = ?, credential_id = ?,
         context_window = ?, max_output = ?, parameters_json = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
      [
        fields.name, fields.model, fields.base_url, fields.api, fields.credential_id ?? null,
        fields.context_window ?? null, fields.max_output ?? null, JSON.stringify(fields.parameters ?? {}),
        fields.updated_at, tenantId, id,
      ],
    )
    return this.getModel(tenantId, id)
  }

  // ---- skills ---------------------------------------------------------------

  insertSkill(row) {
    this.run(
      `INSERT INTO skills (id, tenant_id, scope, scope_id, name, version, description, path, metadata_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [
        row.id, row.tenant_id, row.scope ?? 'tenant', row.scope_id ?? null, row.name, row.version ?? '1.0.0',
        row.description ?? '', row.path, JSON.stringify(row.metadata ?? {}), row.created_at, row.updated_at,
      ],
    )
    return this.getSkill(row.tenant_id, row.id)
  }

  getSkillRow(tenantId, id) {
    return this.get('SELECT * FROM skills WHERE tenant_id = ? AND id = ? AND status != ?', [tenantId, id, 'deleted'])
  }

  skillFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      scope: row.scope,
      scope_id: row.scope_id,
      name: row.name,
      version: row.version,
      description: row.description,
      path: row.path,
      metadata: parseJson(row.metadata_json, {}),
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  getSkill(tenantId, id) {
    return this.skillFromRow(this.getSkillRow(tenantId, id))
  }

  listSkills(tenantId) {
    return this.all('SELECT * FROM skills WHERE tenant_id = ? AND status != ? ORDER BY created_at', [tenantId, 'deleted'])
      .map((row) => this.skillFromRow(row))
  }

  deleteSkill(tenantId, id) {
    return this.run('UPDATE skills SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', [
      'deleted', new Date().toISOString(), tenantId, id,
    ])
  }

  updateSkillMeta(tenantId, id, description, metadata, now) {
    this.run('UPDATE skills SET description = ?, metadata_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', [
      description, JSON.stringify(metadata ?? {}), now, tenantId, id,
    ])
    return this.getSkill(tenantId, id)
  }

  findSkillByNameVersion(tenantId, name, version) {
    return this.skillFromRow(this.get(
      'SELECT * FROM skills WHERE tenant_id = ? AND name = ? AND version = ? AND status != ?',
      [tenantId, name, version, 'deleted'],
    ))
  }

  updateMcpTools(tenantId, id, tools, now) {
    this.run('UPDATE mcp_servers SET tools_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', [
      JSON.stringify(tools ?? []), now, tenantId, id,
    ])
    return this.getMcpServer(tenantId, id)
  }

  // ---- mcp servers ----------------------------------------------------------

  insertMcpServer(row) {
    this.run(
      `INSERT INTO mcp_servers (id, tenant_id, name, transport, config_json, auth_json, tools_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [
        row.id, row.tenant_id, row.name, row.transport, JSON.stringify(row.config ?? {}),
        JSON.stringify(row.auth ?? { type: 'none' }), JSON.stringify(row.tools ?? []), row.created_at, row.updated_at,
      ],
    )
    return this.getMcpServer(row.tenant_id, row.id)
  }

  getMcpServerRow(tenantId, id) {
    return this.get('SELECT * FROM mcp_servers WHERE tenant_id = ? AND id = ? AND status != ?', [tenantId, id, 'deleted'])
  }

  mcpFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      name: row.name,
      transport: row.transport,
      config: parseJson(row.config_json, {}),
      auth: parseJson(row.auth_json, { type: 'none' }),
      tools: parseJson(row.tools_json, []),
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  getMcpServer(tenantId, id) {
    return this.mcpFromRow(this.getMcpServerRow(tenantId, id))
  }

  listMcpServers(tenantId) {
    return this.all('SELECT * FROM mcp_servers WHERE tenant_id = ? AND status != ? ORDER BY created_at', [tenantId, 'deleted'])
      .map((row) => this.mcpFromRow(row))
  }

  deleteMcpServer(tenantId, id) {
    return this.run('UPDATE mcp_servers SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', [
      'deleted', new Date().toISOString(), tenantId, id,
    ])
  }

  updateMcpServerRow(tenantId, id, fields) {
    this.run(
      'UPDATE mcp_servers SET name = ?, transport = ?, config_json = ?, auth_json = ?, tools_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
      [
        fields.name, fields.transport, JSON.stringify(fields.config ?? {}), JSON.stringify(fields.auth ?? { type: 'none' }),
        JSON.stringify(fields.tools ?? []), fields.updated_at, tenantId, id,
      ],
    )
    return this.getMcpServer(tenantId, id)
  }

  // ---- profiles -------------------------------------------------------------

  insertProfile(row) {
    this.run(
      `INSERT INTO agent_profiles (id, tenant_id, name, description, current_version, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      [row.id, row.tenant_id, row.name, row.description ?? '', row.version, row.created_at, row.updated_at],
    )
    this.insertProfileVersion({
      profile_id: row.id,
      version: row.version,
      tenant_id: row.tenant_id,
      config: row.config,
      created_at: row.created_at,
    })
    return this.getProfile(row.tenant_id, row.id)
  }

  insertProfileVersion({ profile_id, version, tenant_id, config, created_at }) {
    this.run(
      'INSERT INTO agent_profile_versions (profile_id, version, tenant_id, config_json, created_at) VALUES (?, ?, ?, ?, ?)',
      [profile_id, version, tenant_id, JSON.stringify(config), created_at],
    )
  }

  getProfileRow(tenantId, id) {
    return this.get('SELECT * FROM agent_profiles WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL', [tenantId, id])
  }

  getProfileVersionRow(tenantId, profileId, version) {
    return this.get(
      'SELECT * FROM agent_profile_versions WHERE tenant_id = ? AND profile_id = ? AND version = ?',
      [tenantId, profileId, version],
    )
  }

  profileFromRows(profileRow, versionRow) {
    if (!profileRow) return null
    const version = versionRow ?? this.getProfileVersionRow(profileRow.tenant_id, profileRow.id, profileRow.current_version)
    return {
      id: profileRow.id,
      tenant_id: profileRow.tenant_id,
      name: profileRow.name,
      description: profileRow.description,
      current_version: profileRow.current_version,
      version: profileRow.current_version,
      config: version ? parseJson(version.config_json, {}) : {},
      status: profileRow.status,
      created_at: profileRow.created_at,
      updated_at: profileRow.updated_at,
    }
  }

  getProfile(tenantId, id) {
    const row = this.getProfileRow(tenantId, id)
    return row ? this.profileFromRows(row) : null
  }

  getProfileVersion(tenantId, profileId, version) {
    const profileRow = this.getProfileRow(tenantId, profileId)
    if (!profileRow) return null
    const versionRow = this.getProfileVersionRow(tenantId, profileId, version)
    if (!versionRow) return null
    const mapped = this.profileFromRows(profileRow, versionRow)
    mapped.version = version
    mapped.current_version = profileRow.current_version
    return mapped
  }

  listProfiles(tenantId) {
    return this.all('SELECT * FROM agent_profiles WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY created_at', [tenantId])
      .map((row) => this.profileFromRows(row))
  }

  updateProfileRow(tenantId, id, { name, description, version, updated_at }) {
    this.run(
      'UPDATE agent_profiles SET name = ?, description = ?, current_version = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
      [name, description, version, updated_at, tenantId, id],
    )
    return this.getProfile(tenantId, id)
  }

  markProfileDeleted(tenantId, id, now) {
    return this.run(
      'UPDATE agent_profiles SET status = ?, deleted_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
      ['deleted', now, now, tenantId, id],
    )
  }

  // ---- resource bindings ----------------------------------------------------

  addBindings(tenantId, ownerType, ownerId, ownerVersion, bindings, now) {
    for (const binding of bindings) {
      this.run(
        `INSERT OR IGNORE INTO resource_bindings (tenant_id, owner_type, owner_id, owner_version, resource_type, resource_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [tenantId, ownerType, ownerId, ownerVersion, binding.resource_type, binding.resource_id, now],
      )
    }
  }

  findBindingsForResource(tenantId, resourceType, resourceId) {
    return this.all(
      'SELECT * FROM resource_bindings WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?',
      [tenantId, resourceType, resourceId],
    )
  }

  deleteBindingsForOwner(tenantId, ownerType, ownerId) {
    return this.run(
      'DELETE FROM resource_bindings WHERE tenant_id = ? AND owner_type = ? AND owner_id = ?',
      [tenantId, ownerType, ownerId],
    )
  }

  // ---- workspaces -----------------------------------------------------------

  insertWorkspace(row) {
    this.run(
      `INSERT INTO workspaces (id, tenant_id, application_id, principal_id, agent_instance_id, path, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [row.id, row.tenant_id, row.application_id, row.principal_id, row.agent_instance_id ?? null, row.path, row.created_at, row.updated_at],
    )
    return this.getWorkspace(row.tenant_id, row.id)
  }

  getWorkspace(tenantId, id) {
    return this.get('SELECT * FROM workspaces WHERE tenant_id = ? AND id = ?', [tenantId, id]) ?? null
  }

  listWorkspaces(tenantId) {
    return this.all('SELECT * FROM workspaces WHERE tenant_id = ? ORDER BY created_at', [tenantId])
  }

  deleteWorkspaceRow(tenantId, id, now) {
    return this.run('UPDATE workspaces SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', ['deleted', now, tenantId, id])
  }

  // ---- agents ---------------------------------------------------------------

  insertAgent(row) {
    this.run(
      `INSERT INTO agent_instances
       (id, tenant_id, application_id, principal_id, agent_profile_id, profile_version, name, status, workspace_id, spec_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      [
        row.id, row.tenant_id, row.application_id, row.principal_id, row.agent_profile_id, row.profile_version,
        row.name, row.workspace_id ?? null, JSON.stringify(row.spec ?? {}), row.created_at, row.updated_at,
      ],
    )
    return this.getAgent(row.tenant_id, row.id)
  }

  agentFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      application_id: row.application_id,
      principal_id: row.principal_id,
      agent_profile_id: row.agent_profile_id,
      profile_version: row.profile_version,
      name: row.name,
      status: row.status,
      workspace_id: row.workspace_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      deleted_at: row.deleted_at ?? null,
    }
  }

  getAgentRow(tenantId, id) {
    return this.get('SELECT * FROM agent_instances WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL', [tenantId, id])
  }

  getAgent(tenantId, id) {
    return this.agentFromRow(this.getAgentRow(tenantId, id))
  }

  getAgentSpec(tenantId, id) {
    const row = this.getAgentRow(tenantId, id)
    if (!row) return null
    try {
      return JSON.parse(row.spec_json || '{}')
    } catch {
      return {}
    }
  }

  findAgentByName(tenantId, principalId, name) {
    return this.agentFromRow(this.get(
      'SELECT * FROM agent_instances WHERE tenant_id = ? AND principal_id = ? AND name = ? AND deleted_at IS NULL',
      [tenantId, principalId, name],
    ))
  }

  listAgents({ tenantId, principalId, applicationId, includeDeleted = false }) {
    const clauses = ['tenant_id = ?', 'principal_id = ?']
    const params = [tenantId, principalId]
    if (applicationId) {
      clauses.push('application_id = ?')
      params.push(applicationId)
    }
    if (!includeDeleted) clauses.push('deleted_at IS NULL')
    return this.all(`SELECT * FROM agent_instances WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`, params)
      .map((row) => this.agentFromRow(row))
  }

  updateAgent(tenantId, id, fields) {
    const allowed = ['workspace_id', 'status', 'spec_json', 'updated_at']
    const sets = []
    const params = []
    for (const key of allowed) {
      if (fields[key] !== undefined) {
        sets.push(`${key} = ?`)
        params.push(fields[key])
      }
    }
    if (!sets.length) return this.getAgent(tenantId, id)
    params.push(tenantId, id)
    this.run(`UPDATE agent_instances SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`, params)
    return this.getAgent(tenantId, id)
  }

  markAgentDeleted(tenantId, id, now) {
    return this.run(
      'UPDATE agent_instances SET status = ?, deleted_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
      ['deleted', now, now, tenantId, id],
    )
  }

  // ---- sessions -------------------------------------------------------------

  insertSession(row) {
    this.run(
      `INSERT INTO sessions
       (id, tenant_id, application_id, principal_id, agent_profile_id, agent_instance_id, engine_type, engine_session_id, workspace_id, worker_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [
        row.id, row.tenant_id, row.application_id, row.principal_id, row.agent_profile_id, row.agent_instance_id,
        row.engine_type, row.engine_session_id, row.workspace_id, row.worker_id ?? null, row.title ?? '',
        row.created_at, row.updated_at,
      ],
    )
    return this.getSession(row.tenant_id, row.id)
  }

  sessionFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      session_id: row.id,
      tenant_id: row.tenant_id,
      application_id: row.application_id,
      principal_id: row.principal_id,
      agent_profile_id: row.agent_profile_id,
      agent_instance_id: row.agent_instance_id,
      engine_type: row.engine_type,
      engine_session_id: row.engine_session_id,
      workspace_id: row.workspace_id,
      worker_id: row.worker_id,
      title: row.title,
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_run_at: row.last_run_at,
      closed_at: row.closed_at,
      deleted_at: row.deleted_at,
    }
  }

  getSessionRow(tenantId, id) {
    return this.get('SELECT * FROM sessions WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL', [tenantId, id])
  }

  getSession(tenantId, id) {
    return this.sessionFromRow(this.getSessionRow(tenantId, id))
  }

  getSessionByEngineId(engineSessionId) {
    return this.get('SELECT * FROM sessions WHERE engine_session_id = ?', [engineSessionId])
  }

  listSessions({ tenantId, principalId, applicationId, agentId }) {
    const clauses = ['tenant_id = ?', 'principal_id = ?', 'deleted_at IS NULL']
    const params = [tenantId, principalId]
    if (applicationId) {
      clauses.push('application_id = ?')
      params.push(applicationId)
    }
    if (agentId) {
      clauses.push('agent_instance_id = ?')
      params.push(agentId)
    }
    return this.all(`SELECT * FROM sessions WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`, params)
      .map((row) => this.sessionFromRow(row))
  }

  updateSession(tenantId, id, fields) {
    const allowed = ['worker_id', 'title', 'status', 'updated_at', 'last_run_at', 'closed_at']
    const sets = []
    const params = []
    for (const key of allowed) {
      if (fields[key] !== undefined) {
        sets.push(`${key} = ?`)
        params.push(fields[key])
      }
    }
    if (!sets.length) return this.getSession(tenantId, id)
    params.push(tenantId, id)
    this.run(`UPDATE sessions SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`, params)
    return this.getSession(tenantId, id)
  }

  markSessionDeleted(tenantId, id, now) {
    return this.run(
      'UPDATE sessions SET status = ?, deleted_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
      ['deleted', now, now, tenantId, id],
    )
  }

  // ---- runs -----------------------------------------------------------------

  insertRun(row) {
    this.run(
      `INSERT INTO runs
       (id, tenant_id, application_id, principal_id, session_id, agent_instance_id, status, input_text, output_text, model, usage_json, tool_calls_json, error_json, cancel_requested, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id, row.tenant_id, row.application_id, row.principal_id, row.session_id, row.agent_instance_id,
        row.status, row.input_text, row.output_text ?? '', row.model ?? '', JSON.stringify(row.usage ?? {}),
        JSON.stringify(row.tool_calls ?? []), row.error ? JSON.stringify(row.error) : null,
        row.cancel_requested ? 1 : 0, row.created_at, row.updated_at,
      ],
    )
    return this.getRun(row.tenant_id, row.id)
  }

  runFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      run_id: row.id,
      tenant_id: row.tenant_id,
      application_id: row.application_id,
      principal_id: row.principal_id,
      session_id: row.session_id,
      agent_instance_id: row.agent_instance_id,
      status: row.status,
      input: row.input_text,
      output: row.output_text,
      model: row.model,
      usage: parseJson(row.usage_json, {}),
      tool_calls: parseJson(row.tool_calls_json, []),
      error: row.error_json ? parseJson(row.error_json, null) : null,
      cancel_requested: Boolean(row.cancel_requested),
      created_at: row.created_at,
      started_at: row.started_at,
      ended_at: row.ended_at,
      updated_at: row.updated_at,
    }
  }

  getRunRow(tenantId, id) {
    return this.get('SELECT * FROM runs WHERE tenant_id = ? AND id = ?', [tenantId, id])
  }

  getRun(tenantId, id) {
    return this.runFromRow(this.getRunRow(tenantId, id))
  }

  listRunsBySession(sessionId) {
    return this.all('SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC', [sessionId])
      .map((row) => this.runFromRow(row))
  }

  updateRun(tenantId, id, fields) {
    const map = {
      status: 'status',
      output_text: 'output_text',
      model: 'model',
      usage_json: 'usage_json',
      tool_calls_json: 'tool_calls_json',
      error_json: 'error_json',
      cancel_requested: 'cancel_requested',
      started_at: 'started_at',
      ended_at: 'ended_at',
      updated_at: 'updated_at',
    }
    const sets = []
    const params = []
    for (const [key, column] of Object.entries(map)) {
      if (fields[key] !== undefined) {
        sets.push(`${column} = ?`)
        params.push(fields[key])
      }
    }
    if (!sets.length) return this.getRun(tenantId, id)
    params.push(tenantId, id)
    this.run(`UPDATE runs SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`, params)
    return this.getRun(tenantId, id)
  }

  failInterruptedRuns(now) {
    const rows = this.all("SELECT id, tenant_id FROM runs WHERE status IN ('CREATED','QUEUED','RUNNING','WAITING_APPROVAL')")
    for (const row of rows) {
      this.updateRun(row.tenant_id, row.id, {
        status: 'FAILED',
        error_json: JSON.stringify({ code: 'SERVER_RESTARTED', message: 'runtime restarted before the run finished' }),
        ended_at: now,
        updated_at: now,
      })
    }
    return rows.length
  }

  // ---- events ---------------------------------------------------------------

  insertEvent(row) {
    const result = this.run(
      `INSERT INTO runtime_events (id, run_id, session_id, tenant_id, type, data_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.run_id, row.session_id, row.tenant_id, row.type, JSON.stringify(row.data ?? {}), row.created_at],
    )
    const seq = Number(result.lastInsertRowid)
    const saved = this.get('SELECT * FROM runtime_events WHERE seq = ?', [seq])
    return this.eventFromRow(saved)
  }

  eventFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      seq: Number(row.seq),
      type: row.type,
      run_id: row.run_id,
      session_id: row.session_id,
      tenant_id: row.tenant_id,
      data: parseJson(row.data_json, {}),
      timestamp: row.created_at,
      created_at: row.created_at,
    }
  }

  listEvents(runId, afterSeq = 0) {
    return this.all(
      'SELECT * FROM runtime_events WHERE run_id = ? AND seq > ? ORDER BY seq',
      [runId, Number(afterSeq) || 0],
    ).map((row) => this.eventFromRow(row))
  }

  listRunEvents(tenantId, runId, afterSeq = 0) {
    const runRow = this.getRunRow(tenantId, runId)
    if (!runRow) return null
    return this.listEvents(runId, afterSeq)
  }

  // ---- workers --------------------------------------------------------------

  insertWorker(row) {
    this.run(
      `INSERT INTO workers (id, tenant_id, engine_type, status, config_signature, workspace_id, pid, last_error, created_at, started_at, last_used_at, stopped_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id, row.tenant_id, row.engine_type ?? 'harness', row.status ?? 'idle', row.config_signature,
        row.workspace_id ?? null, row.pid ?? null, row.last_error ?? null, row.created_at,
        row.started_at ?? null, row.last_used_at ?? null, row.stopped_at ?? null, row.updated_at,
      ],
    )
    return this.getWorker(row.tenant_id, row.id)
  }

  workerFromRow(row) {
    if (!row) return null
    return {
      id: row.id,
      worker_id: row.id,
      tenant_id: row.tenant_id,
      engine_type: row.engine_type,
      status: row.status,
      config_signature: row.config_signature,
      workspace_id: row.workspace_id,
      pid: row.pid,
      last_error: row.last_error,
      created_at: row.created_at,
      started_at: row.started_at,
      last_used_at: row.last_used_at,
      stopped_at: row.stopped_at,
      updated_at: row.updated_at,
    }
  }

  findWorkerByKey(tenantId, signature, workspaceId) {
    const row = workspaceId
      ? this.get(
        'SELECT * FROM workers WHERE tenant_id = ? AND config_signature = ? AND workspace_id = ? ORDER BY created_at DESC LIMIT 1',
        [tenantId, signature, workspaceId],
      )
      : this.get(
        'SELECT * FROM workers WHERE tenant_id = ? AND config_signature = ? AND workspace_id IS NULL ORDER BY created_at DESC LIMIT 1',
        [tenantId, signature],
      )
    return this.workerFromRow(row)
  }

  getWorkerRow(tenantId, id) {
    return this.get('SELECT * FROM workers WHERE tenant_id = ? AND id = ?', [tenantId, id])
  }

  getWorker(tenantId, id) {
    return this.workerFromRow(this.getWorkerRow(tenantId, id))
  }

  listWorkers(tenantId) {
    return this.all('SELECT * FROM workers WHERE tenant_id = ? ORDER BY created_at DESC', [tenantId])
      .map((row) => this.workerFromRow(row))
  }

  updateWorker(tenantId, id, fields) {
    const allowed = ['status', 'pid', 'last_error', 'started_at', 'last_used_at', 'stopped_at', 'updated_at', 'workspace_id']
    const sets = []
    const params = []
    for (const key of allowed) {
      if (fields[key] !== undefined) {
        sets.push(`${key} = ?`)
        params.push(fields[key])
      }
    }
    if (!sets.length) return this.getWorker(tenantId, id)
    params.push(tenantId, id)
    this.run(`UPDATE workers SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`, params)
    return this.getWorker(tenantId, id)
  }

  // ---- sandboxes ------------------------------------------------------------

  insertSandbox(row) {
    this.run(
      `INSERT INTO sandboxes (id, tenant_id, worker_id, provider, mode, status, spec_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      [row.id, row.tenant_id, row.worker_id ?? null, row.provider ?? 'local', row.mode ?? 'workspace-write', JSON.stringify(row.spec ?? {}), row.created_at, row.updated_at],
    )
    return this.get('SELECT * FROM sandboxes WHERE id = ?', [row.id])
  }

  listSandboxes(tenantId) {
    return this.all('SELECT * FROM sandboxes WHERE tenant_id = ? ORDER BY created_at DESC', [tenantId])
      .map((row) => ({
        id: row.id,
        tenant_id: row.tenant_id,
        worker_id: row.worker_id,
        provider: row.provider,
        mode: row.mode,
        status: row.status,
        spec: parseJson(row.spec_json, {}),
        created_at: row.created_at,
        updated_at: row.updated_at,
      }))
  }

  // ---- usage ----------------------------------------------------------------

  insertUsage(row) {
    this.run(
      `INSERT INTO usage_records (id, tenant_id, application_id, principal_id, run_id, session_id, agent_instance_id, model, input_tokens, output_tokens, total_tokens, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id, row.tenant_id, row.application_id, row.principal_id, row.run_id, row.session_id,
        row.agent_instance_id, row.model ?? '', row.input_tokens ?? 0, row.output_tokens ?? 0,
        row.total_tokens ?? 0, row.created_at,
      ],
    )
    return row
  }

  listUsage(tenantId, limit = 100) {
    return this.all('SELECT * FROM usage_records WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?', [tenantId, limit])
  }
}

export function requireFound(value, code, message, status = 404) {
  if (!value) throw new PlatformError(code, message, status)
  return value
}

export { parseJson, str }
