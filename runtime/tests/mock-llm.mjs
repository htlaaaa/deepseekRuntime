// OpenAI-compatible mock relay for the deepseekRuntime acceptance tests.
//
// Behaviour is selected from the last user message so one instance can serve
// normal replies, tool-call flows and slow streams:
//   "CALL_TOOL ..."  -> a shell tool call (pwsh on win32, bash elsewhere);
//                       after the harness feeds the result back, replies
//                       "TOOL-OK <output>"
//   "CALL_SKILL ..." -> a `skill` tool call for example-skill
//   "SLOW ..."       -> streams a long text reply in small chunks
//   anything else    -> "REAL-OK model=<model>"
//
// Env:
//   MOCK_PORT       listen port (default 8010)
//   MOCK_HOST       listen address (default 127.0.0.1; use 0.0.0.0 when the
//                    engine runs in a container and reaches the host relay)
//   MOCK_LOG        append one JSON line per request (path)
//   MOCK_NO_FINISH  1 = never send finish_reason (relay-quirk regression test)
//   MOCK_DELAY_MS   per-chunk delay for SLOW replies (default 200)
//   MOCK_FAIL_STATUS respond to every request with this HTTP status (New API
//                    error body) to test upstream-auth failure surfacing

import http from 'node:http'
import { appendFileSync } from 'node:fs'

const PORT = Number(process.env.MOCK_PORT || 8010)
const HOST = process.env.MOCK_HOST || '127.0.0.1'
const LOG = process.env.MOCK_LOG || ''
const NO_FINISH = process.env.MOCK_NO_FINISH === '1'
const DELAY_MS = Number(process.env.MOCK_DELAY_MS || 200)
// The base bundle mounts exactly one shell tool per platform: tool-bash is
// disabled on win32 (tool-pwsh takes over), and vice versa.
const SHELL_TOOL = process.env.MOCK_SHELL_TOOL || (process.platform === 'win32' ? 'pwsh' : 'bash')

const textOf = (message) => {
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) {
    return message.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
  }
  return ''
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://mock.invalid')
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: 'not found' } }))
  }

  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', async () => {
    if (process.env.MOCK_FAIL_STATUS) {
      const status = Number(process.env.MOCK_FAIL_STATUS)
      res.writeHead(status, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({
        code: '',
        message: 'Invalid token (mock)',
        type: 'new_api_error',
      }))
    }
    let body = {}
    try { body = JSON.parse(raw) } catch {}
    const messages = Array.isArray(body.messages) ? body.messages : []
    const model = body.model || 'unknown'
    const user = textOf(messages.filter((m) => m?.role === 'user').at(-1))
    // Only tool results produced AFTER the newest user message belong to the
    // current turn; earlier turns' tool traffic is conversation history.
    const lastUserIdx = messages.map((m) => m?.role).lastIndexOf('user')
    const toolMessages = messages.slice(lastUserIdx + 1).filter((m) => m?.role === 'tool')
    const systemText = textOf(messages.find((m) => m?.role === 'system'))

    if (LOG) {
      appendFileSync(LOG, JSON.stringify({
        model,
        count: messages.length,
        roles: messages.map((m) => m?.role),
        system: systemText.slice(0, 8000),
        user: user.slice(0, 500),
        tools: (Array.isArray(body.tools) ? body.tools : [])
          .map((tool) => tool?.function?.name ?? tool?.name ?? '')
          .filter(Boolean),
        allText: messages.map((m) => textOf(m)).join('\n').slice(0, 30000),
      }) + '\n')
    }

    const id = 'chatcmpl-mock'
    const created = Math.floor(Date.now() / 1000)

    if (!body.stream) {
      const text = toolMessages.length ? 'TOOL-OK' : `REAL-OK model=${model}`
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const send = (delta, finish, usage) => {
      if (res.writableEnded) return
      res.write('data: ' + JSON.stringify({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta, finish_reason: finish ?? null }],
        ...(usage ? { usage } : {}),
      }) + '\n\n')
    }
    const done = (finish) => {
      if (!NO_FINISH) {
        send({}, finish, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    }

    send({ role: 'assistant', content: '' })

    // Tool results already came back: report what the tool produced.
    if (toolMessages.length) {
      const output = textOf(toolMessages.at(-1)).replace(/\s+/g, ' ').slice(0, 300)
      send({ content: `TOOL-OK: ${output}` })
      return done('stop')
    }

    if (/\bCALL_TOOL\b/.test(user)) {
      send({
        tool_calls: [{
          index: 0,
          id: 'call_e2e_shell',
          type: 'function',
          function: {
            name: SHELL_TOOL,
            arguments: JSON.stringify({ command: 'echo e2e-tool-ran', description: 'Echo e2e marker' }),
          },
        }],
      })
      return done('tool_calls')
    }

    if (/\bCALL_SKILL\b/.test(user)) {
      send({
        tool_calls: [{
          index: 0,
          id: 'call_e2e_skill',
          type: 'function',
          function: {
            name: 'skill',
            arguments: JSON.stringify({ name: 'example-skill' }),
          },
        }],
      })
      return done('tool_calls')
    }

    if (/\bSLOW\b/.test(user)) {
      for (let i = 0; i < 40; i += 1) {
        if (res.writableEnded) return
        send({ content: `slow-${i} ` })
        await sleep(DELAY_MS)
      }
      return done('stop')
    }

    send({ content: `REAL-OK model=${model}` })
    done('stop')
  })
})

server.listen(PORT, HOST, () => {
  console.error(`mock-llm listening on http://${HOST}:${PORT}/v1`)
})
