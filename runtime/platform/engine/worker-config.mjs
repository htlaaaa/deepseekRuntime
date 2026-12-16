import { createHash } from 'node:crypto'
import { cp, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { materializeMcpEngineConfig } from '../control/resources.mjs'
import { PlatformError } from '../lib/errors.mjs'
import { safeSegment } from '../lib/ids.mjs'

const TOOL_ALIASES = {
  shell: ['tool-bash', 'tool-pwsh'],
  bash: ['tool-bash'],
  pwsh: ['tool-pwsh'],
  fs: ['tool-fs', 'tool-fs-search'],
  files: ['tool-fs', 'tool-fs-search'],
  subagent: ['tool-subagent', 'tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent-fork'],
  skill: ['tool-skill'],
  skills: ['tool-skill'],
  web: ['tool-web'],
  todo: ['tool-todo'],
  goal: ['tool-goal'],
  workflow: ['tool-workflow'],
  jobs: ['tool-jobs'],
  working_directory: ['tool-working-directory'],
  cwd: ['tool-working-directory'],
}

export function disabledToolPlugins(toolPolicy, knownPlugins) {
  const known = new Set(knownPlugins)
  const expand = (names) => {
    const out = new Set()
    if (!Array.isArray(names)) return out
    for (const raw of names) {
      const name = String(raw ?? '').trim()
      if (!name) continue
      if (name.startsWith('tool-')) {
        if (known.has(name)) out.add(name)
        continue
      }
      const alias = TOOL_ALIASES[name] ?? [`tool-${name}`]
      for (const id of alias) if (known.has(id)) out.add(id)
    }
    return out
  }
  const denied = expand(toolPolicy?.deny)
  const allowed = expand(toolPolicy?.allow)
  if (allowed.size > 0) {
    for (const id of known) {
      if (!allowed.has(id)) denied.add(id)
    }
  }
  return [...denied].sort()
}

export function materializeExecutionSpec({ spec, tenantId, credentials, config, workspacePath }) {
  if (!spec || typeof spec !== 'object') {
    throw new PlatformError('INVALID_AGENT_SPEC', 'agent instance has no execution spec', 500)
  }
  const modelSpec = spec.model
  if (!modelSpec || !modelSpec.model || !modelSpec.base_url) {
    throw new PlatformError('MODEL_REQUIRED', '执行配置缺少可用的模型（model / base_url），请到「Agent Profile」绑定模型', 400, {
      stage: 'materialize',
    })
  }
  let apiKey = ''
  if (modelSpec.credential_id) {
    try {
      apiKey = credentials.resolveString(tenantId, modelSpec.credential_id)
    } catch (error) {
      throw new PlatformError(
        'MODEL_CREDENTIAL_MISSING',
        `模型「${modelSpec.name || modelSpec.model}」绑定的凭据（${modelSpec.credential_id}）不存在或无法解密，请到「模型提供商」重新绑定 API Key（${error?.message ?? error}）`,
        409,
        { stage: 'materialize', credential_id: modelSpec.credential_id },
      )
    }
  } else if (modelSpec.use_platform_default_key && config.defaultModel) {
    apiKey = config.defaultModel.apiKey || ''
  }
  const noAuth = modelSpec.auth_mode === 'none'
  if (!apiKey && noAuth) {
    // Ollama / vLLM style endpoints ignore Authorization, but the engine's
    // provider route insists on a credential value; hand it a placeholder that
    // is never treated as a real secret.
    apiKey = 'no-auth-required'
  }
  if (!apiKey) {
    throw new PlatformError(
      'MODEL_CREDENTIAL_MISSING',
      `模型「${modelSpec.name || modelSpec.model}」还没有 API Key：请到「模型」页在 API Key 栏填写（会自动存为凭据）或选择已有凭据；无鉴权的本机端点可勾选「无需鉴权」`,
      409,
      { stage: 'materialize', model_ref: modelSpec.ref ?? null },
    )
  }
  const model = {
    ref: modelSpec.ref ?? null,
    provider: modelSpec.provider || config.provider || 'relay',
    api: modelSpec.api || 'openai-completions',
    model: modelSpec.model,
    base_url: modelSpec.base_url,
    api_key: apiKey,
    auth_mode: noAuth ? 'none' : 'key',
    context_window: modelSpec.context_window ?? null,
    max_output: modelSpec.max_output ?? null,
    thinking_format: modelSpec.thinking_format ?? null,
    parameters: modelSpec.parameters ?? {},
  }
  const mcpEngineConfigs = (spec.mcp_servers || []).map((server) =>
    materializeMcpEngineConfig(credentials, tenantId, server))
  const skills = (spec.skills || []).map((skill) => ({
    id: skill.id,
    name: skill.name,
    version: skill.version,
    path: skill.path,
  }))
  const sandboxMode = spec.sandbox_policy?.mode || 'workspace-write'
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandboxMode)) {
    throw new PlatformError('INVALID_SANDBOX_MODE', `unsupported sandbox mode ${sandboxMode}`, 400)
  }
  const toolPolicy = {
    allow: Array.isArray(spec.tool_policy?.allow) ? spec.tool_policy.allow : [],
    deny: Array.isArray(spec.tool_policy?.deny) ? spec.tool_policy.deny : [],
  }
  const resourceLimits = spec.resource_limits ?? {}
  const maxOutput = Number(resourceLimits.max_output_tokens ?? model.max_output ?? 0) || null
  const signature = createHash('sha256')
    .update(JSON.stringify({
      engine_type: spec.engine_type || 'harness',
      profile: spec.profile ?? null,
      system_prompt: spec.system_prompt ?? '',
      model: { ...model, api_key: createHash('sha256').update(apiKey).digest('hex') },
      max_output: maxOutput,
      skills: skills.map(({ id, name, path: skillPath }) => ({ id, name, path: skillPath })),
      mcp: mcpEngineConfigs.map((item) => item.engine_config),
      sandbox_mode: sandboxMode,
      permission_policy: spec.permission_policy ?? {},
      tool_policy: toolPolicy,
      resource_limits: resourceLimits,
      workspace_path: workspacePath,
    }))
    .digest('hex')
  return {
    signature,
    system_prompt: spec.system_prompt ?? '',
    model: { ...model, max_output: maxOutput },
    skills,
    mcp_engine_configs: mcpEngineConfigs,
    sandbox_mode: sandboxMode,
    tool_policy: toolPolicy,
    resource_limits: resourceLimits,
  }
}

export function buildWorkerPatch(materialized, { stagedSkillsDir, config }) {
  const lines = ['# generated by agent-runtime-platform worker scheduler; contains no secrets']
  const prompt = materialized.system_prompt
  if (typeof prompt === 'string' && prompt.trim()) {
    lines.push('- id: system-prompt', '  config:', `    personaPrefix: ${JSON.stringify(prompt)}`)
  }
  lines.push(
    '- id: skill-filesystem',
    '  config:',
    '    includeDefaultRoots: false',
    `    customSkillDirs: [${JSON.stringify(stagedSkillsDir)}]`,
  )
  lines.push('- id: approval', '  config:', '    policy: never')
  const disabled = disabledToolPlugins(materialized.tool_policy, config.toolPlugins)
  for (const id of disabled) {
    lines.push(`- id: ${id}`, '  disabled: true')
  }
  if (materialized.mcp_engine_configs.length) {
    lines.push('- insert:')
    materialized.mcp_engine_configs.forEach((_item, index) => {
      lines.push(
        `    - id: mcp-srv-${index}`,
        "      name: '@deepseek-ai/dsh-mcp-client'",
        `      config: !!js "JSON.parse(process.env.DSRT_MCP_${index}_CONFIG || '{}')"`,
      )
    })
  }
  return `${lines.join('\n')}\n`
}

const ENGINE_ENV_PREFIX = /^(LLM_|MCP_|DSH_|DEEPSEEK_|DSRT_|RUNTIME_|PLATFORM_|OPENAI_|ANTHROPIC_)/i
const SECRET_ENV_SUFFIX = /(TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|CREDENTIAL|PRIVATE_KEY)$/i

export function buildWorkerEnv({ materialized, config, sessionRoot, workspacePath }) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (ENGINE_ENV_PREFIX.test(key)) continue
    if (SECRET_ENV_SUFFIX.test(key)) continue
    env[key] = value
  }
  env.DSH_HOME = config.dshHome
  env.DSH_SESSION_ROOT = sessionRoot
  env.DSH_CWD = workspacePath
  env.NODE_NO_WARNINGS = '1'
  env.DSH_PERMISSION_MODE = materialized.sandbox_mode
  env.LLM_BASE_URL = materialized.model.base_url
  env.LLM_API_KEY = materialized.model.api_key
  env.LLM_MODEL = materialized.model.model
  env.LLM_API = materialized.model.api || 'openai-completions'
  env.LLM_DISPLAY_NAME = materialized.model.name || materialized.model.model
  // supportsFinishReason is an openai-completions compat switch; other provider
  // protocols reject switches they cannot read, so only relay-style APIs use it.
  if (env.LLM_API !== 'openai-completions') env.LLM_COMPAT = 'none'
  if (materialized.model.context_window) env.LLM_CONTEXT_WINDOW = String(materialized.model.context_window)
  if (materialized.model.max_output) env.LLM_MAX_OUTPUT = String(materialized.model.max_output)
  if (materialized.model.thinking_format) env.LLM_THINKING_FORMAT = String(materialized.model.thinking_format)
  materialized.mcp_engine_configs.forEach((item, index) => {
    env[`DSRT_MCP_${index}_CONFIG`] = JSON.stringify(item.engine_config)
  })
  return env
}

// Windows keeps directory junctions/handles alive briefly after a worker child
// exits; fs.rm retries ENOTEMPTY/EBUSY/EPERM when told to.
async function removeTree(target) {
  await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
}

export async function stageSkills(workerDir, skills) {
  // Always copy: Windows junctions cannot be removed reliably while a worker
  // child still holds them, and the engine's skill scanner ignores reparse
  // points, which would hide a linked skill from the catalog.
  const root = path.join(workerDir, 'skills')
  await removeTree(root)
  await mkdir(root, { recursive: true })
  for (const skill of skills) {
    const dest = path.join(root, safeSegment(skill.name, skill.id))
    await cp(skill.path, dest, { recursive: true, force: true })
  }
  return root
}
