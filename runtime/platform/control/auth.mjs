import { timingSafeEqual } from 'node:crypto'
import { PlatformError } from '../lib/errors.mjs'
import { nowIso } from '../lib/ids.mjs'

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/

function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function validId(value, fallback, headerName) {
  const raw = String(value ?? '').trim()
  if (!raw) return fallback
  if (!ID_RE.test(raw)) {
    throw new PlatformError('BAD_CONTEXT', `header ${headerName} has an invalid identifier`, 400)
  }
  return raw
}

export function bearerToken(req) {
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))
  return match ? match[1].trim() : ''
}

export function authenticate(req, { config, store, users }) {
  const token = bearerToken(req)

  // 1) A real user session token wins: the tenant/principal come from the
  //    server-side record, not from headers the browser could invent.
  if (token && users) {
    const resolved = users.resolveToken(token)
    if (resolved) {
      return { ...resolved.ctx, roles: [], permissions: [], user: resolved.user }
    }
  }

  // 2) Platform service token (CLI, CI, admin) keeps the explicit headers.
  if (config.token) {
    if (!token || !safeEqual(token, config.token)) {
      throw new PlatformError('UNAUTHORIZED', '未登录或登录已失效，请先用用户名密码登录', 401)
    }
  } else if (req.headers.authorization && !token) {
    throw new PlatformError('UNAUTHORIZED', 'malformed Authorization header', 401)
  }

  const tenantId = validId(req.headers['x-tenant-id'], 'tn_default', 'X-Tenant-Id')
  const applicationId = validId(req.headers['x-application-id'], 'app_default', 'X-Application-Id')
  const principalId = validId(
    req.headers['x-principal-id'] ?? req.headers['x-user-id'],
    'pr_default',
    'X-Principal-Id',
  )
  const now = nowIso()
  store.ensureTenant(tenantId, tenantId, now)
  store.ensureApplication(tenantId, applicationId, applicationId, now)
  store.ensurePrincipal(tenantId, principalId, applicationId, principalId, now)
  return {
    tenant_id: tenantId,
    application_id: applicationId,
    principal_id: principalId,
    roles: [],
    permissions: [],
    via: 'platform',
  }
}

export function requireOwner(row, ctx, { code = 'RESOURCE_NOT_FOUND' } = {}) {
  if (!row || row.tenant_id !== ctx.tenant_id) {
    throw new PlatformError(code, 'resource not found', 404)
  }
  return row
}

export function requirePrincipalOwner(row, ctx, { code = 'RESOURCE_NOT_FOUND' } = {}) {
  if (!row || row.tenant_id !== ctx.tenant_id || row.principal_id !== ctx.principal_id) {
    throw new PlatformError(code, 'resource not found', 404)
  }
  return row
}
