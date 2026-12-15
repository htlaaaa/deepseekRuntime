import { HttpTransport, StdioTransport, createTransport } from './mcp-transport.mjs'

/**
 * Tool-authorization proxy for MCP servers.
 *
 * A profile can authorize a subset of a server's tools. The engine's MCP client
 * has no per-tool filter, so the platform injects this proxy instead: it is a
 * transparent JSON-RPC relay on stdio that drops unauthorized entries from
 * `tools/list` and rejects `tools/call` for them.
 *
 * Config comes from DSRT_MCP_PROXY (JSON):
 *   { upstream: <engine mcp config without serverName>, allow: ['tool-a', ...] }
 * Secrets stay inside this process' environment and are never written to disk.
 */

const raw = process.env.DSRT_MCP_PROXY
if (!raw) {
  process.stderr.write('mcp-proxy: DSRT_MCP_PROXY is not set\n')
  process.exit(1)
}

let config
try {
  config = JSON.parse(raw)
} catch (error) {
  process.stderr.write(`mcp-proxy: invalid DSRT_MCP_PROXY: ${error.message}\n`)
  process.exit(1)
}

const allow = new Set(Array.isArray(config.allow) ? config.allow.map(String) : [])
const upstream = createTransport(config.upstream)
const requests = new Map()

const writeOut = (message) => {
  if (process.stdout.writable) process.stdout.write(`${JSON.stringify(message)}\n`)
}

if (upstream instanceof StdioTransport) await upstream.start()
upstream.listen((message) => {
  if (message && typeof message === 'object' && message.id !== undefined) {
    const method = requests.get(message.id)
    requests.delete(message.id)
    if (method === 'tools/list' && Array.isArray(message.result?.tools)) {
      message.result.tools = message.result.tools.filter((tool) => allow.has(String(tool?.name)))
    }
  }
  writeOut(message)
})

const forward = (message) => {
  if (upstream instanceof HttpTransport) {
    upstream.post(message, { expectResponse: message.id !== undefined })
      .then((response) => {
        if (response) writeOut(response)
      })
      .catch((error) => {
        if (message.id === undefined) return
        writeOut({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: `mcp-proxy: ${error?.message ?? error}` },
        })
      })
    return
  }
  upstream.send(message)
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (message.method === 'tools/call' && !allow.has(String(message.params?.name))) {
      if (message.id !== undefined) {
        writeOut({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: -32601,
            message: `tool "${message.params?.name}" is not authorized for this agent profile`,
          },
        })
      }
      continue
    }
    if (message.id !== undefined) requests.set(message.id, message.method)
    forward(message)
  }
})

const shutdown = async () => {
  await upstream.close().catch(() => {})
  process.exit(0)
}

process.stdin.on('end', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
