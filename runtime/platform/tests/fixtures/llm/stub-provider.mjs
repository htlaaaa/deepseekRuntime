// Controlled OpenAI-compatible upstream for probe honesty tests.
//
//   node stub-provider.mjs --port 8124
//
// Behaviour:
//   - Authorization must be "Bearer good-key", otherwise 401 with the key
//     echoed back (the platform must scrub it before showing the user).
//   - body.model must be "good-model", otherwise 404 model_not_found.
//   - success returns a fixed reply plus the echoed model name.

import http from 'node:http'

const portIndex = process.argv.indexOf('--port')
const port = Number(portIndex > 0 ? process.argv[portIndex + 1] : 8124)

const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req-stub-1' })
      res.end(JSON.stringify(payload))
    }
    if (req.method !== 'POST' || !req.url.startsWith('/v1/chat/completions')) {
      return send(404, { error: { code: 'not_found', message: `no route ${req.method} ${req.url}` } })
    }
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch {
      return send(400, { error: { code: 'bad_json', message: 'invalid json' } })
    }
    const auth = String(req.headers.authorization || '')
    const key = auth.replace(/^Bearer\s+/i, '')
    if (key !== 'good-key') {
      return send(401, {
        error: {
          code: 'invalid_api_key',
          message: `Incorrect API key provided: ${key || '(none)'}. You can find your API key at example.com/keys.`,
        },
      })
    }
    if (body.model !== 'good-model') {
      return send(404, {
        error: {
          code: 'model_not_found',
          message: `The model \`${body.model}\` does not exist or you do not have access to it.`,
        },
      })
    }
    return send(200, {
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'STUB-OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    })
  })
})

server.listen(port, '127.0.0.1', () => {
  process.stderr.write(`stub llm provider listening on 127.0.0.1:${port}\n`)
})
