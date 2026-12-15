import { PlatformError } from '../lib/errors.mjs'

/**
 * Reference semantics for tenant resources.
 *
 * Agent Profiles reference resources by id (never by snapshot), so editing a
 * model/skill/MCP server takes effect for the next session without touching the
 * profile. Deleting a referenced resource is allowed only when the caller
 * acknowledges the impact (`force=true`); the referencing profiles then report
 * themselves as invalid until they are repaired, and every execution path says
 * exactly which reference is broken.
 */

const OWNER_LABELS = {
  agent_profile: 'Agent Profile',
  model: '模型',
  mcp_server: 'MCP Server',
  session: '会话',
}

export function describeReferences(store, tenantId, resourceType, resourceId) {
  const rows = store.findBindingsForResource(tenantId, resourceType, resourceId)
  const seen = new Set()
  const references = []
  for (const row of rows) {
    const key = `${row.owner_type}:${row.owner_id}`
    if (seen.has(key)) continue
    seen.add(key)
    let name = row.owner_id
    let missingOwner = false
    if (row.owner_type === 'agent_profile') {
      const profile = store.getProfileRow(tenantId, row.owner_id)
      if (profile) name = profile.name
      else missingOwner = true
    } else if (row.owner_type === 'model') {
      const model = store.getModelRow(tenantId, row.owner_id)
      if (model) name = model.name
      else missingOwner = true
    } else if (row.owner_type === 'mcp_server') {
      const server = store.getMcpServerRow(tenantId, row.owner_id)
      if (server) name = server.name
      else missingOwner = true
    }
    if (missingOwner) continue
    references.push({
      kind: row.owner_type,
      label: OWNER_LABELS[row.owner_type] ?? row.owner_type,
      id: row.owner_id,
      name,
    })
  }
  return references
}

export function formatReferenceList(references, limit = 6) {
  const names = references.slice(0, limit).map((item) => `${item.label}「${item.name}」`)
  const extra = references.length > limit ? ` 等 ${references.length} 处` : ''
  return names.join('、') + extra
}

/**
 * Return references when deletion may proceed, otherwise throw a readable 409.
 */
export function assertDeletable({ store, tenantId, resourceType, resourceId, label, consequence, force, extraReferences = [] }) {
  const references = [...describeReferences(store, tenantId, resourceType, resourceId), ...extraReferences]
  if (!references.length || force) return references
  const detail = formatReferenceList(references)
  throw new PlatformError(
    'RESOURCE_IN_USE',
    `${label} 正被 ${detail} 引用。${consequence}`,
    409,
    {
      references,
      hint: '确认要删除时带上 force=true（控制台会二次确认并列出受影响对象）；也可以先在引用它的 Agent Profile 里解除绑定。',
    },
  )
}
