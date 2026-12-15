import { spawn } from 'node:child_process'
import { PlatformError } from './errors.mjs'

/**
 * Dependency-free MCP client transport used by the control plane itself:
 *
 *   - `StdioTransport` speaks newline-delimited JSON-RPC to a spawned server,
 *   - `HttpTransport` speaks the streamable-HTTP binding (POST + SSE or JSON),
 *   - `openMcpSession` performs the initialize handshake,
 *   - `discoverTools` walks `tools/list` so the console can show real tools.
 *
 * The Harness still owns execution-time MCP connections; this module exists so
 * registration can prove a server works and so tool authorization can be
 * enforced before the server is injected into a worker.
 */

const PROTOCOL_VERSION = '2025-06-18'
const CLIENT_INFO = { name: 'agent-runtime-platform', version: '0.1.0' }

export class McpTransportError extends PlatformError {
  constructor(message, { code = 'MCP_TRANSPORT_ERROR', status = 502, details } = {}) {
    super(code, message, status, details)
    this.name = 'McpTransportError'
  }
}

class LineReader {
  constructor(stream, onMessage) {
    this.buffer = ''
    stream.setEncoding?.('utf8')
    stream.on('data', (chunk) => {
      this.buffer += chunk
      let index
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (!line) continue
        try {
          onMessage(JSON.parse(line))
        } catch {
          // A server writing non-protocol chatter on stdout must not break the
          // session; the request timeout reports the real problem.
        }
      }
    })
  }
}

export class StdioTransport {
  constructor({ command, args = [], env = {}, cwd }) {
    this.command = command
    this.args = args
    this.env = env
    this.cwd = cwd
    this.child = null
    this.stderr = ''
    this.onClose = null
  }

  async start() {
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd || process.cwd(),
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })
    this.child.on('error', (error) => {
      this.stderr = `${this.stderr}\nspawn error: ${error?.message ?? error}`.slice(-4000)
    })
    this.child.on('exit', () => { this.onClose?.() })
    return this
  }

  listen(onMessage) {
    if (!this.child) throw new McpTransportError('stdio transport is not started')
    new LineReader(this.child.stdout, onMessage)
  }

  send(message) {
    if (!this.child?.stdin.writable) throw new McpTransportError('stdio transport is closed')
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  async close() {
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.stdin.end()
    } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
        resolve()
      }, 1500)
      timer.unref?.()
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        child.kill()
      } catch {}
    })
  }
}

export class HttpTransport {
  constructor({ url, headers = {} }) {
    this.url = url
    this.headers = headers
    this.sessionId = null
  }

  listen(onMessage) {
    this.onMessage = onMessage
  }

  async post(message, { timeoutMs = 20_000, expectResponse = true } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.headers,
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    const res = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const sessionId = res.headers.get('mcp-session-id')
    if (sessionId) this.sessionId = sessionId
    const contentType = res.headers.get('content-type') || ''
    if (!expectResponse) {
      await res.text().catch(() => '')
      return null
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new McpTransportError(`MCP HTTP ${res.status}: ${text.slice(0, 300)}`, {
        code: 'MCP_HTTP_ERROR',
        details: { status: res.status },
      })
    }
    if (contentType.includes('text/event-stream')) {
      return this.readSse(res, message.id)
    }
    const text = await res.text()
    if (!text.trim()) return null
    try {
      return JSON.parse(text)
    } catch {
      throw new McpTransportError(`MCP HTTP returned non-JSON body: ${text.slice(0, 200)}`)
    }
  }

  async readSse(res, wantedId) {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let result = null
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('')
        if (!data) continue
        let message
        try {
          message = JSON.parse(data)
        } catch {
          continue
        }
        if (message.id === wantedId) result = message
        else if (message.id === undefined || message.id === null) this.onMessage?.(message)
      }
      if (result) break
    }
    try {
      await reader.cancel()
    } catch {}
    return result
  }

  async send(message) {
    // Notifications and client responses carry no id of their own; the server
    // answers with 202 and no useful body.
    await this.post(message, { expectResponse: false })
  }

  async close() {
    // A streamable-HTTP session has no client-side shutdown call worth making
    // in a probe; dropping the session id releases it on the server side.
    this.sessionId = null
  }
}

export async function openMcpSession(config, { timeoutMs = 20_000 } = {}) {
  const transport = createTransport(config)
  const pending = new Map()
  let closed = false

  const handle = (message) => {
    if (!message || typeof message !== 'object') return
    if (message.id !== undefined && pending.has(message.id)) {
      const settle = pending.get(message.id)
      pending.delete(message.id)
      settle(message)
    }
  }

  if (transport instanceof StdioTransport) await transport.start()
  transport.listen(handle)

  let nextId = 1
  const request = (method, params, { requestTimeout = timeoutMs } = {}) => {
    const id = nextId++
    const message = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(new McpTransportError('MCP session is closed'))
        return
      }
      const timer = setTimeout(() => {
        pending.delete(id)
        const detail = transport.stderr ? ` — ${transport.stderr.trim().slice(-400)}` : ''
        reject(new McpTransportError(`MCP ${method} timed out after ${requestTimeout}ms${detail}`, { code: 'MCP_TIMEOUT' }))
      }, requestTimeout)
      pending.set(id, (message) => {
        clearTimeout(timer)
        if (message.error) {
          reject(new McpTransportError(`MCP ${method} failed: ${message.error.message || JSON.stringify(message.error)}`, {
            code: 'MCP_PROTOCOL_ERROR',
            details: { method, error: message.error },
          }))
          return
        }
        resolve(message.result)
      })
      try {
        if (transport instanceof HttpTransport) {
          transport.post(message, { timeoutMs: requestTimeout, expectResponse: true })
            .then((response) => {
              if (!pending.has(id)) return
              if (response) {
                pending.delete(id)
                clearTimeout(timer)
                if (response.error) {
                  reject(new McpTransportError(`MCP ${method} failed: ${response.error.message || 'protocol error'}`, {
                    code: 'MCP_PROTOCOL_ERROR',
                  }))
                } else {
                  resolve(response.result)
                }
              }
            })
            .catch((error) => {
              if (!pending.has(id)) return
              pending.delete(id)
              clearTimeout(timer)
              reject(error)
            })
        } else {
          transport.send(message)
        }
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        reject(error)
      }
    })
  }

  const notify = (method, params) => {
    const message = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }
    if (transport instanceof HttpTransport) return transport.send(message)
    transport.send(message)
    return Promise.resolve()
  }

  const close = async () => {
    closed = true
    for (const settle of pending.values()) settle({ error: { message: 'session closed' } })
    pending.clear()
    await transport.close().catch(() => {})
  }

  try {
    const init = await request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, { requestTimeout: timeoutMs })
    await notify('notifications/initialized', {})
    return { transport, request, notify, close, init }
  } catch (error) {
    await close()
    throw error
  }
}

export function createTransport(config) {
  if (config?.transport === 'stdio') {
    const command = String(config.command || '').trim()
    if (!command) throw new McpTransportError('stdio MCP server needs a command')
    return new StdioTransport({
      command,
      args: Array.isArray(config.args) ? config.args.map(String) : [],
      env: config.env && typeof config.env === 'object' ? config.env : {},
      cwd: config.cwd,
    })
  }
  const url = String(config?.url || '').trim()
  if (!url) throw new McpTransportError('HTTP MCP server needs a url')
  return new HttpTransport({ url, headers: config.headers && typeof config.headers === 'object' ? config.headers : {} })
}

/** List every tool a server advertises, following pagination cursors. */
export async function discoverTools(config, { timeoutMs = 20_000 } = {}) {
  const session = await openMcpSession(config, { timeoutMs })
  try {
    const tools = []
    let cursor
    for (let page = 0; page < 10; page += 1) {
      const result = await session.request('tools/list', cursor ? { cursor } : {}, { requestTimeout: timeoutMs })
      for (const tool of result?.tools ?? []) {
        tools.push({
          name: String(tool.name),
          description: typeof tool.description === 'string' ? tool.description : '',
          input_schema: tool.inputSchema ?? null,
        })
      }
      cursor = result?.nextCursor
      if (!cursor) break
    }
    return {
      server: {
        name: session.init?.serverInfo?.name ?? '',
        version: session.init?.serverInfo?.version ?? '',
        protocol_version: session.init?.protocolVersion ?? '',
      },
      tools,
    }
  } finally {
    await session.close()
  }
}
