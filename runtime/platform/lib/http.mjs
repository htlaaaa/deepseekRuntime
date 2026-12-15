import { PlatformError } from '../lib/errors.mjs'

export const MAX_BODY_BYTES = 2 * 1024 * 1024

export async function readJsonBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE') return {}
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      throw new PlatformError('BODY_TOO_LARGE', 'request body exceeds 2 MiB', 413)
    }
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('body must be a JSON object')
    }
    return parsed
  } catch (error) {
    throw new PlatformError('BAD_JSON', `invalid JSON body: ${error.message}`, 400)
  }
}

export async function readRawBody(req, { limit = 8 * 1024 * 1024 } = {}) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      throw new PlatformError('BODY_TOO_LARGE', `request body exceeds ${Math.round(limit / 1024)} KiB`, 413)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function sendJson(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  })
  res.end(text)
}

export function sendNoContent(res) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(204)
  res.end()
}

export function openSse(res, headers = {}) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...headers,
  })
  res.write(': connected\n\n')
  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': heartbeat\n\n')
  }, 10_000)
  heartbeat.unref?.()
  return {
    write(event) {
      if (res.writableEnded || res.destroyed) return
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    },
    close() {
      clearInterval(heartbeat)
      if (!res.writableEnded && !res.destroyed) res.end()
    },
  }
}
