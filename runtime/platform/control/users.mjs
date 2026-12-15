import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { PlatformError } from '../lib/errors.mjs'
import { newId, nowIso } from '../lib/ids.mjs'

/**
 * Real user accounts.
 *
 * Each user owns a private tenant (`tn_u_<id>`), so every resource manager that
 * filters by tenant_id keeps models, skills, MCP servers, credentials and
 * sessions isolated without touching the resource code. Identity is proven with
 * a server-issued bearer token (scrypt-hashed password, sha256-hashed token),
 * never with a header the browser made up on its own.
 */

const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 64)
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`
}

export function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored || '').split('$')
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false
  const expected = Buffer.from(hashHex, 'hex')
  const actual = scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export class UserManager {
  constructor({ store, config }) {
    this.store = store
    this.config = config ?? {}
  }

  /** Public projection: never expose password hashes or tokens. */
  publicUser(user) {
    return {
      id: user.id,
      username: user.username,
      display_name: user.display_name || user.username,
      status: user.status,
      last_login_at: user.last_login_at ?? null,
      created_at: user.created_at,
    }
  }

  list() {
    return this.store.listUsers().map((user) => this.publicUser(user))
  }

  get(id) {
    const row = this.store.getUserRow(id)
    if (!row) throw new PlatformError('USER_NOT_FOUND', `用户 ${id} 不存在`, 404)
    return this.publicUser(row)
  }

  create(ctx, body) {
    const username = String(body.username ?? '').trim()
    if (!USERNAME_RE.test(username)) {
      throw new PlatformError('VALIDATION_ERROR', '用户名需为 2-32 位字母、数字、点、下划线或连字符，且以字母数字开头', 400, { field: 'username' })
    }
    const password = String(body.password ?? '')
    if (password.length < 6) {
      throw new PlatformError('VALIDATION_ERROR', '密码至少 6 位', 400, { field: 'password' })
    }
    if (this.store.getUserByUsername(username)) {
      throw new PlatformError('USERNAME_TAKEN', `用户名 ${username} 已被占用`, 409, { field: 'username' })
    }
    // Only the platform service token may attach a user to an existing tenant
    // (used to adopt resources created before user accounts existed).
    const attachTenant = ctx?.via === 'platform' && typeof body.tenant_id === 'string' && body.tenant_id.trim()
      ? body.tenant_id.trim()
      : null
    const id = newId('usr')
    const tenantId = attachTenant || `tn_${id.replace(/^usr_/, '')}`
    const applicationId = typeof body.application_id === 'string' && body.application_id.trim() && attachTenant
      ? body.application_id.trim()
      : 'app_main'
    const now = nowIso()
    const user = this.store.tx(() => {
      this.store.ensureTenant(tenantId, body.tenant_name || `${username} 的空间`, now)
      this.store.ensureApplication(tenantId, applicationId, applicationId, now)
      this.store.ensurePrincipal(tenantId, id, applicationId, username, now)
      return this.store.insertUser({
        id,
        tenant_id: tenantId,
        username,
        display_name: String(body.display_name ?? '').trim() || username,
        password_hash: hashPassword(password),
        created_at: now,
        updated_at: now,
      })
    })
    return { ...this.publicUser(user), tenant_id: user.tenant_id, application_id: applicationId }
  }

  login(body) {
    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    const row = this.store.getUserByUsername(username)
    if (!row || row.status !== 'active' || !verifyPassword(password, row.password_hash)) {
      throw new PlatformError('INVALID_CREDENTIALS', '用户名或密码不正确', 401)
    }
    const token = randomBytes(32).toString('hex')
    const now = nowIso()
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString()
    this.store.insertUserToken({
      token_hash: sha256(token),
      user_id: row.id,
      tenant_id: row.tenant_id,
      created_at: now,
      expires_at: expiresAt,
    })
    const user = this.store.touchUserLogin(row.id, now)
    const principal = this.store.get('SELECT * FROM principals WHERE tenant_id = ? AND id = ?', [row.tenant_id, row.id])
    return {
      token,
      expires_at: expiresAt,
      user: this.publicUser(user),
      context: {
        tenant_id: row.tenant_id,
        application_id: principal?.application_id || 'app_main',
        principal_id: row.id,
      },
    }
  }

  /** Resolve a bearer token to a user + request context, or null. */
  resolveToken(token) {
    if (!token) return null
    const row = this.store.getUserToken(sha256(token))
    if (!row) return null
    if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
      this.store.deleteUserToken(row.token_hash)
      return null
    }
    const user = this.store.getUserRow(row.user_id)
    if (!user || user.status !== 'active') return null
    this.store.touchUserToken(row.token_hash, nowIso())
    const principal = this.store.get('SELECT * FROM principals WHERE tenant_id = ? AND id = ?', [user.tenant_id, user.id])
    return {
      user: this.publicUser(user),
      ctx: {
        tenant_id: user.tenant_id,
        application_id: principal?.application_id || 'app_main',
        principal_id: user.id,
        user_id: user.id,
        username: user.username,
        via: 'user',
      },
    }
  }

  logout(token) {
    if (token) this.store.deleteUserToken(sha256(token))
    return { logged_out: true }
  }
}
