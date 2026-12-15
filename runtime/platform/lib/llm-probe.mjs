/**
 * Provider connectivity probe.
 *
 * Used by `POST /v1/models/:id/test` so a tenant can verify a provider before
 * binding it to an agent profile. The probe performs one minimal, non-streaming
 * completion with the tenant's own key and returns only status/latency plus a
 * short excerpt of the reply: the credential itself never leaves the process,
 * and any accidental echo of it in an upstream error body is scrubbed.
 */

const MAX_SNIPPET = 240

function scrub(text, secret) {
  let out = String(text ?? '')
  if (secret) out = out.split(secret).join('***')
  return out.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET)
}

function joinUrl(base, suffix) {
  const trimmed = String(base || '').replace(/\/+$/, '')
  return `${trimmed}${suffix}`
}

function anthropicMessages(model, apiKey, { timeoutMs }) {
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
  }
  if (apiKey) headers['x-api-key'] = apiKey
  return fetch(joinUrl(model.base_url, '/messages'), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: model.model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'ping' }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
}

function openAiCompletions(model, apiKey, { timeoutMs }) {
  const headers = { 'content-type': 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return fetch(joinUrl(model.base_url, '/chat/completions'), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: model.model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: 'user', content: 'ping' }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
}

function extractReply(api, body) {
  if (api === 'anthropic-messages') {
    return (body?.content ?? []).map((part) => part?.text ?? '').join('')
  }
  const message = body?.choices?.[0]?.message
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) return message.content.map((part) => part?.text ?? '').join('')
  return typeof body?.output_text === 'string' ? body.output_text : ''
}

/**
 * @param {{ api?: string, model: string, base_url: string, api_key?: string }} model
 * @returns {Promise<{ ok: boolean, api: string, model: string, status?: number,
 *   latency_ms: number, reply?: string, error?: { code: string, message: string } }>}
 */
export async function probeModel(model, { timeoutMs = 25_000 } = {}) {
  const api = model.api || 'openai-completions'
  const started = Date.now()
  try {
    const response = api === 'anthropic-messages'
      ? await anthropicMessages(model, model.api_key, { timeoutMs })
      : await openAiCompletions(model, model.api_key, { timeoutMs })
    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    const latency = Date.now() - started
    if (!response.ok) {
      const detail = body?.error?.message || body?.message || text
      return {
        ok: false,
        api,
        model: model.model,
        status: response.status,
        latency_ms: latency,
        error: { code: `HTTP_${response.status}`, message: scrub(detail, model.api_key) || 'provider rejected the request' },
      }
    }
    return {
      ok: true,
      api,
      model: model.model,
      status: response.status,
      latency_ms: latency,
      reply: scrub(extractReply(api, body) || '(empty reply)', model.api_key),
    }
  } catch (error) {
    const latency = Date.now() - started
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return {
      ok: false,
      api,
      model: model.model,
      latency_ms: latency,
      error: {
        code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: timedOut ? `provider did not answer within ${timeoutMs}ms` : scrub(error?.message ?? error, model.api_key),
      },
    }
  }
}
