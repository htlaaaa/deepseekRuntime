/**
 * Provider connectivity probe.
 *
 * The probe only ever talks to the endpoint/model/key the caller passes in: it
 * has no default, no fallback and no mock. Every outcome is reported with the
 * exact target that was contacted plus the upstream status/code/message, so a
 * passing result always means "this endpoint, this model, this key answered".
 *
 * Used by:
 *   POST /v1/models/test       (unsaved form values)
 *   POST /v1/models/:id/test   (a saved model record)
 */

const MAX_SNIPPET = 240

function scrub(text, secret) {
  let out = String(text ?? '')
  if (secret) out = out.split(secret).join('***')
  return out.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET)
}

function joinUrl(base, suffix) {
  return `${String(base || '').replace(/\/+$/, '')}${suffix}`
}

function isLocalTarget(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    if (['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(host)) return true
    if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
    return false
  } catch {
    return false
  }
}

function endpointFor(api, baseUrl) {
  if (api === 'anthropic-messages') return joinUrl(baseUrl, '/messages')
  if (api === 'openai-responses') return joinUrl(baseUrl, '/responses')
  return joinUrl(baseUrl, '/chat/completions')
}

function headersFor(api, apiKey, extra = {}) {
  const headers = { 'content-type': 'application/json', ...extra }
  if (!apiKey) return headers
  if (api === 'anthropic-messages') {
    headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else {
    headers.authorization = `Bearer ${apiKey}`
  }
  return headers
}

function bodyFor(api, model, prompt = 'ping') {
  if (api === 'anthropic-messages') {
    return { model, max_tokens: 16, messages: [{ role: 'user', content: prompt }] }
  }
  if (api === 'openai-responses') {
    return { model, input: prompt, max_output_tokens: 16, stream: false }
  }
  return { model, max_tokens: 16, stream: false, messages: [{ role: 'user', content: prompt }] }
}

function extractReply(api, body) {
  if (api === 'anthropic-messages') {
    return (body?.content ?? []).map((part) => part?.text ?? '').join('')
  }
  if (api === 'openai-responses') {
    if (typeof body?.output_text === 'string') return body.output_text
    if (Array.isArray(body?.output)) {
      return body.output.flatMap((item) => item?.content ?? []).map((part) => part?.text ?? '').join('')
    }
    return ''
  }
  const message = body?.choices?.[0]?.message
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) return message.content.map((part) => part?.text ?? '').join('')
  return ''
}

function upstreamError(body, text) {
  const error = body?.error
  return {
    code: error?.code || error?.type || (body?.message ? 'UPSTREAM_MESSAGE' : ''),
    message: error?.message || body?.message || text,
  }
}

function classifyStatus(status) {
  if (status === 401 || status === 403) return 'PROBE_AUTH_FAILED'
  if (status === 404) return 'PROBE_ENDPOINT_OR_MODEL_NOT_FOUND'
  if (status === 429) return 'PROBE_RATE_LIMITED'
  if (status === 400 || status === 422) return 'PROBE_BAD_REQUEST'
  if (status >= 500) return 'PROBE_UPSTREAM_ERROR'
  return 'PROBE_REQUEST_FAILED'
}

function classifyNetwork(error) {
  const name = error?.name || ''
  if (name === 'TimeoutError' || name === 'AbortError') return 'PROBE_TIMEOUT'
  // fetch only rejects before an HTTP response exists, so every other failure
  // means the endpoint could not be reached at all.
  return 'PROBE_NETWORK_ERROR'
}

function networkDetail(error) {
  const code = String(error?.cause?.code || error?.code || '')
  const message = String(error?.cause?.message || error?.message || error)
  return code && !message.includes(code) ? `${code}: ${message}` : message
}

/**
 * @param {{ base_url: string, api?: string, model: string, api_key?: string,
 *           credential?: { id?: string, name?: string, source?: string } | null }} spec
 */
export async function probeModel(spec, { timeoutMs = 30_000 } = {}) {
  const api = spec.api || 'openai-completions'
  const baseUrl = String(spec.base_url || '').replace(/\/+$/, '')
  const model = String(spec.model || '')
  const apiKey = spec.auth_mode === 'none' ? '' : (spec.api_key || '')
  const endpoint = endpointFor(api, baseUrl)
  const target = {
    base_url: baseUrl,
    endpoint,
    model,
    api,
    auth_mode: spec.auth_mode === 'none' ? 'none' : 'key',
    local: isLocalTarget(baseUrl),
    has_key: Boolean(apiKey),
    key_hint: apiKey ? `…${apiKey.slice(-4)}` : null,
    credential: spec.credential
      ? { id: spec.credential.id ?? null, name: spec.credential.name ?? null, source: spec.credential.source ?? null }
      : null,
  }
  const steps = []

  if (!baseUrl || !model) {
    const missing = !baseUrl ? 'base_url' : 'model'
    steps.push({ id: 'config', label: '请求配置', ok: false, detail: `缺少 ${missing}` })
    return {
      ok: false,
      target,
      api,
      model,
      latency_ms: 0,
      steps,
      error: { code: 'VALIDATION_ERROR', message: `请求配置不完整：缺少 ${missing}` },
    }
  }
  steps.push({ id: 'config', label: '请求配置', ok: true, detail: `${api} → ${endpoint} · model=${model}` })
  if (spec.auth_mode === 'none') {
    steps.push({
      id: 'credential',
      label: '鉴权',
      ok: true,
      detail: '该端点标记为「无需鉴权」，不会发送 Authorization 头（Ollama / vLLM 等本机服务）',
    })
  } else if (!apiKey) {
    // The engine's provider route always reads a key from the credential, so a
    // blank key would make the probe pass while every real turn fails. Fail it
    // here instead of reporting a success the runtime cannot reproduce.
    steps.push({
      id: 'credential',
      label: '凭据',
      ok: false,
      detail: '未提供 API Key；本机无鉴权端点请勾选「无需鉴权」，或直接在表单里填写 Key',
    })
    return {
      ok: false,
      target,
      api,
      model,
      latency_ms: 0,
      steps,
      error: {
        code: 'MISSING_CREDENTIAL',
        message: '还没有可用的 API Key：在「API Key」栏直接填写即可（会自动存为凭据并绑定）；如果端点本身不校验 Key（如本机 Ollama），请勾选「无需鉴权」',
      },
    }
  } else {
    steps.push({
      id: 'credential',
      label: '凭据',
      ok: true,
      detail: spec.credential?.name
        ? `凭据「${spec.credential.name}」${target.key_hint}`
        : `使用表单填写的 Key ${target.key_hint}`,
    })
  }

  const started = Date.now()
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: headersFor(api, apiKey),
      body: JSON.stringify(bodyFor(api, model)),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    const latency = Date.now() - started
    const requestId = response.headers.get('x-request-id') || body?.id || ''
    if (!response.ok) {
      const upstream = upstreamError(body, text)
      const code = classifyStatus(response.status)
      steps.push({ id: 'request', label: '上游请求', ok: false, detail: `HTTP ${response.status} ${upstream.code || ''}`.trim() })
      return {
        ok: false,
        target,
        api,
        model,
        latency_ms: latency,
        steps,
        upstream: {
          status: response.status,
          model: typeof body?.model === 'string' ? body.model : null,
          code: upstream.code || null,
          message: scrub(upstream.message, apiKey),
          request_id: requestId || null,
        },
        error: {
          code,
          message: `上游返回 HTTP ${response.status}${upstream.code ? ` (${upstream.code})` : ''}：${scrub(upstream.message, apiKey) || '无错误信息'}`,
        },
      }
    }
    const reply = extractReply(api, body)
    steps.push({ id: 'request', label: '上游请求', ok: true, detail: `HTTP ${response.status} · ${latency}ms` })
    steps.push({ id: 'reply', label: '回复', ok: true, detail: scrub(reply || '(empty)', apiKey) || '(empty)' })
    return {
      ok: true,
      target,
      api,
      model,
      latency_ms: latency,
      steps,
      reply: scrub(reply || '(empty reply)', apiKey),
      upstream: {
        status: response.status,
        model: typeof body?.model === 'string' ? body.model : null,
        code: null,
        message: null,
        request_id: requestId || null,
      },
    }
  } catch (error) {
    const latency = Date.now() - started
    const code = classifyNetwork(error)
    const detail = scrub(networkDetail(error), apiKey)
    steps.push({ id: 'request', label: '上游请求', ok: false, detail })
    return {
      ok: false,
      target,
      api,
      model,
      latency_ms: latency,
      steps,
      upstream: { status: null, model: null, code: null, message: detail, request_id: null },
      error: {
        code,
        message: code === 'PROBE_TIMEOUT'
          ? `请求超时：${timeoutMs}ms 内没有收到 ${endpoint} 的响应`
          : `无法连接 ${endpoint}：${detail}`,
      },
    }
  }
}
