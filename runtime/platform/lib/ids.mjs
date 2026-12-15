import { randomBytes, randomUUID } from 'node:crypto'

export function newId(prefix, bytes = 12) {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`
}

export function newEngineSessionId() {
  return `session-${randomUUID().replaceAll('-', '')}`
}

export function nowIso() {
  return new Date().toISOString()
}

export function safeSegment(value, fallback = 'item') {
  const text = String(value ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return text || fallback
}
