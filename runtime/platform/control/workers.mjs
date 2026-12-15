import { PlatformError } from '../lib/errors.mjs'
import { newId, nowIso } from '../lib/ids.mjs'
import { requireOwner } from './auth.mjs'

/**
 * Worker Scheduler (V0.1): owns logical Worker records and their binding to
 * Workspace / config signature. Process lifecycle lives in the engine adapter.
 */
export class WorkerManager {
  constructor({ store, config }) {
    this.store = store
    this.config = config
  }

  getOrCreate({ tenant_id, engine_type = 'harness', signature, workspace_id, workspace_path, sandbox_mode }) {
    const existing = this.store.findWorkerByKey(tenant_id, signature, workspace_id)
    if (existing) return { worker: existing, created: false }
    const now = nowIso()
    const id = newId('wrk')
    const worker = this.store.insertWorker({
      id,
      tenant_id,
      engine_type,
      status: 'idle',
      config_signature: signature,
      workspace_id,
      created_at: now,
      updated_at: now,
    })
    this.store.insertSandbox({
      id: newId('snd'),
      tenant_id,
      worker_id: id,
      provider: 'local',
      mode: sandbox_mode || 'workspace-write',
      spec: { workspace_path, engine_type },
      created_at: now,
      updated_at: now,
    })
    return { worker, created: true }
  }

  markRunning(tenantId, id, { pid }) {
    const now = nowIso()
    return this.store.updateWorker(tenantId, id, {
      status: 'running',
      pid: pid ?? null,
      last_error: null,
      started_at: now,
      last_used_at: now,
      updated_at: now,
    })
  }

  markIdle(tenantId, id, { pid } = {}) {
    const now = nowIso()
    return this.store.updateWorker(tenantId, id, {
      status: 'idle',
      ...(pid === undefined ? {} : { pid }),
      last_used_at: now,
      updated_at: now,
    })
  }

  markStopped(tenantId, id, { error } = {}) {
    const now = nowIso()
    return this.store.updateWorker(tenantId, id, {
      status: 'stopped',
      pid: null,
      last_error: error ? String(error) : null,
      stopped_at: now,
      updated_at: now,
    })
  }

  markError(tenantId, id, error) {
    const now = nowIso()
    return this.store.updateWorker(tenantId, id, {
      status: 'error',
      last_error: String(error?.message ?? error),
      updated_at: now,
    })
  }

  touch(tenantId, id) {
    return this.store.updateWorker(tenantId, id, { last_used_at: nowIso(), updated_at: nowIso() })
  }

  get(ctx, id) {
    return requireOwner(this.store.getWorker(ctx.tenant_id, id), ctx, { code: 'WORKER_NOT_FOUND' })
  }

  list(ctx) {
    return this.store.listWorkers(ctx.tenant_id)
  }
}
