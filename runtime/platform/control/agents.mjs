import { PlatformError } from '../lib/errors.mjs'
import { createHash } from 'node:crypto'
import { newId, nowIso } from '../lib/ids.mjs'
import { requireOwner } from './auth.mjs'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function requireName(value, field = 'name') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PlatformError('VALIDATION_ERROR', `${field} must be a non-empty string`, 400, { field })
  }
  return value.trim()
}

function stringArray(value, field) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new PlatformError('VALIDATION_ERROR', `${field} must be an array of non-empty strings`, 400, { field })
  }
  return [...new Set(value.map((item) => item.trim()))]
}

function policyObject(value, field) {
  if (value === undefined || value === null) return {}
  if (!isObject(value)) throw new PlatformError('VALIDATION_ERROR', `${field} must be an object`, 400, { field })
  return { ...value }
}

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

export class ProfileManager {
  constructor({ store, config, skills }) {
    this.store = store
    this.config = config
    this.skills = skills
  }

  async normalizeConfig(ctx, config) {
    const merged = { ...(isObject(config) ? config : {}) }
    const engineType = merged.engine_type ?? 'harness'
    if (engineType !== 'harness') {
      throw new PlatformError('UNSUPPORTED_ENGINE', `engine_type ${engineType} is not supported in V0.1`, 400, { field: 'engine_type' })
    }
    const systemPrompt = merged.system_prompt === undefined ? '' : merged.system_prompt
    if (typeof systemPrompt !== 'string') {
      throw new PlatformError('VALIDATION_ERROR', 'system_prompt must be a string', 400, { field: 'system_prompt' })
    }
    const modelRef = merged.model_ref === undefined || merged.model_ref === null || merged.model_ref === ''
      ? null
      : requireName(merged.model_ref, 'model_ref')
    if (modelRef) {
      if (!this.store.getModel(ctx.tenant_id, modelRef)) {
        throw new PlatformError('VALIDATION_ERROR', 'model_ref does not exist in this tenant', 400, { field: 'model_ref' })
      }
    } else if (!this.config.defaultModel) {
      throw new PlatformError('VALIDATION_ERROR', 'model_ref is required (no platform default model configured)', 400, { field: 'model_ref' })
    }
    const skillRefs = stringArray(merged.skill_refs, 'skill_refs')
    for (const skillId of skillRefs) {
      const row = this.store.getSkillRow(ctx.tenant_id, skillId)
      if (!row) {
        throw new PlatformError('VALIDATION_ERROR', `skill_ref ${skillId} does not exist in this tenant`, 400, { field: 'skill_refs' })
      }
      await this.skills.resolveForExecution(ctx.tenant_id, row)
    }
    const mcpRefs = stringArray(merged.mcp_refs, 'mcp_refs')
    for (const mcpId of mcpRefs) {
      if (!this.store.getMcpServerRow(ctx.tenant_id, mcpId)) {
        throw new PlatformError('VALIDATION_ERROR', `mcp_ref ${mcpId} does not exist in this tenant`, 400, { field: 'mcp_refs' })
      }
    }
    const toolPolicy = policyObject(merged.tool_policy, 'tool_policy')
    for (const key of ['allow', 'deny']) {
      if (toolPolicy[key] !== undefined) {
        toolPolicy[key] = stringArray(toolPolicy[key], `tool_policy.${key}`)
      }
    }
    const sandboxPolicy = policyObject(merged.sandbox_policy, 'sandbox_policy')
    if (sandboxPolicy.mode !== undefined && !SANDBOX_MODES.has(sandboxPolicy.mode)) {
      throw new PlatformError('VALIDATION_ERROR', 'sandbox_policy.mode must be read-only, workspace-write, or danger-full-access', 400, { field: 'sandbox_policy.mode' })
    }
    return {
      engine_type: engineType,
      system_prompt: systemPrompt,
      model_ref: modelRef,
      skill_refs: skillRefs,
      mcp_refs: mcpRefs,
      tool_policy: toolPolicy,
      permission_policy: policyObject(merged.permission_policy, 'permission_policy'),
      sandbox_policy: sandboxPolicy,
      resource_limits: policyObject(merged.resource_limits, 'resource_limits'),
    }
  }

  bindingsFor(config) {
    const bindings = []
    if (config.model_ref) bindings.push({ resource_type: 'model', resource_id: config.model_ref })
    for (const id of config.skill_refs ?? []) bindings.push({ resource_type: 'skill', resource_id: id })
    for (const id of config.mcp_refs ?? []) bindings.push({ resource_type: 'mcp_server', resource_id: id })
    return bindings
  }

  async create(ctx, body) {
    const name = requireName(body.name)
    const description = typeof body.description === 'string' ? body.description : ''
    const config = await this.normalizeConfig(ctx, body.config ?? body)
    const id = newId('apro')
    const now = nowIso()
    const profile = this.store.tx(() => {
      const created = this.store.insertProfile({
        id,
        tenant_id: ctx.tenant_id,
        name,
        description,
        version: 1,
        config,
        created_at: now,
        updated_at: now,
      })
      this.store.addBindings(ctx.tenant_id, 'agent_profile', id, 1, this.bindingsFor(config), now)
      return created
    })
    return profile
  }

  /**
   * Profiles reference resources by id, so deleting a referenced resource is
   * allowed once acknowledged — the profile then reports itself as needing
   * repair instead of failing with an opaque error at chat time.
   */
  decorate(ctx, profile) {
    if (!profile) return profile
    const config = profile.config || {}
    const issues = []
    if (config.model_ref) {
      const model = this.store.getModel(ctx.tenant_id, config.model_ref)
      if (!model) {
        issues.push({ kind: 'model', id: config.model_ref, message: `引用的模型（${config.model_ref}）已被删除` })
      } else if (model.auth_mode !== 'none' && model.credential_id && !this.store.getCredential(ctx.tenant_id, model.credential_id)) {
        issues.push({ kind: 'credential', id: model.credential_id, message: `模型「${model.name}」绑定的凭据已被删除` })
      }
    } else if (!this.config.defaultModel) {
      issues.push({ kind: 'model', id: null, message: '未绑定模型，且平台没有默认模型' })
    }
    for (const skillId of config.skill_refs ?? []) {
      if (!this.store.getSkill(ctx.tenant_id, skillId)) {
        issues.push({ kind: 'skill', id: skillId, message: `引用的 Skill（${skillId}）已被删除` })
      }
    }
    for (const mcpId of config.mcp_refs ?? []) {
      const server = this.store.getMcpServer(ctx.tenant_id, mcpId)
      if (!server) {
        issues.push({ kind: 'mcp_server', id: mcpId, message: `引用的 MCP Server（${mcpId}）已被删除` })
        continue
      }
      if (server.auth?.credential_id && !this.store.getCredential(ctx.tenant_id, server.auth.credential_id)) {
        issues.push({ kind: 'credential', id: server.auth.credential_id, message: `MCP Server「${server.name}」的凭据已被删除` })
      }
      const tools = server.tools || []
      if (tools.length && !tools.some((tool) => tool.enabled !== false)) {
        issues.push({ kind: 'mcp_server', id: mcpId, message: `MCP Server「${server.name}」没有已授权的工具` })
      }
    }
    return {
      ...profile,
      state: issues.length ? 'needs_repair' : 'ready',
      issues,
    }
  }

  list(ctx) {
    return this.store.listProfiles(ctx.tenant_id).map((profile) => this.decorate(ctx, profile))
  }

  get(ctx, id) {
    return this.decorate(ctx, requireOwner(this.store.getProfile(ctx.tenant_id, id), ctx, { code: 'AGENT_PROFILE_NOT_FOUND' }))
  }

  getVersion(ctx, id, version) {
    this.get(ctx, id)
    const number = Number(version)
    if (!Number.isInteger(number) || number < 1) {
      throw new PlatformError('VALIDATION_ERROR', 'version must be a positive integer', 400)
    }
    return requireOwner(this.store.getProfileVersion(ctx.tenant_id, id, number), ctx, { code: 'AGENT_PROFILE_VERSION_NOT_FOUND' })
  }

  async update(ctx, id, body) {
    const existing = this.get(ctx, id)
    const hasConfigObject = isObject(body.config)
    const incoming = { ...existing.config }
    if (hasConfigObject) {
      Object.assign(incoming, body.config)
    } else {
      for (const key of ['engine_type', 'system_prompt', 'model_ref', 'skill_refs', 'mcp_refs', 'tool_policy', 'permission_policy', 'sandbox_policy', 'resource_limits']) {
        if (body[key] !== undefined) incoming[key] = body[key]
      }
    }
    const name = body.name === undefined ? existing.name : requireName(body.name)
    const description = body.description === undefined ? existing.description : String(body.description)
    const config = await this.normalizeConfig(ctx, incoming)
    const version = existing.current_version + 1
    const now = nowIso()
    return this.store.tx(() => {
      this.store.insertProfileVersion({
        profile_id: id,
        version,
        tenant_id: ctx.tenant_id,
        config,
        created_at: now,
      })
      this.store.addBindings(ctx.tenant_id, 'agent_profile', id, version, this.bindingsFor(config), now)
      return this.store.updateProfileRow(ctx.tenant_id, id, { name, description, version, updated_at: now })
    })
  }

  delete(ctx, id) {
    this.get(ctx, id)
    this.store.markProfileDeleted(ctx.tenant_id, id, nowIso())
    return { deleted: true, id }
  }
}

export class AgentManager {
  constructor({ store, config, profiles, skills, workspaces, adapter }) {
    this.store = store
    this.config = config
    this.profiles = profiles
    this.skills = skills
    this.workspaces = workspaces
    this.adapter = adapter
  }

  async buildSpec(ctx, profile) {
    const config = profile.config || {}
    // Chat-first sessions use an internal profile; talk about the user's choice.
    const ownerLabel = String(profile.name || '').startsWith('__chat__')
      ? '聊天页当前选择'
      : `Agent Profile「${profile.name}」`
    let model = null
    if (config.model_ref) {
      const row = this.store.getModelRow(ctx.tenant_id, config.model_ref)
      if (!row) {
        throw new PlatformError(
          'PROFILE_NEEDS_REPAIR',
          `${ownerLabel}引用的模型（${config.model_ref}）已被删除，请重新绑定或选择模型后再发送`,
          409,
          { profile_id: profile.id, kind: 'model', resource_id: config.model_ref },
        )
      }
      const params = JSON.parse(row.parameters_json || '{}')
      model = {
        ref: row.id,
        name: row.name,
        provider: row.provider,
        api: row.api,
        model: row.model,
        base_url: row.base_url,
        credential_id: row.credential_id,
        auth_mode: params.auth_mode === 'none' ? 'none' : 'key',
        context_window: row.context_window ?? params.context_window ?? null,
        max_output: row.max_output ?? params.max_output ?? null,
        thinking_format: params.thinking_format ?? params.thinkingFormat ?? null,
        parameters: params,
      }
    } else if (this.config.defaultModel) {
      const fallback = this.config.defaultModel
      model = {
        ref: null,
        name: fallback.model,
        provider: fallback.provider,
        api: 'openai-completions',
        model: fallback.model,
        base_url: fallback.baseUrl,
        credential_id: null,
        use_platform_default_key: true,
        context_window: fallback.contextWindow ?? null,
        max_output: fallback.maxOutput ?? null,
        thinking_format: fallback.thinkingFormat ?? null,
        parameters: {},
      }
    }
    if (!model) throw new PlatformError('MODEL_REQUIRED', 'agent profile has no model_ref', 400)
    const skills = []
    for (const skillId of config.skill_refs ?? []) {
        const row = this.store.getSkillRow(ctx.tenant_id, skillId)
        if (!row) {
          throw new PlatformError(
            'PROFILE_NEEDS_REPAIR',
            `${ownerLabel}引用的 Skill（${skillId}）已被删除，请移除或重新选择 Skill`,
            409,
            { profile_id: profile.id, kind: 'skill', resource_id: skillId },
          )
        }
      skills.push(await this.skills.resolveForExecution(ctx.tenant_id, row))
    }
    const mcpServers = []
    for (const mcpId of config.mcp_refs ?? []) {
      const row = this.store.getMcpServerRow(ctx.tenant_id, mcpId)
      if (!row) {
        throw new PlatformError(
          'PROFILE_NEEDS_REPAIR',
          `${ownerLabel}引用的 MCP Server（${mcpId}）已被删除，请移除或重新选择 MCP Server`,
          409,
          { profile_id: profile.id, kind: 'mcp_server', resource_id: mcpId },
        )
      }
      mcpServers.push({
        id: row.id,
        name: row.name,
        transport: row.transport,
        config: JSON.parse(row.config_json || '{}'),
        auth: JSON.parse(row.auth_json || '{"type":"none"}'),
        tools: JSON.parse(row.tools_json || '[]'),
      })
    }
    return {
      engine_type: config.engine_type || 'harness',
      profile: { id: profile.id, version: profile.current_version },
      system_prompt: config.system_prompt || '',
      model,
      skills,
      mcp_servers: mcpServers,
      tool_policy: config.tool_policy || {},
      permission_policy: config.permission_policy || {},
      sandbox_policy: { ...(config.sandbox_policy || {}), mode: config.sandbox_policy?.mode || 'workspace-write' },
      resource_limits: config.resource_limits || {},
    }
  }

  async create(ctx, body) {
    const profileId = typeof body.profile_id === 'string' && body.profile_id.trim() ? body.profile_id.trim() : ''
    if (!profileId) throw new PlatformError('VALIDATION_ERROR', 'profile_id is required', 400, { field: 'profile_id' })
    const profile = this.profiles.get(ctx, profileId)
    const spec = await this.buildSpec(ctx, profile)
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : `${profile.name} agent`
    const id = newId('agt')
    const workspace = await this.workspaces.create(ctx, { agent_instance_id: id })
    const now = nowIso()
    const agent = this.store.insertAgent({
      id,
      tenant_id: ctx.tenant_id,
      application_id: ctx.application_id,
      principal_id: ctx.principal_id,
      agent_profile_id: profile.id,
      profile_version: profile.current_version,
      name,
      workspace_id: workspace.id,
      spec,
      created_at: now,
      updated_at: now,
    })
    await this.adapter.createAgent({
      agentId: id,
      tenantId: ctx.tenant_id,
      spec,
      workspacePath: workspace.path,
      workspaceId: workspace.id,
    })
    return agent
  }

  /**
   * Chat without a user-visible Agent Profile: the console sends the model and
   * the skills/MCP servers picked for this conversation, and the runtime keeps
   * one internal profile + agent per exact combination.
   */
  async ensureChatAgent(ctx, { model_ref, skill_refs = [], mcp_refs = [] }) {
    const signature = createHash('sha256')
      .update(JSON.stringify({
        model_ref,
        skills: [...new Set(skill_refs)].sort(),
        mcp: [...new Set(mcp_refs)].sort(),
      }))
      .digest('hex')
      .slice(0, 12)
    const name = `chat-${signature}`
    const existing = this.store.findAgentByName(ctx.tenant_id, ctx.principal_id, name)
    if (existing) {
      // Re-validate and refresh the stored spec: the model/skill/MCP picked
      // earlier may have been edited or deleted since the agent was created.
      const spec = await this.buildSpec(ctx, this.profiles.get(ctx, existing.agent_profile_id))
      const current = this.store.getAgentSpec(ctx.tenant_id, existing.id)
      if (JSON.stringify(current) !== JSON.stringify(spec)) {
        this.store.updateAgent(ctx.tenant_id, existing.id, {
          spec_json: JSON.stringify(spec),
          updated_at: nowIso(),
        })
      }
      return { ...existing, reused: true }
    }
    const profile = await this.profiles.create(ctx, {
      name: `__chat__${signature}`,
      description: '自动生成的聊天执行配置',
      config: {
        engine_type: 'harness',
        system_prompt: '',
        model_ref,
        skill_refs: [...new Set(skill_refs)],
        mcp_refs: [...new Set(mcp_refs)],
      },
    })
    const agent = await this.create(ctx, { profile_id: profile.id, name })
    return { ...agent, reused: false }
  }

  list(ctx) {
    return this.store.listAgents({
      tenantId: ctx.tenant_id,
      principalId: ctx.principal_id,
      applicationId: ctx.application_id,
    })
  }

  getRow(ctx, id) {
    const row = this.store.getAgentRow(ctx.tenant_id, id)
    if (!row || row.principal_id !== ctx.principal_id) {
      throw new PlatformError('AGENT_NOT_FOUND', 'agent not found', 404)
    }
    return row
  }

  get(ctx, id) {
    return this.store.agentFromRow(this.getRow(ctx, id))
  }

  async hydrate(row) {
    const workspace = this.store.getWorkspace(row.tenant_id, row.workspace_id)
    if (!workspace) throw new PlatformError('WORKSPACE_NOT_FOUND', 'agent workspace is missing', 409)
    const spec = JSON.parse(row.spec_json || '{}')
    return this.adapter.createAgent({
      agentId: row.id,
      tenantId: row.tenant_id,
      spec,
      workspacePath: workspace.path,
      workspaceId: row.workspace_id,
    })
  }

  markDeleted(ctx, id) {
    const now = nowIso()
    this.store.markAgentDeleted(ctx.tenant_id, id, now)
    return { deleted: true, id }
  }
}
