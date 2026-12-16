import { createHash, randomBytes } from 'node:crypto'
import { PlatformError } from '../lib/errors.mjs'
import { newId, nowIso } from '../lib/ids.mjs'

/**
 * Machine-facing API keys (`rtk_...`) for calling the OpenAI-compatible
 * endpoint from external programs. A key belongs to one user: the tenant/application/
 * principal are taken from the key record, never from request headers, so a
 * key can only ever touch its owner's resources. Only the sha256 hash is
 * stored; the plaintext is returned exactly once at creation time.
 */

const PREFIX = 'rtk_'
const MAX_ACTIVE_KEYS = 50
const KEY_RE = /^rtk_[0-9a-f]{48}$/

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export class ApiKeyManager {
  constructor({ store }) {
    this.store = store
  }

  /** API keys are owned by the logged-in account (or platform principal). */
  ownerId(ctx) {
    return ctx.user?.id ?? ctx.principal_id
  }

  publicKey(row) {
    const user = this.store.getUserRow(row.user_id)
    return {
      id: row.id,
      name: row.name,
      key_prefix: `${row.key_prefix}…`,
      scopes: row.scopes,
      status: row.status,
      owner: user ? user.username : row.user_id,
      last_used_at: row.last_used_at,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
    }
  }

  list(ctx) {
    return this.store
      .listApiKeys(ctx.tenant_id, this.ownerId(ctx))
      .map((row) => this.publicKey(row))
  }

  get(ctx, id) {
    const row = this.store.getApiKeyRow(id)
    if (!row || row.tenant_id !== ctx.tenant_id || row.user_id !== this.ownerId(ctx)) {
      throw new PlatformError('API_KEY_NOT_FOUND', 'API Key 不存在或不属于当前账号', 404)
    }
    return this.publicKey(row)
  }

  create(ctx, body = {}) {
    const owner = this.ownerId(ctx)
    const active = this.store.listApiKeys(ctx.tenant_id, owner).filter((row) => row.status === 'active')
    if (active.length >= MAX_ACTIVE_KEYS) {
      throw new PlatformError('API_KEY_LIMIT', `单个账号最多 ${MAX_ACTIVE_KEYS} 个有效 Key，请先撤销不用的`, 409)
    }
    const name = String(body.name ?? '').trim().slice(0, 60) || '默认 Key'
    const secret = `${PREFIX}${randomBytes(24).toString('hex')}`
    const now = nowIso()
    const row = this.store.insertApiKey({
      id: newId('key'),
      tenant_id: ctx.tenant_id,
      application_id: ctx.application_id,
      user_id: owner,
      name,
      key_hash: sha256(secret),
      key_prefix: secret.slice(0, 12),
      scopes: ['chat'],
      created_at: now,
    })
    return {
      ...this.publicKey(row),
      key: secret,
      notice: '这串 Key 只显示这一次，请立刻复制保存；服务端只保存它的哈希。',
    }
  }

  revoke(ctx, id) {
    this.get(ctx, id)
    const row = this.store.revokeApiKey(id, nowIso())
    return { ...this.publicKey(row), revoked: true }
  }

  /** Bearer token -> request context, or null when unknown/revoked. */
  resolve(token) {
    if (!KEY_RE.test(String(token ?? ''))) return null
    const row = this.store.getApiKeyRowByHash(sha256(token))
    if (!row || row.status !== 'active') return null
    const user = this.store.getUserRow(row.user_id)
    if (user && user.status !== 'active') return null
    this.store.touchApiKey(row.id, nowIso())
    return {
      tenant_id: row.tenant_id,
      application_id: row.application_id,
      principal_id: row.user_id,
      via: 'api_key',
      api_key_id: row.id,
      user: user
        ? { id: user.id, username: user.username, display_name: user.display_name || user.username }
        : { id: row.user_id, username: row.user_id, display_name: row.user_id },
    }
  }
}
