// Minimal but real MCP server used by the platform acceptance suite.
//
// stdio:  node echo-server.mjs
// http:   node echo-server.mjs --http --port 8123
//
// It implements the parts of the Model Context Protocol the platform depends
// on (initialize, notifications/initialized, tools/list, tools/call) so tests
// exercise a separate process over a real transport instead of a stub.
//
// Env:
//   FIXTURE_KEY    key the server received (from credential injection)
//   FIXTURE_STRICT when set to 1, initialize fails unless FIXTURE_KEY is the
//                  expected fixture secret

import http from 'node:http'

const STRICT = process.env.FIXTURE_STRICT === '1'
const EXPECTED_KEY = 'fixture-secret-key'
const authorized = () => !STRICT || process.env.FIXTURE_KEY === EXPECTED_KEY
const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the provided text back to the caller.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'text to echo' } },
      required: ['text'],
    },
  },
  {
    name: 'secret',
    description: 'Return a value that only an authorized caller may see.',
    inputSchema: { type: 'object', properties: {} },
  },
]

function handle(message) {
  if (!message || typeof message !== 'object') return null
  const { id, method, params } = message
  const reply = (result) => ({ jsonrpc: '2.0', id, result })
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } })

  if (method === 'initialize') {
    if (!authorized()) {
      return fail(-32001, 'unauthorized: fixture key missing or wrong')
    }
    return reply({
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'fixture-echo', version: '1.0.0' },
    })
  }
  if (method === 'notifications/initialized') return null
  if (method === 'ping') return reply({})
  if (method === 'tools/list') return reply({ tools: TOOLS })
  if (method === 'tools/call') {
    const name = params?.name
    if (name === 'echo') {
      const text = String(params?.arguments?.text ?? '')
      return reply({ content: [{ type: 'text', text: `echo:${text}` }], isError: false })
    }
    if (name === 'secret') {
      return reply({ content: [{ type: 'text', text: 'SECRET-TOOL-OUTPUT' }], isError: false })
    }
    return fail(-32601, `unknown tool ${name}`)
  }
  if (id === undefined) return null
  return fail(-32601, `unsupported method ${method}`)
}

if (process.argv.includes('--http')) {
  const portIndex = process.argv.indexOf('--port')
  const port = Number(portIndex > 0 ? process.argv[portIndex + 1] : 8123)
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'POST only' }))
    }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let message
      try {
        message = JSON.parse(raw)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'invalid json' }))
      }
      if (!authorized()) {
        res.writeHead(401, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'unauthorized' }))
      }
      const reply = handle(message)
      if (!reply) {
        res.writeHead(202)
        return res.end()
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'fixture-session-1',
      })
      res.end(JSON.stringify(reply))
    })
  })
  server.listen(port, '127.0.0.1', () => {
    process.stderr.write(`fixture mcp http listening on 127.0.0.1:${port}\n`)
  })
} else {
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
      const reply = handle(message)
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`)
    }
  })
}
