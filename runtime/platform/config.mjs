import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RUNTIME_DIR = path.resolve(HERE, '..')
const PROJECT_ROOT = path.resolve(RUNTIME_DIR, '..')

const envFlag = (value) => /^(1|true|yes|on)$/i.test(String(value ?? ''))

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.PLATFORM_DATA_DIR || path.join(RUNTIME_DIR, 'data', 'platform'))
  const basePatches = (env.PLATFORM_PATCHES || env.RUNTIME_PATCHES || '')
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean)
  const defaultPatches = [path.join(RUNTIME_DIR, 'runtime.patch.yml')]
  return {
    serviceName: 'agent-runtime-platform',
    version: '0.1.0',
    port: Number(env.PLATFORM_PORT || 8790),
    bind: env.PLATFORM_BIND || '127.0.0.1',
    token: env.PLATFORM_TOKEN || '',
    // Browser access to /v1 is opt-in: empty means no CORS headers at all.
    corsOrigins: (env.PLATFORM_CORS_ORIGINS || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    // Tenant context baked into the local web console at /.
    uiTenantId: env.PLATFORM_UI_TENANT_ID || 'tn_default',
    uiApplicationId: env.PLATFORM_UI_APPLICATION_ID || 'app_default',
    uiPrincipalId: env.PLATFORM_UI_PRINCIPAL_ID || 'pr_default',
    dataDir,
    dbFile: env.PLATFORM_DB_FILE || path.join(dataDir, 'runtime.db'),
    encryptionKey: env.PLATFORM_ENCRYPTION_KEY || '',
    dshHome: path.resolve(env.PLATFORM_DSH_HOME || path.join(dataDir, 'dsh-home')),
    sdkClient: path.resolve(env.PLATFORM_SDK_CLIENT || path.join(PROJECT_ROOT, 'repo/packages/sdk/client/lib/index.js')),
    cliBin: path.resolve(env.PLATFORM_CLI_BIN || path.join(PROJECT_ROOT, 'repo/apps/cli/lib/bin.js')),
    profile: env.PLATFORM_PROFILE || 'sdk',
    basePatches: basePatches.length ? basePatches : defaultPatches,
    provider: env.PLATFORM_PROVIDER || 'relay',
    maxProcesses: Number(env.PLATFORM_MAX_PROCESSES || 4),
    idleMs: Number(env.PLATFORM_WORKER_IDLE_MS || 900000),
    initTimeoutMs: Number(env.PLATFORM_INIT_TIMEOUT_MS || 90000),
    warmup: envFlag(env.PLATFORM_WARMUP),
    defaultModel: env.LLM_BASE_URL || env.LLM_MODEL
      ? {
          provider: 'relay',
          api: env.LLM_API || 'openai-completions',
          model: env.LLM_MODEL || 'deepseek-chat',
          baseUrl: env.LLM_BASE_URL || 'https://api.deepseek.com/v1',
          apiKey: env.LLM_API_KEY || '',
          contextWindow: env.LLM_CONTEXT_WINDOW ? Number(env.LLM_CONTEXT_WINDOW) : undefined,
          maxOutput: env.LLM_MAX_OUTPUT ? Number(env.LLM_MAX_OUTPUT) : undefined,
          thinkingFormat: env.LLM_THINKING_FORMAT || undefined,
        }
      : null,
    toolPlugins: [
      'tool-working-directory',
      'tool-bash',
      'tool-pwsh',
      'tool-jobs',
      'tool-fs',
      'tool-fs-search',
      'tool-skill',
      'tool-subagent-control',
      'tool-subagent-list-agents',
      'tool-subagent',
      'tool-subagent-fork',
      'tool-workflow',
      'tool-result-pruner',
      'tool-todo',
      'tool-goal',
      'tool-web',
      'tool-plugin-manager',
    ],
  }
}

export { PROJECT_ROOT, RUNTIME_DIR }
