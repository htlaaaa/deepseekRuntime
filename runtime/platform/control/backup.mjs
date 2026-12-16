import { statSync } from 'node:fs'

const sizeOf = (file) => {
  try {
    return statSync(file).size
  } catch {
    return null
  }
}

const count = (store, sql, params) => Number(store.get(sql, params)?.c ?? 0)

/**
 * Everything the console shows lives in one SQLite file plus the DSH session
 * files under the data directory. This reports where that is, so "restart and
 * keep my data" is verifiable rather than assumed.
 */
export function storageInfo({ store, config, ctx }) {
  const tenantId = ctx.tenant_id
  const principalId = ctx.principal_id
  const counts = {
    users: count(store, 'SELECT COUNT(*) c FROM users WHERE status != ?', ['deleted']),
    models: count(store, 'SELECT COUNT(*) c FROM model_configs WHERE tenant_id = ? AND status != ?', [tenantId, 'deleted']),
    credentials: count(store, 'SELECT COUNT(*) c FROM credentials WHERE tenant_id = ? AND status != ?', [tenantId, 'deleted']),
    skills: count(store, 'SELECT COUNT(*) c FROM skills WHERE tenant_id = ? AND status != ?', [tenantId, 'deleted']),
    mcp_servers: count(store, 'SELECT COUNT(*) c FROM mcp_servers WHERE tenant_id = ? AND status != ?', [tenantId, 'deleted']),
    sessions: count(store, 'SELECT COUNT(*) c FROM sessions WHERE tenant_id = ? AND principal_id = ? AND deleted_at IS NULL', [tenantId, principalId]),
    runs: count(store, 'SELECT COUNT(*) c FROM runs WHERE tenant_id = ? AND principal_id = ?', [tenantId, principalId]),
    api_keys: count(store, 'SELECT COUNT(*) c FROM api_keys WHERE tenant_id = ? AND user_id = ? AND status = ?', [tenantId, ctx.user?.id ?? principalId, 'active']),
  }
  return {
    data_dir: config.dataDir,
    db_file: config.dbFile,
    db_bytes: sizeOf(config.dbFile),
    dsh_home: config.dshHome,
    counts,
    durability: '用户、模型、Skill、MCP、会话和消息都写在本机 SQLite（runtime.db）与会话文件里，进程重启或机器重启后仍然存在。',
    backup: {
      export_path: '/v1/backup/export',
      includes: ['模型（端点 / 协议 / 模型名）', 'Skill 元数据', 'MCP Server 配置', '凭据名称与来源（不含密钥明文）', '会话与全部消息记录'],
      excludes: 'API Key 加密保存在本机数据库，导出文件里不含明文；换机器恢复后重新填写 Key 即可。',
    },
  }
}

/** A portable JSON snapshot of the caller's own resources and history. */
export function exportBackup({ store, config, ctx }) {
  const sessions = store.listSessions({
    tenantId: ctx.tenant_id,
    principalId: ctx.principal_id,
    applicationId: ctx.application_id,
  })
  const runs = []
  for (const session of sessions) {
    for (const run of store.listRunsBySession(session.id)) {
      runs.push({
        session_id: run.session_id,
        run_id: run.run_id,
        status: run.status,
        input: run.input,
        output: run.output,
        model: run.model,
        usage: run.usage,
        tool_calls: run.tool_calls,
        error: run.error,
        created_at: run.created_at,
        ended_at: run.ended_at,
      })
    }
  }
  const credentials = store.listCredentials(ctx.tenant_id).map((item) => ({
    id: item.id,
    name: item.name,
    kind: item.kind,
    metadata: item.metadata,
    created_at: item.created_at,
  }))
  const apiKeys = store.listApiKeys(ctx.tenant_id, ctx.user?.id ?? ctx.principal_id).map((item) => ({
    id: item.id,
    name: item.name,
    key_prefix: item.key_prefix,
    scopes: item.scopes,
    status: item.status,
    last_used_at: item.last_used_at,
    created_at: item.created_at,
  }))
  return {
    format: 'dsrt-backup',
    version: 1,
    exported_at: new Date().toISOString(),
    data_dir: config.dataDir,
    note: 'API Key 不以明文导出（加密存放在本机 SQLite），恢复后重新填写 Key 即可。',
    context: {
      tenant_id: ctx.tenant_id,
      application_id: ctx.application_id,
      principal_id: ctx.principal_id,
      username: ctx.user?.username ?? null,
    },
    resources: {
      models: store.listModels(ctx.tenant_id),
      skills: store.listSkills(ctx.tenant_id),
      mcp_servers: store.listMcpServers(ctx.tenant_id),
      credentials,
      api_keys: apiKeys,
    },
    sessions,
    runs,
  }
}
