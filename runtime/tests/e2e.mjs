// deepseekRuntime acceptance suite (Phase-1 acceptance criteria).
//
// Boots the real runtime and two mock relay processes, then exercises the
// versioned HTTP API end to end: session lifecycle, SSE streaming, multi-turn
// context, skills, tool execution, two-user concurrency and isolation,
// cancellation, resume, delete, and the finish_reason relay quirk.
//
// Run with Node >= 20 (Node 24 recommended):
//   node runtime/tests/e2e.mjs
//
// Exits non-zero on any failed assertion and writes tests/report.json.

import { spawn } from 'node:child_process'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RUNTIME = path.resolve(HERE, '..')
const NODE = process.execPath
const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const DATA = path.join(RUNTIME, 'data', `e2e-${STAMP}`)
const REPORT = path.join(HERE, 'report.json')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const userKey = (id) => createHash('sha256').update(id).digest('hex').slice(0, 16)
const SESSION_RE = /^u[0-9a-f]{16}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function startProcess(label, args, env, logFile) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const proc = spawn(NODE, args, {
      cwd: RUNTIME,
      env: { ...process.env, ...env, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (c) => chunks.push(c))
    proc.stderr.on('data', (c) => chunks.push(c))
    proc.once('error', reject)
    proc.once('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`${label} exited early (${code}):\n${chunks.join('').slice(-4000)}`))
      }
    })
    resolve({
      proc,
      logs: () => chunks.join(''),
      async stop() {
        if (proc.exitCode !== null) return
        proc.kill('SIGTERM')
        for (let i = 0; i < 100; i += 1) {
          if (proc.exitCode !== null) break
          await sleep(100)
        }
        if (proc.exitCode === null) proc.kill('SIGKILL')
        if (logFile) await writeFile(logFile, chunks.join('')).catch(() => {})
      },
    })
  })
}

async function waitFor(url, predicate, what, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      const body = await res.json()
      if (predicate(res, body)) return body
      last = JSON.stringify(body)
    } catch (error) {
      last = String(error?.message ?? error)
    }
    await sleep(1000)
  }
  throw new Error(`timed out waiting for ${what}; last=${last}`)
}

const headersFor = (user, extra = {}) => ({
  'content-type': 'application/json',
  'x-user-id': user,
  ...extra,
})

async function httpJson(base, method, route, { user, body } = {}) {
  const res = await fetch(base + route, {
    method,
    headers: headersFor(user),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(120_000),
  })
  let json
  try {
    json = await res.json()
  } catch {
    json = undefined
  }
  return { status: res.status, json }
}

// Read one SSE response to completion, invoking onEvent per parsed event.
async function sse(base, route, { user, body, onEvent, timeoutMs = 180_000 }) {
  const started = Date.now()
  const res = await fetch(base + route, {
    method: 'POST',
    headers: headersFor(user),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (res.status !== 200) {
    let text = ''
    try { text = await res.text() } catch {}
    throw new Error(`SSE ${route} -> ${res.status}: ${text.slice(0, 500)}`)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const events = []
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      let event = 'message'
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data += line.slice(5).trim()
      }
      if (!data) continue
      let payload
      try { payload = JSON.parse(data) } catch { continue }
      events.push({ event, data: payload, at: Date.now() - started })
      onEvent?.(event, payload, Date.now() - started)
    }
  }
  const find = (name) => events.find((e) => e.event === name)?.data
  return {
    events,
    result: find('result'),
    error: find('error'),
    cancelled: find('cancelled'),
    ms: Date.now() - started,
  }
}

const sessionEvents = (run) =>
  run.events
    .filter((e) => e.event === 'notification' && e.data?.method === 'session.event')
    .map((e) => e.data.params?.event)
    .filter(Boolean)

// ---- boot -------------------------------------------------------------------

await rm(DATA, { recursive: true, force: true })
await mkdir(path.join(DATA, 'logs'), { recursive: true })

const [mockPort, quirkPort, failPort, serverPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()])
const mockLog = path.join(DATA, 'requests-a.jsonl')

const mock = await startProcess(
  'mock-llm',
  [path.join(HERE, 'mock-llm.mjs')],
  { MOCK_PORT: String(mockPort), MOCK_LOG: mockLog, MOCK_DELAY_MS: '200' },
  path.join(DATA, 'logs', 'mock-a.log'),
)
const quirk = await startProcess(
  'mock-llm-no-finish',
  [path.join(HERE, 'mock-llm.mjs')],
  { MOCK_PORT: String(quirkPort), MOCK_LOG: path.join(DATA, 'requests-quirk.jsonl'), MOCK_NO_FINISH: '1' },
  path.join(DATA, 'logs', 'mock-quirk.log'),
)
const failing = await startProcess(
  'mock-llm-401',
  [path.join(HERE, 'mock-llm.mjs')],
  { MOCK_PORT: String(failPort), MOCK_FAIL_STATUS: '401' },
  path.join(DATA, 'logs', 'mock-401.log'),
)

const server = await startProcess(
  'runtime',
  [path.join(RUNTIME, 'server.mjs')],
  {
    RUNTIME_PORT: String(serverPort),
    RUNTIME_DATA_DIR: DATA,
    RUNTIME_OPEN_BROWSER: '0',
    RUNTIME_MAX_PROCESSES: '4',
  },
  path.join(DATA, 'logs', 'server.log'),
)

const BASE = `http://127.0.0.1:${serverPort}`
const LLM_A = { baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'e2e-key', model: 'e2e-a' }
const LLM_B = { baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'e2e-key', model: 'e2e-b' }
const LLM_QUIRK = { baseUrl: `http://127.0.0.1:${quirkPort}/v1`, apiKey: 'e2e-key', model: 'e2e-quirk' }
const LLM_FAIL = { baseUrl: `http://127.0.0.1:${failPort}/v1`, apiKey: 'e2e-key', model: 'e2e-fail' }

const results = []
async function test(name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, ms: Date.now() - started, detail: detail ?? '' })
    console.log(`PASS  ${name}  (${Date.now() - started}ms)`)
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, detail: String(error?.message ?? error) })
    console.log(`FAIL  ${name}: ${error?.message ?? error}`)
  }
}

const state = {}

try {
  await waitFor(`${BASE}/healthz`, () => true, 'runtime healthz')
  await waitFor(`http://127.0.0.1:${mockPort}/v1`, () => true, 'mock-llm', 30_000).catch(() => {})

  await test('healthz reports an empty pool', async () => {
    const res = await fetch(`${BASE}/healthz`)
    const body = await res.json()
    assert(res.status === 200 && body.ok === true, 'healthz not ok')
    assert(body.users === 0, `expected users=0, got ${body.users}`)
    return JSON.stringify(body)
  })

  await test('POST /v1/sessions creates an isolated session id', async () => {
    const res = await httpJson(BASE, 'POST', '/v1/sessions', { user: 'alice', body: { llm: LLM_A } })
    assert(res.status === 201, `expected 201, got ${res.status} ${JSON.stringify(res.json)}`)
    assert(SESSION_RE.test(res.json.sessionId), `bad session id: ${res.json.sessionId}`)
    assert(res.json.sessionId.startsWith(`u${userKey('alice')}-`), 'session id not scoped to user key')
    state.aliceSession = res.json.sessionId
    return res.json.sessionId
  })

  await test('GET /v1/sessions/:id reports idle + model', async () => {
    const res = await httpJson(BASE, 'GET', `/v1/sessions/${state.aliceSession}`, { user: 'alice' })
    assert(res.status === 200, `expected 200, got ${res.status} ${JSON.stringify(res.json)}`)
    assert(res.json.state === 'idle', `expected idle, got ${res.json.state}`)
    assert(res.json.model === 'e2e-a', `expected model e2e-a, got ${res.json.model}`)
    return JSON.stringify(res.json)
  })

  await test('non-stream message returns the model reply', async () => {
    const res = await httpJson(BASE, 'POST', `/v1/sessions/${state.aliceSession}/messages`, {
      user: 'alice',
      body: { input: 'hello', llm: LLM_A },
    })
    assert(res.status === 200, `expected 200, got ${res.status} ${JSON.stringify(res.json)}`)
    assert(res.json.finalResponse === 'REAL-OK model=e2e-a', `unexpected reply: ${res.json.finalResponse}`)
    return res.json.finalResponse
  })

  await test('SSE stream emits turn events and a result', async () => {
    const run = await sse(BASE, `/v1/sessions/${state.aliceSession}/messages/stream`, {
      user: 'alice',
      body: { input: 'hello again', llm: LLM_A },
    })
    const events = sessionEvents(run)
    assert(run.result, `no result event; error=${JSON.stringify(run.error)}`)
    assert(events.some((e) => e.type === 'turn/start'), 'no turn/start event')
    assert(events.some((e) => e.type === 'turn/end'), 'no turn/end event')
    assert(run.result.finalResponse === 'REAL-OK model=e2e-a', `unexpected reply: ${run.result.finalResponse}`)
    return `${events.length} session events, ${run.ms}ms`
  })

  await test('multi-turn context and skills reach the model', async () => {
    const lines = (await readFile(mockLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    const multi = lines.find((l) => l.roles.includes('assistant') && l.roles.filter((r) => r === 'user').length >= 2)
    assert(multi, 'no request carried the earlier assistant turn')
    assert(multi.count >= 4, `expected >=4 messages in a 3rd-turn request, got ${multi.count}`)
    const skillsSeen = lines.some((l) => l.allText.includes('example-skill'))
    assert(skillsSeen, 'skill catalog (example-skill) never reached the model')
    return `roles=${multi.roles.join(',')}`
  })

  await test('agent executes a shell tool call', async () => {
    const run = await sse(BASE, `/v1/sessions/${state.aliceSession}/messages/stream`, {
      user: 'alice',
      body: { input: 'CALL_TOOL now', llm: LLM_A },
    })
    assert(run.result, `no result; error=${JSON.stringify(run.error)}`)
    assert(run.result.finalResponse.includes('TOOL-OK'), `tool flow did not complete: ${run.result.finalResponse}`)
    assert(run.result.finalResponse.includes('e2e-tool-ran'), `tool output missing: ${run.result.finalResponse}`)
    const events = sessionEvents(run)
    assert(events.some((e) => e.type === 'assistant/message'), 'no assistant message event')
    return run.result.finalResponse.slice(0, 120)
  })

  await test('agent loads a shared skill via the skill tool', async () => {
    const run = await sse(BASE, `/v1/sessions/${state.aliceSession}/messages/stream`, {
      user: 'alice',
      body: { input: 'CALL_SKILL now', llm: LLM_A },
    })
    assert(run.result, `no result; error=${JSON.stringify(run.error)}`)
    assert(run.result.finalResponse.includes('TOOL-OK'), `skill flow did not complete: ${run.result.finalResponse}`)
    assert(run.result.finalResponse.includes('example-skill'), `skill content missing: ${run.result.finalResponse}`)
    return run.result.finalResponse.slice(0, 120)
  })

  await test('two users are isolated (403 on foreign sessions)', async () => {
    const created = await httpJson(BASE, 'POST', '/v1/sessions', { user: 'bob', body: { llm: LLM_B } })
    assert(created.status === 201, `create bob session -> ${created.status}`)
    state.bobSession = created.json.sessionId

    const reply = await httpJson(BASE, 'POST', `/v1/sessions/${state.bobSession}/messages`, {
      user: 'bob',
      body: { input: 'hi bob', llm: LLM_B },
    })
    assert(reply.status === 200 && reply.json.finalResponse === 'REAL-OK model=e2e-b', `bob reply: ${JSON.stringify(reply.json)}`)

    const peek = await httpJson(BASE, 'GET', `/v1/sessions/${state.aliceSession}`, { user: 'bob' })
    assert(peek.status === 403, `bob read alice session -> ${peek.status}`)
    const write = await httpJson(BASE, 'POST', `/v1/sessions/${state.aliceSession}/messages`, {
      user: 'bob',
      body: { input: 'hijack' },
    })
    assert(write.status === 403, `bob wrote alice session -> ${write.status}`)

    const aliceDir = path.join(DATA, 'sessions', userKey('alice'))
    const bobDir = path.join(DATA, 'sessions', userKey('bob'))
    const { readdir } = await import('node:fs/promises')
    const aliceGroups = await readdir(aliceDir)
    const bobHits = []
    for (const group of await readdir(bobDir)) bobHits.push(...await readdir(path.join(bobDir, group)).catch(() => []))
    assert(aliceGroups.length > 0, 'alice has no session root')
    assert(!bobHits.includes(state.aliceSession), 'alice session dir leaked into bob storage')
    return 'cross-user reads/writes 403; storage roots disjoint'
  })

  await test('two users run concurrently', async () => {
    const aliceRun = sse(BASE, `/v1/sessions/${state.aliceSession}/messages/stream`, {
      user: 'alice',
      body: { input: 'SLOW alice turn', llm: LLM_A },
    })
    await sleep(1500)
    const bobRun = await sse(BASE, `/v1/sessions/${state.bobSession}/messages/stream`, {
      user: 'bob',
      body: { input: 'bob quick turn', llm: LLM_B },
    })
    const alice = await aliceRun
    assert(alice.result?.finalResponse?.includes('slow-39'), `alice slow run incomplete: ${JSON.stringify(alice.error)}`)
    assert(bobRun.result?.finalResponse === 'REAL-OK model=e2e-b', 'bob run wrong reply')
    assert(alice.ms > bobRun.ms, 'runs did not overlap (alice finished before bob)')
    return `alice ${alice.ms}ms, bob ${bobRun.ms}ms`
  })

  await test('cancel interrupts an in-flight turn; session resumes after', async () => {
    let notifiedAt = null
    const runPromise = sse(BASE, `/v1/sessions/${state.aliceSession}/messages/stream`, {
      user: 'alice',
      body: { input: 'SLOW cancel me', llm: LLM_A },
      onEvent: (event, payload, at) => {
        if (notifiedAt === null && payload?.method === 'session.status' && payload.params?.status === 'running') {
          notifiedAt = at
        }
      },
    })
    const cancelDeadline = Date.now() + 120_000
    while (notifiedAt === null && Date.now() < cancelDeadline) await sleep(100)
    assert(notifiedAt !== null, 'never saw the running notification')
    const cancel = await httpJson(BASE, 'POST', `/v1/sessions/${state.aliceSession}/cancel`, { user: 'alice' })
    assert(cancel.status === 200 && cancel.json.cancelled === true, `cancel -> ${cancel.status} ${JSON.stringify(cancel.json)}`)
    const run = await runPromise
    assert(run.cancelled || run.error, `stream ended without cancelled/error: ${JSON.stringify(run.result)}`)
    assert(run.ms < 60_000, 'stream did not end promptly after cancel')

    const status = await httpJson(BASE, 'GET', `/v1/sessions/${state.aliceSession}`, { user: 'alice' })
    assert(status.status === 200 && status.json.state === 'idle', `post-cancel status: ${JSON.stringify(status.json)}`)

    const after = await httpJson(BASE, 'POST', `/v1/sessions/${state.aliceSession}/messages`, {
      user: 'alice',
      body: { input: 'after cancel', llm: LLM_A },
    })
    assert(after.status === 200 && after.json.finalResponse === 'REAL-OK model=e2e-a', `post-cancel run: ${JSON.stringify(after.json)}`)
    return `cancelled at +${run.ms}ms; resumed fine`
  })

  await test('resume restores a retired session', async () => {
    await httpJson(BASE, 'POST', `/v1/sessions/${state.aliceSession}/cancel`, { user: 'alice' })
    const res = await httpJson(BASE, 'POST', `/v1/sessions/${state.aliceSession}/resume`, {
      user: 'alice',
      body: { llm: LLM_A },
    })
    assert(res.status === 200 && res.json.sessionId === state.aliceSession, `resume -> ${res.status} ${JSON.stringify(res.json)}`)
    const status = await httpJson(BASE, 'GET', `/v1/sessions/${state.aliceSession}`, { user: 'alice' })
    assert(status.json.loaded === true, `expected loaded=true after resume, got ${JSON.stringify(status.json)}`)
    return 'process re-spawned and history resumed'
  })

  await test('DELETE removes the session', async () => {
    const del = await httpJson(BASE, 'DELETE', `/v1/sessions/${state.bobSession}`, { user: 'bob' })
    assert(del.status === 200 && del.json.deleted === true, `delete -> ${del.status} ${JSON.stringify(del.json)}`)
    const status = await httpJson(BASE, 'GET', `/v1/sessions/${state.bobSession}`, { user: 'bob' })
    assert(status.status === 404, `status after delete -> ${status.status}`)
    return 'deleted; status now 404'
  })

  await test('relay without finish_reason still completes', async () => {
    const created = await httpJson(BASE, 'POST', '/v1/sessions', { user: 'carol', body: { llm: LLM_QUIRK } })
    assert(created.status === 201, `create carol -> ${created.status}`)
    const run = await sse(BASE, `/v1/sessions/${created.json.sessionId}/messages/stream`, {
      user: 'carol',
      body: { input: 'quirk relay hello', llm: LLM_QUIRK },
    })
    assert(run.result, `no result; error=${JSON.stringify(run.error)}`)
    assert(run.result.finalResponse === 'REAL-OK model=e2e-quirk', `unexpected reply: ${run.result.finalResponse}`)
    const events = sessionEvents(run)
    const ended = events.find((e) => e.type === 'turn/end')
    assert(ended?.data?.reason?.kind === 'completed', `turn did not complete: ${JSON.stringify(ended?.data)}`)
    return 'stream without finish_reason mapped to a completed turn'
  })

  await test('upstream 401 surfaces as a run error, not an empty reply', async () => {
    const created = await httpJson(BASE, 'POST', '/v1/sessions', { user: 'dave', body: { llm: LLM_FAIL } })
    assert(created.status === 201, `create dave -> ${created.status}`)

    const res = await httpJson(BASE, 'POST', `/v1/sessions/${created.json.sessionId}/messages`, {
      user: 'dave',
      body: { input: 'ping', llm: LLM_FAIL },
    })
    assert(res.status === 502, `expected 502, got ${res.status} ${JSON.stringify(res.json)}`)
    assert(/401|Invalid token/i.test(res.json?.error?.message ?? ''), `error message lost the upstream detail: ${JSON.stringify(res.json)}`)

    const run = await sse(BASE, `/v1/sessions/${created.json.sessionId}/messages/stream`, {
      user: 'dave',
      body: { input: 'ping again', llm: LLM_FAIL },
    })
    assert(!run.result, `failed turn must not emit a result event: ${JSON.stringify(run.result)}`)
    assert(run.error && /401|Invalid token/i.test(run.error.message), `stream error lost the upstream detail: ${JSON.stringify(run.error)}`)
    return `502 / SSE error: ${res.json.error.message.slice(0, 80)}`
  })

  await test('web UI assets are served from runtime/web', async () => {
    const index = await fetch(`${BASE}/`)
    const html = await index.text()
    assert(index.status === 200 && /text\/html/.test(index.headers.get('content-type') ?? ''), `GET / -> ${index.status}`)
    assert(html.includes('/styles.css') && html.includes('/app.js') && html.includes('id="sessionList"'), 'index.html missing expected markup')
    const css = await fetch(`${BASE}/styles.css`)
    assert(css.status === 200 && /text\/css/.test(css.headers.get('content-type') ?? ''), `styles.css -> ${css.status}`)
    const js = await fetch(`${BASE}/app.js`)
    assert(js.status === 200 && /javascript/.test(js.headers.get('content-type') ?? ''), `app.js -> ${js.status}`)
    const jsText = await js.text()
    assert(jsText.includes('/v1/sessions') && jsText.includes('/messages/stream'), 'app.js does not call the session API')
    const ico = await fetch(`${BASE}/favicon.svg`)
    assert(ico.status === 200 && /svg/.test(ico.headers.get('content-type') ?? ''), `favicon.svg -> ${ico.status}`)
    const leak = await fetch(`${BASE}/server.mjs`)
    assert(leak.status === 404, `non-allowlisted file served: ${leak.status}`)
    return 'index + css + js + favicon; non-allowlisted path 404'
  })

  await test('session list and history rebuild a persisted conversation', async () => {
    const list = await httpJson(BASE, 'GET', '/v1/sessions', { user: 'alice' })
    assert(list.status === 200, `list -> ${list.status} ${JSON.stringify(list.json)}`)
    const found = list.json.sessions.find((s) => s.sessionId === state.aliceSession)
    assert(found, `alice session missing from list: ${JSON.stringify(list.json)}`)
    assert(typeof found.title === 'string' && found.title.length > 0, 'session summary has no title')
    assert(found.turns >= 4, `expected >=4 turns in summary, got ${found.turns}`)
    assert(found.model === 'e2e-a', `unexpected model in summary: ${found.model}`)
    const hist = await httpJson(BASE, 'GET', `/v1/sessions/${state.aliceSession}/history`, { user: 'alice' })
    assert(hist.status === 200, `history -> ${hist.status} ${JSON.stringify(hist.json)}`)
    const items = hist.json.items ?? []
    assert(items.filter((i) => i.role === 'user').length >= 4, `expected >=4 user items, got ${items.length}`)
    const assistants = items.filter((i) => i.role === 'assistant')
    assert(
      assistants.some((a) => (a.parts ?? []).some((p) => p.type === 'tool' && p.name === 'pwsh' && p.result && p.result.includes('e2e-tool-ran'))),
      'shell tool call/result not reconstructed',
    )
    assert(
      assistants.some((a) => (a.parts ?? []).some((p) => p.type === 'text' && p.text.includes('REAL-OK'))),
      'assistant text not reconstructed',
    )
    return `${list.json.sessions.length} session(s); ${items.length} history items`
  })

  await test('session history enforces ownership and 404s', async () => {
    const foreign = await httpJson(BASE, 'GET', `/v1/sessions/${state.aliceSession}/history`, { user: 'bob' })
    assert(foreign.status === 403, `foreign history -> ${foreign.status} ${JSON.stringify(foreign.json)}`)
    const bad = await httpJson(BASE, 'GET', '/v1/sessions/not-a-session/history', { user: 'alice' })
    assert(bad.status === 400, `malformed history -> ${bad.status}`)
    const missing = await httpJson(BASE, 'GET', `/v1/sessions/u${userKey('alice')}-00000000-0000-4000-8000-000000000000/history`, { user: 'alice' })
    assert(missing.status === 404, `missing history -> ${missing.status}`)
    return '403 foreign / 400 malformed / 404 unknown'
  })
} finally {
  await server.stop()
  await mock.stop()
  await quirk.stop()
  await failing.stop()
  const passed = results.filter((r) => r.ok).length
  const report = {
    stamp: STAMP,
    node: process.version,
    dataDir: DATA,
    passed,
    failed: results.length - passed,
    results,
  }
  await writeFile(REPORT, JSON.stringify(report, null, 2)).catch(() => {})
  console.log(`\n${passed}/${results.length} checks passed; report: ${REPORT}`)
  console.log(`server log: ${path.join(DATA, 'logs', 'server.log')}`)
  if (passed !== results.length) process.exitCode = 1
}
