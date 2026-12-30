// Agent Runtime Platform V0.1 acceptance suite.
//
// Boots a mock OpenAI-compatible relay and the platform server in-process
// (real SQLite store, real Harness SDK child processes) and exercises the
// control plane + data plane end to end:
//   resources (credential/model/skill/mcp) -> profile versioning -> agent ->
//   session -> runs/SSE/events -> history -> worker reuse -> cancel/resume ->
//   profile version isolation -> tenant/principal isolation -> cleanup.
//
// Run with Node >= 22.5 (needs node:sqlite; Node 24 recommended):
//   node runtime/platform/tests/e2e.mjs
//
// Writes tests/report.json and exits non-zero on failure.

import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config.mjs'
import { createPlatform } from '../server.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLATFORM_DIR = path.resolve(HERE, '..')
const RUNTIME_DIR = path.resolve(PLATFORM_DIR, '..')
const NODE = process.execPath
const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const DATA = path.join(PLATFORM_DIR, 'data', `e2e-${STAMP}`)
const REPORT = path.join(HERE, 'report.json')
const SKILL_FIXTURE = path.join(HERE, 'fixtures', 'skills', 'example-skill')
const TOKEN = 'platform-e2e-token'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

function waitPort(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(port, '127.0.0.1')
      socket.once('connect', () => {
        socket.destroy()
        resolve()
      })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() > deadline) reject(new Error(`port ${port} did not open`))
        else setTimeout(attempt, 150)
      })
    }
    attempt()
  })
}

const ALICE = { 'x-tenant-id': 'tenant-a', 'x-application-id': 'app-a', 'x-principal-id': 'alice' }
const BOB = { ...ALICE, 'x-principal-id': 'bob' }
const TENANT_B = { 'x-tenant-id': 'tenant-b', 'x-application-id': 'app-b', 'x-principal-id': 'zoe' }

async function httpJson(method, route, { ctx = ALICE, body, token = TOKEN } = {}) {
  const headers = { 'content-type': 'application/json', ...ctx }
  if (token !== null) headers.authorization = `Bearer ${token}`
  const res = await fetch(BASE + route, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(180_000),
  })
  let json
  try {
    json = await res.json()
  } catch {
    json = undefined
  }
  return { status: res.status, json, headers: res.headers }
}

async function sseStart(route, { ctx = ALICE, body } = {}) {
  const res = await fetch(BASE + route, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      ...ctx,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  })
  if (res.status !== 200) {
    const text = await res.text().catch(() => '')
    throw new Error(`SSE ${route} -> ${res.status}: ${text.slice(0, 500)}`)
  }
  const runId = res.headers.get('x-run-id')
  const read = async () => {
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
        try {
          events.push({ event, data: JSON.parse(data) })
        } catch {}
      }
    }
    return events
  }
  return { res, runId, contentType: res.headers.get('content-type') || '', read }
}

async function ssePost(route, options) {
  const stream = await sseStart(route, options)
  return { ...stream, events: await stream.read() }
}

async function readMockLog(logFile) {
  try {
    const text = await readFile(logFile, 'utf8')
    return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

/** Build a stored (uncompressed) zip so the archive upload path is exercised. */
function buildZip(entries) {
  const locals = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8')
    const data = Buffer.from(entry.content, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt32LE(data.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += local.length + name.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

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

await rm(DATA, { recursive: true, force: true })
await mkdir(path.join(DATA, 'logs'), { recursive: true })

const mockPort = await freePort()
const mockLog = path.join(DATA, 'mock-requests.jsonl')
const mockProc = spawn(NODE, [path.join(RUNTIME_DIR, 'tests', 'mock-llm.mjs')], {
  cwd: RUNTIME_DIR,
  env: {
    ...process.env,
    MOCK_PORT: String(mockPort),
    MOCK_HOST: '127.0.0.1',
    MOCK_LOG: mockLog,
    MOCK_DELAY_MS: '150',
    NODE_NO_WARNINGS: '1',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
})
await waitPort(mockPort)

const config = loadConfig({
  ...process.env,
  PLATFORM_PORT: '0',
  PLATFORM_BIND: '127.0.0.1',
  PLATFORM_TOKEN: TOKEN,
  PLATFORM_DATA_DIR: DATA,
  PLATFORM_MAX_PROCESSES: '4',
  PLATFORM_WORKER_IDLE_MS: '600000',
  PLATFORM_INIT_TIMEOUT_MS: '120000',
  LLM_BASE_URL: '',
  LLM_MODEL: '',
  LLM_API_KEY: '',
})
const platform = await createPlatform(config)
await new Promise((resolve) => platform.server.listen(0, '127.0.0.1', resolve))
const BASE = `http://127.0.0.1:${platform.server.address().port}`

const state = {}
const SECRET = 'sk-platform-e2e-SECRET-123456'

try {
  await test('healthz is public and reports engine status', async () => {
    const res = await fetch(`${BASE}/healthz`)
    const body = await res.json()
    assert(res.status === 200 && body.ok === true, `healthz: ${res.status} ${JSON.stringify(body)}`)
    assert(body.service === 'agent-runtime-platform', `service name: ${body.service}`)
    assert(body.engine?.ok === true && body.engine?.engine === 'harness', `engine: ${JSON.stringify(body.engine)}`)
    return `node=${body.node} engine=${body.engine.engine}`
  })

  await test('API requires bearer token when configured', async () => {
    const none = await httpJson('GET', '/v1/agents', { token: null })
    assert(none.status === 401, `missing token -> ${none.status}`)
    const wrong = await httpJson('GET', '/v1/agents', { token: 'wrong-token' })
    assert(wrong.status === 401, `wrong token -> ${wrong.status}`)
    return '401 without / with wrong token'
  })

  await test('credential is encrypted at rest and never echoed', async () => {
    const created = await httpJson('POST', '/v1/credentials', {
      body: { name: 'relay-key', kind: 'api_key', value: SECRET },
    })
    assert(created.status === 201, `create credential -> ${created.status} ${JSON.stringify(created.json)}`)
    assert(created.json.id?.startsWith('cred_'), `credential id: ${created.json.id}`)
    assert(!JSON.stringify(created.json).includes(SECRET), 'secret leaked in POST response')
    state.credentialId = created.json.id

    const got = await httpJson('GET', `/v1/credentials/${state.credentialId}`)
    assert(got.status === 200 && !JSON.stringify(got.json).includes(SECRET), 'secret leaked in GET response')
    const list = await httpJson('GET', '/v1/credentials')
    assert(list.status === 200 && !JSON.stringify(list.json).includes(SECRET), 'secret leaked in list response')

    const row = platform.store.getCredentialRow('tenant-a', state.credentialId)
    assert(row.secret_enc.startsWith('v1:') && !row.secret_enc.includes(SECRET), `secret not encrypted: ${row.secret_enc.slice(0, 12)}`)
    for (const file of [config.dbFile, `${config.dbFile}-wal`]) {
      try {
        const raw = await readFile(file)
        assert(!raw.includes(Buffer.from(SECRET)), `plaintext secret found in ${path.basename(file)}`)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    return 'AES-GCM at rest; absent from responses and DB files'
  })

  await test('model registry references credential and blocks unsafe deletes', async () => {
    state.modelCredential = await httpJson('POST', '/v1/credentials', {
      body: { name: 'model-key', value: { api_key: SECRET } },
    })
    assert(state.modelCredential.status === 201, `credential create -> ${state.modelCredential.status}`)

    const bad = await httpJson('POST', '/v1/models', {
      body: { name: 'bad', model: 'm', base_url: `http://127.0.0.1:${mockPort}/v1`, credential_id: 'cred_missing' },
    })
    assert(bad.status === 400, `unknown credential -> ${bad.status}`)

    const model = await httpJson('POST', '/v1/models', {
      body: {
        name: 'platform-a1',
        model: 'platform-a1',
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        credential_id: state.modelCredential.json.id,
        context_window: 64000,
        max_output: 2048,
      },
    })
    assert(model.status === 201 && model.json.id?.startsWith('mdl_'), `create model -> ${model.status} ${JSON.stringify(model.json)}`)
    assert(!JSON.stringify(model.json).includes(SECRET), 'secret leaked in model response')
    state.modelId = model.json.id

    const block = await httpJson('DELETE', `/v1/credentials/${state.modelCredential.json.id}`)
    assert(block.status === 409 && block.json?.error?.code === 'RESOURCE_IN_USE', `delete bound credential -> ${block.status} ${JSON.stringify(block.json)}`)
    return `model=${state.modelId} credential ref protected`
  })

  await test('skill registry validates SKILL.md and metadata', async () => {
    const bad = await httpJson('POST', '/v1/skills', { body: { path: path.join(DATA, 'not-a-skill') } })
    assert(bad.status === 400, `missing SKILL.md -> ${bad.status}`)
    const skill = await httpJson('POST', '/v1/skills', {
      body: { path: SKILL_FIXTURE, version: '1.0.0' },
    })
    assert(skill.status === 201 && skill.json.id?.startsWith('skl_'), `register skill -> ${skill.status} ${JSON.stringify(skill.json)}`)
    assert(skill.json.name === 'example-skill', `skill name parsed from frontmatter: ${skill.json.name}`)
    assert(skill.json.description.includes('fixture skill'), 'skill description not parsed')
    state.skillId = skill.json.id
    return `${state.skillId} (${skill.json.name})`
  })

  await test('MCP registry separates config from credentials', async () => {
    const headerLeak = await httpJson('POST', '/v1/mcp-servers', {
      body: {
        name: 'bad-http',
        transport: 'http',
        url: 'http://127.0.0.1:9/mcp',
        config: { headers: { Authorization: 'Bearer nope' } },
      },
    })
    assert(headerLeak.status === 400, `secret in config.headers -> ${headerLeak.status}`)

    const httpMcp = await httpJson('POST', '/v1/mcp-servers', {
      body: {
        name: 'mock-http',
        transport: 'http',
        url: 'http://127.0.0.1:9/mcp',
        auth: { type: 'bearer', credential_id: state.credentialId },
      },
    })
    assert(httpMcp.status === 201 && httpMcp.json.id?.startsWith('mcp_'), `create http mcp -> ${httpMcp.status} ${JSON.stringify(httpMcp.json)}`)
    assert(!JSON.stringify(httpMcp.json).includes(SECRET), 'secret leaked in mcp response')
    state.mcpId = httpMcp.json.id

    const stdioMcp = await httpJson('POST', '/v1/mcp-servers', {
      body: {
        name: 'mock-stdio',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'console.error("mock mcp")'],
        auth: { type: 'api_key', credential_id: state.credentialId, env_var: 'MOCK_MCP_KEY' },
      },
    })
    assert(stdioMcp.status === 201, `create stdio mcp -> ${stdioMcp.status} ${JSON.stringify(stdioMcp.json)}`)
    state.stdioMcpId = stdioMcp.json.id

    const resolvedHttp = platform.resources.mcp.resolveForExecution(
      'tenant-a',
      platform.store.getMcpServerRow('tenant-a', state.mcpId),
    )
    assert(resolvedHttp.engine_config.headers.Authorization === `Bearer ${SECRET}`, 'bearer auth not materialized for engine')
    assert(resolvedHttp.engine_config.transport === 'streamable-http', `transport: ${resolvedHttp.engine_config.transport}`)

    const resolvedStdio = platform.resources.mcp.resolveForExecution(
      'tenant-a',
      platform.store.getMcpServerRow('tenant-a', state.stdioMcpId),
    )
    assert(resolvedStdio.engine_config.env.MOCK_MCP_KEY === SECRET, 'stdio auth env not injected for engine')
    assert(Array.isArray(resolvedStdio.engine_config.args), 'stdio args missing')

    const boundDelete = await httpJson('DELETE', `/v1/credentials/${state.credentialId}`)
    assert(boundDelete.status === 409, `delete credential bound to mcp -> ${boundDelete.status}`)

    const del = await httpJson('DELETE', `/v1/mcp-servers/${state.stdioMcpId}`)
    assert(del.status === 200 && del.json.deleted === true, `delete mcp -> ${del.status}`)
    return 'bearer/api_key materialized only in engine config; config.headers rejects secrets'
  })

  await test('agent profile create + version snapshot isolation', async () => {
    const badModel = await httpJson('POST', '/v1/agent-profiles', {
      body: { name: 'bad', config: { model_ref: 'mdl_missing' } },
    })
    assert(badModel.status === 400, `unknown model_ref -> ${badModel.status}`)

    const profile = await httpJson('POST', '/v1/agent-profiles', {
      body: {
        name: 'assistant-v1',
        description: 'acceptance profile',
        config: {
          engine_type: 'harness',
          system_prompt: 'PLATFORM-V1-PROMPT-ALPHA',
          model_ref: state.modelId,
          skill_refs: [state.skillId],
          tool_policy: { deny: ['web'] },
          sandbox_policy: { mode: 'workspace-write' },
        },
      },
    })
    assert(profile.status === 201 && profile.json.id?.startsWith('apro_'), `create profile -> ${profile.status} ${JSON.stringify(profile.json)}`)
    assert(profile.json.current_version === 1, `initial version: ${profile.json.current_version}`)
    state.profileId = profile.json.id

    const agent1 = await httpJson('POST', '/v1/agents', { body: { profile_id: state.profileId, name: 'agent-a1' } })
    assert(agent1.status === 201 && agent1.json.id?.startsWith('agt_'), `create agent1 -> ${agent1.status} ${JSON.stringify(agent1.json)}`)
    assert(agent1.json.profile_version === 1, `agent1 pinned version: ${agent1.json.profile_version}`)
    assert(agent1.json.workspace_id?.startsWith('ws_'), `agent workspace: ${agent1.json.workspace_id}`)
    state.agent1 = agent1.json

    state.model2 = await httpJson('POST', '/v1/models', {
      body: {
        name: 'platform-a2',
        model: 'platform-a2',
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        credential_id: state.modelCredential.json.id,
        max_output: 1024,
      },
    })
    assert(state.model2.status === 201, `create model2 -> ${state.model2.status}`)

    const updated = await httpJson('PUT', `/v1/agent-profiles/${state.profileId}`, {
      body: { config: { system_prompt: 'PLATFORM-V2-PROMPT-BETA', model_ref: state.model2.json.id } },
    })
    assert(updated.status === 200 && updated.json.current_version === 2, `update profile -> ${updated.status} ${JSON.stringify(updated.json)}`)
    assert(updated.json.config.system_prompt === 'PLATFORM-V2-PROMPT-BETA', 'updated prompt missing')
    assert(updated.json.config.model_ref === state.model2.json.id, 'updated model_ref missing')
    assert(updated.json.config.skill_refs?.[0] === state.skillId, 'merge dropped skill_refs')
    assert(updated.json.config.tool_policy?.deny?.[0] === 'web', 'merge dropped tool_policy.deny')

    const v1 = await httpJson('GET', `/v1/agent-profiles/${state.profileId}/versions/1`)
    const v2 = await httpJson('GET', `/v1/agent-profiles/${state.profileId}/versions/2`)
    assert(v1.status === 200 && v1.json.config.system_prompt === 'PLATFORM-V1-PROMPT-ALPHA', 'version 1 snapshot mutated')
    assert(v2.status === 200 && v2.json.config.system_prompt === 'PLATFORM-V2-PROMPT-BETA', 'version 2 snapshot missing')

    const agent2 = await httpJson('POST', '/v1/agents', { body: { profile_id: state.profileId, name: 'agent-a2' } })
    assert(agent2.status === 201 && agent2.json.profile_version === 2, `agent2 -> ${agent2.status} ${JSON.stringify(agent2.json)}`)
    state.agent2 = agent2.json

    const stillOld = await httpJson('GET', `/v1/agents/${state.agent1.id}`)
    assert(stillOld.status === 200 && stillOld.json.profile_version === 1, 'agent1 version changed after profile update')

    const modelDelete = await httpJson('DELETE', `/v1/models/${state.modelId}`)
    assert(modelDelete.status === 409, `delete model referenced by profile -> ${modelDelete.status}`)
    return `profile ${state.profileId} v1/v2 snapshots; agent1 pinned v1, agent2 pinned v2`
  })

  let firstRunId = null
  await test('session create + non-stream message runs on real Harness engine', async () => {
    const session = await httpJson('POST', '/v1/sessions', { body: { agent_id: state.agent1.id, title: 'e2e main' } })
    assert(session.status === 201, `create session -> ${session.status} ${JSON.stringify(session.json)}`)
    assert(session.json.session_id?.startsWith('ses_'), `runtime session id: ${session.json.session_id}`)
    assert(session.json.engine_session_id?.startsWith('session-'), `engine session id: ${session.json.engine_session_id}`)
    assert(session.json.worker_id?.startsWith('wrk_'), `worker bound: ${session.json.worker_id}`)
    assert(session.json.status === 'active', `session status: ${session.json.status}`)
    state.session1 = session.json

    const res = await httpJson('POST', `/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'hello platform', stream: false },
    })
    assert(res.status === 200, `message -> ${res.status} ${JSON.stringify(res.json)}`)
    assert(res.json.status === 'COMPLETED', `run status: ${res.json.status} error=${JSON.stringify(res.json.error)}`)
    assert(res.json.output === 'REAL-OK model=platform-a1', `unexpected output: ${res.json.output}`)
    assert(res.json.model === 'platform-a1', `run model: ${res.json.model}`)
    assert(res.json.usage?.output_tokens > 0, `usage missing: ${JSON.stringify(res.json.usage)}`)
    const types = res.json.events.map((event) => event.type)
    for (const expected of ['run.started', 'message.started', 'message.delta', 'message.completed', 'run.completed']) {
      assert(types.includes(expected), `missing event ${expected} in ${JSON.stringify(types)}`)
    }
    for (const event of res.json.events) {
      assert(typeof event.seq === 'number' && event.run_id === res.json.run_id, `event shape: ${JSON.stringify(event)}`)
    }
    state.session1 = (await httpJson('GET', `/v1/sessions/${state.session1.session_id}`)).json
    firstRunId = res.json.run_id
    state.firstRunId = firstRunId

    const log = await readMockLog(mockLog)
    const req = log.at(-1)
    assert(req?.model === 'platform-a1', `relay model: ${req?.model}`)
    assert(req.system.includes('PLATFORM-V1-PROMPT-ALPHA'), 'profile v1 system prompt not applied')
    assert(!req.system.includes('PLATFORM-V2-PROMPT-BETA'), 'v2 prompt leaked into v1 agent')
    assert(req.allText.includes('example-skill'), 'registered skill catalog not visible to model')
    return `run ${firstRunId} completed; system prompt + skill catalog verified via relay log`
  })

  await test('SSE streaming emits unified runtime events', async () => {
    const run = await ssePost(`/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'hello via stream' },
    })
    assert(run.contentType.includes('text/event-stream'), `content-type: ${run.contentType}`)
    assert(run.runId?.startsWith('run_'), `x-run-id header: ${run.runId}`)
    const types = run.events.map((item) => item.event)
    for (const expected of ['run.started', 'message.started', 'message.delta', 'message.completed', 'run.completed']) {
      assert(types.includes(expected), `missing SSE event ${expected} in ${JSON.stringify(types)}`)
    }
    const completed = run.events.find((item) => item.event === 'run.completed')
    assert(completed.data.data.output === 'REAL-OK model=platform-a1', `stream output: ${JSON.stringify(completed.data.data)}`)
    const delta = run.events.find((item) => item.event === 'message.delta')
    assert(delta.data.data.delta.includes('REAL-OK'), `delta payload: ${JSON.stringify(delta.data.data)}`)
    assert(delta.data.data.mode === 'complete_message', `delta mode: ${delta.data.data.mode}`)
    return `${run.events.length} SSE events for ${run.runId}`
  })

  await test('multi-turn context is preserved across turns', async () => {
    const res = await httpJson('POST', `/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'turn three', stream: false },
    })
    assert(res.status === 200 && res.json.status === 'COMPLETED', `turn three: ${res.status} ${JSON.stringify(res.json.error)}`)
    const log = await readMockLog(mockLog)
    const req = log.at(-1)
    assert(req.roles.includes('assistant') && req.roles.filter((role) => role === 'user').length >= 3, `roles: ${req.roles.join(',')}`)
    assert(req.allText.includes('hello platform') && req.allText.includes('hello via stream'), 'earlier turns missing from context')
    return `roles=${req.roles.join(',')}`
  })

  await test('tool call emits tool.started/tool.completed and persists result', async () => {
    const run = await ssePost(`/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'CALL_TOOL now' },
    })
    const types = run.events.map((item) => item.event)
    assert(types.includes('tool.started') && types.includes('tool.completed'), `tool events missing: ${JSON.stringify(types)}`)
    const completed = run.events.find((item) => item.event === 'run.completed')
    assert(completed?.data?.data?.output?.includes('TOOL-OK'), `tool turn output: ${JSON.stringify(completed?.data)}`)
    assert(completed.data.data.output.includes('e2e-tool-ran'), `tool output missing marker: ${completed.data.data.output}`)
    const started = run.events.find((item) => item.event === 'tool.started')
    const finished = run.events.find((item) => item.event === 'tool.completed')
    assert(started.data.data.call_id && finished.data.data.call_id === started.data.data.call_id, 'tool call ids mismatch')
    assert(finished.data.data.content.includes('e2e-tool-ran'), `tool result: ${finished.data.data.content}`)
    assert(finished.data.data.is_error === false, `tool error flag: ${finished.data.data.is_error}`)
    const runRow = await httpJson('GET', `/v1/runs/${run.runId}`)
    assert(runRow.status === 200 && runRow.json.status === 'COMPLETED', `run row: ${JSON.stringify(runRow.json)}`)
    assert(runRow.json.tool_calls.length >= 1 && runRow.json.tool_calls[0].result.includes('e2e-tool-ran'), `run tool_calls: ${JSON.stringify(runRow.json.tool_calls)}`)
    state.toolRunId = run.runId
    return `tool=${started.data.data.name} call=${started.data.data.call_id}`
  })

  await test('skill call emits skill.started/skill.completed from staged skill dir', async () => {
    const run = await ssePost(`/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'CALL_SKILL now' },
    })
    const types = run.events.map((item) => item.event)
    assert(types.includes('skill.started') && types.includes('skill.completed'), `skill events missing: ${JSON.stringify(types)}`)
    const started = run.events.find((item) => item.event === 'skill.started')
    assert(started.data.data.skill_name === 'example-skill', `skill name: ${JSON.stringify(started.data.data)}`)
    const completed = run.events.find((item) => item.event === 'run.completed')
    assert(completed?.data?.data?.output?.includes('example-skill'), `skill turn output: ${JSON.stringify(completed?.data)}`)
    return `skill=${started.data.data.skill_name}`
  })

  await test('session history and run event queries return persisted data', async () => {
    const hist = await httpJson('GET', `/v1/sessions/${state.session1.session_id}/messages`)
    assert(hist.status === 200, `history -> ${hist.status} ${JSON.stringify(hist.json)}`)
    const messages = hist.json.messages ?? []
    assert(messages.filter((m) => m.role === 'user').length >= 5, `user messages: ${messages.length}`)
    assert(messages.some((m) => m.role === 'assistant' && m.content.includes('REAL-OK')), 'assistant reply missing from history')
    assert(messages.some((m) => m.role === 'tool' && String(m.content).includes('e2e-tool-ran')), 'tool result missing from history')
    assert(hist.json.model === 'platform-a1', `history model: ${hist.json.model}`)

    const events = await httpJson('GET', `/v1/runs/${state.firstRunId}/events`)
    assert(events.status === 200 && events.json.items.length >= 4, `run events -> ${events.status} ${JSON.stringify(events.json).slice(0, 200)}`)
    const seqs = events.json.items.map((item) => item.seq)
    assert(seqs.every((seq, idx) => idx === 0 || seq > seqs[idx - 1]), `event seq not ascending: ${seqs}`)
    const after = await httpJson('GET', `/v1/runs/${state.firstRunId}/events?after_seq=${seqs.at(-1)}`)
    assert(after.status === 200 && after.json.items.length === 0, `after_seq did not filter: ${after.json.items.length}`)
    return `${messages.length} messages, ${events.json.items.length} events for first run`
  })

  await test('in-flight run rejects concurrent turn and supports cancel + resume', async () => {
    const stream = await sseStart(`/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'SLOW cancel me' },
    })
    assert(stream.runId?.startsWith('run_'), 'no run id for slow turn')
    await sleep(600)
    const busy = await httpJson('POST', `/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'concurrent', stream: false },
    })
    assert(busy.status === 409 && busy.json?.error?.code === 'SESSION_BUSY', `concurrent turn -> ${busy.status} ${JSON.stringify(busy.json)}`)

    const cancel = await httpJson('POST', `/v1/runs/${stream.runId}/cancel`)
    assert(cancel.status === 200 && cancel.json.cancelled === true, `cancel -> ${cancel.status} ${JSON.stringify(cancel.json)}`)
    assert(cancel.json.run?.status === 'CANCELLED' && cancel.json.run?.cancel_requested === true, `cancelled run: ${JSON.stringify(cancel.json.run)}`)
    const events = await stream.read()
    const types = events.map((item) => item.event)
    assert(types.includes('run.cancelled'), `stream missing run.cancelled: ${JSON.stringify(types)}`)
    state.cancelRunId = stream.runId

    const after = await httpJson('POST', `/v1/sessions/${state.session1.session_id}/messages`, {
      body: { input: 'after cancel', stream: false },
    })
    assert(after.status === 200 && after.json.status === 'COMPLETED', `post-cancel run -> ${after.status} ${JSON.stringify(after.json?.error ?? after.json)}`)
    assert(after.json.output === 'REAL-OK model=platform-a1', `post-cancel output: ${after.json.output}`)
    return `busy=409, cancel completed, resumed turn ok`
  })

  await test('session cancel endpoint cancels active run and close/resume work', async () => {
    const session2 = await httpJson('POST', '/v1/sessions', { body: { agent_id: state.agent1.id, title: 'second' } })
    assert(session2.status === 201, `create session2 -> ${session2.status}`)
    assert(session2.json.worker_id === state.session1.worker_id, `worker reuse failed: ${session2.json.worker_id} vs ${state.session1.worker_id}`)
    state.session2 = session2.json

    const quick = await httpJson('POST', `/v1/sessions/${state.session2.session_id}/messages`, {
      body: { input: 'second session', stream: false },
    })
    assert(quick.status === 200 && quick.json.status === 'COMPLETED', `session2 turn -> ${quick.status} ${JSON.stringify(quick.json?.error)}`)

    const closed = await httpJson('POST', `/v1/sessions/${state.session2.session_id}/close`)
    assert(closed.status === 200 && closed.json.status === 'closed', `close -> ${closed.status} ${JSON.stringify(closed.json)}`)
    const rejected = await httpJson('POST', `/v1/sessions/${state.session2.session_id}/messages`, {
      body: { input: 'closed turn', stream: false },
    })
    assert(rejected.status === 409 && rejected.json?.error?.code === 'SESSION_CLOSED', `closed message -> ${rejected.status} ${JSON.stringify(rejected.json)}`)

    const resumed = await httpJson('POST', `/v1/sessions/${state.session2.session_id}/resume`, { body: {} })
    assert(resumed.status === 200 && resumed.json.status === 'active', `resume -> ${resumed.status} ${JSON.stringify(resumed.json)}`)
    const after = await httpJson('POST', `/v1/sessions/${state.session2.session_id}/messages`, {
      body: { input: 'after resume', stream: false },
    })
    assert(after.status === 200 && after.json.status === 'COMPLETED', `resumed turn -> ${after.status} ${JSON.stringify(after.json?.error)}`)

    const del = await httpJson('DELETE', `/v1/sessions/${state.session2.session_id}`)
    assert(del.status === 200 && del.json.deleted === true, `delete session2 -> ${del.status}`)
    const gone = await httpJson('GET', `/v1/sessions/${state.session2.session_id}`)
    assert(gone.status === 404, `deleted session -> ${gone.status}`)
    return 'worker shared; close -> 409 -> resume ok; delete -> 404'
  })

  await test('tenant and principal isolation enforced from auth context', async () => {
    const foreignAgent = await httpJson('GET', `/v1/agents/${state.agent1.id}`, { ctx: TENANT_B })
    assert(foreignAgent.status === 404, `cross-tenant agent -> ${foreignAgent.status}`)
    const foreignSession = await httpJson('GET', `/v1/sessions/${state.session1.session_id}`, { ctx: TENANT_B })
    assert(foreignSession.status === 404, `cross-tenant session -> ${foreignSession.status}`)
    const foreignRun = await httpJson('GET', `/v1/runs/${state.firstRunId}`, { ctx: TENANT_B })
    assert(foreignRun.status === 404, `cross-tenant run -> ${foreignRun.status}`)
    const foreignEvents = await httpJson('GET', `/v1/runs/${state.firstRunId}/events`, { ctx: TENANT_B })
    assert(foreignEvents.status === 404, `cross-tenant events -> ${foreignEvents.status}`)
    const foreignModel = await httpJson('GET', `/v1/models/${state.modelId}`, { ctx: TENANT_B })
    assert(foreignModel.status === 404, `cross-tenant model -> ${foreignModel.status}`)
    const foreignCred = await httpJson('GET', `/v1/credentials/${state.credentialId}`, { ctx: TENANT_B })
    assert(foreignCred.status === 404, `cross-tenant credential -> ${foreignCred.status}`)

    const crossRef = await httpJson('POST', '/v1/agent-profiles', {
      ctx: TENANT_B,
      body: { name: 'bad-ref', config: { model_ref: state.modelId } },
    })
    assert(crossRef.status === 400, `tenant B referencing tenant A model -> ${crossRef.status}`)
    const emptyModels = await httpJson('GET', '/v1/models', { ctx: TENANT_B })
    assert(emptyModels.status === 200 && emptyModels.json.items.length === 0, `tenant B sees tenant A models: ${JSON.stringify(emptyModels.json)}`)

    const bobPeek = await httpJson('GET', `/v1/sessions/${state.session1.session_id}`, { ctx: BOB })
    assert(bobPeek.status === 404, `cross-principal session -> ${bobPeek.status}`)
    const bobWrite = await httpJson('POST', `/v1/sessions/${state.session1.session_id}/messages`, {
      ctx: BOB,
      body: { input: 'hijack', stream: false },
    })
    assert(bobWrite.status === 404, `cross-principal message -> ${bobWrite.status}`)
    const bobAgents = await httpJson('GET', '/v1/agents', { ctx: BOB })
    assert(bobAgents.status === 200 && bobAgents.json.items.length === 0, `bob sees alice agents: ${JSON.stringify(bobAgents.json)}`)
    const bobList = await httpJson('GET', '/v1/sessions', { ctx: BOB })
    assert(bobList.status === 200 && bobList.json.items.length === 0, `bob sees alice sessions: ${JSON.stringify(bobList.json)}`)

    const spoof = await httpJson('POST', '/v1/sessions', {
      ctx: BOB,
      body: { agent_id: state.agent1.id },
    })
    assert(spoof.status === 404, `body/foreign agent reference -> ${spoof.status}`)
    return 'cross-tenant resources/sessions/runs 404; cross-principal 404'
  })

  await test('profile version isolation holds on a second worker', async () => {
    const session = await httpJson('POST', '/v1/sessions', { body: { agent_id: state.agent2.id, title: 'agent2 session' } })
    assert(session.status === 201, `create agent2 session -> ${session.status} ${JSON.stringify(session.json)}`)
    state.agent2Session = session.json
    assert(session.json.worker_id !== state.session1.worker_id, 'agent2 should get its own worker (different model/prompt/workspace)')
    const res = await httpJson('POST', `/v1/sessions/${session.json.session_id}/messages`, {
      body: { input: 'hello v2', stream: false },
    })
    assert(res.status === 200 && res.json.status === 'COMPLETED', `agent2 turn -> ${res.status} ${JSON.stringify(res.json?.error)}`)
    assert(res.json.output === 'REAL-OK model=platform-a2', `agent2 output: ${res.json.output}`)
    const log = await readMockLog(mockLog)
    const req = log.at(-1)
    assert(req.model === 'platform-a2', `agent2 relay model: ${req.model}`)
    assert(req.system.includes('PLATFORM-V2-PROMPT-BETA'), 'profile v2 prompt not applied')
    assert(!req.system.includes('PLATFORM-V1-PROMPT-ALPHA'), 'v1 prompt leaked into v2 agent')
    const v1Requests = log.filter((item) => item.model === 'platform-a1')
    assert(v1Requests.every((item) => !item.system.includes('PLATFORM-V2-PROMPT-BETA')), 'v2 prompt leaked into old agent requests')
    return 'agent2 uses v2 prompt/model; agent1 requests stay on v1'
  })

  await test('worker pids, patch files and specs contain no plaintext secrets', async () => {
    const workers = await httpJson('GET', '/v1/workers')
    assert(workers.status === 200 && workers.json.items.length >= 2, `workers: ${JSON.stringify(workers.json)}`)
    const active = workers.json.items.filter((item) => item.id === state.session1.worker_id || item.id === state.agent2Session.worker_id)
    assert(active.length === 2, 'expected worker rows for both agents')
    const patchPath = path.join(DATA, 'workers', state.session1.worker_id, 'patch.yml')
    const patch = await readFile(patchPath, 'utf8')
    assert(!patch.includes(SECRET), 'secret leaked into worker patch')
    assert(!patch.includes(state.modelCredential.json.id), 'credential id needlessly in worker patch')
    assert(patch.includes('PLATFORM-V1-PROMPT-ALPHA'), 'worker patch missing system prompt')
    assert(patch.includes('tool-web') && patch.includes('disabled: true'), 'tool denial not written into worker patch')
    assert(patch.includes('includeDefaultRoots: false'), 'skill root isolation not written into worker patch')
    const staged = await access(path.join(DATA, 'workers', state.session1.worker_id, 'skills', 'example-skill', 'SKILL.md'))
      .then(() => true).catch(() => false)
    assert(staged, 'registered skill was not staged into worker skills dir')

    const agentRow = platform.store.getAgentRow('tenant-a', state.agent1.id)
    assert(!agentRow.spec_json.includes(SECRET), 'secret leaked into agent spec snapshot')
    const dbFile = await readFile(config.dbFile)
    assert(!dbFile.includes(Buffer.from(SECRET)), 'secret leaked into runtime.db')

    const sandboxes = await httpJson('GET', '/v1/sandboxes')
    assert(sandboxes.status === 200 && sandboxes.json.items.length >= 2, 'sandbox rows missing')
    const workspaces = await httpJson('GET', '/v1/workspaces')
    assert(workspaces.status === 200 && workspaces.json.items.some((item) => item.id === state.agent1.workspace_id), 'workspace row missing')
    return `${active.length} workers; patch/staging/sandbox records verified`
  })

  await test('agent delete closes sessions and removes agent', async () => {
    const del = await httpJson('DELETE', `/v1/agents/${state.agent2.id}`)
    assert(del.status === 200 && del.json.deleted === true, `delete agent2 -> ${del.status} ${JSON.stringify(del.json)}`)
    const gone = await httpJson('GET', `/v1/agents/${state.agent2.id}`)
    assert(gone.status === 404, `deleted agent -> ${gone.status}`)
    const closed = await httpJson('GET', `/v1/sessions/${state.agent2Session.session_id}`)
    assert(closed.status === 200 && closed.json.status === 'closed', `agent session after delete -> ${JSON.stringify(closed.json)}`)
    const send = await httpJson('POST', `/v1/sessions/${state.agent2Session.session_id}/messages`, {
      body: { input: 'should fail', stream: false },
    })
    assert(send.status === 409 && send.json?.error?.code === 'AGENT_NOT_FOUND', `message after agent delete -> ${send.status} ${JSON.stringify(send.json)}`)
    const profileDelete = await httpJson('DELETE', `/v1/agent-profiles/${state.profileId}`)
    assert(profileDelete.status === 200 && profileDelete.json.deleted === true, `delete profile -> ${profileDelete.status}`)
    const profileGone = await httpJson('GET', `/v1/agent-profiles/${state.profileId}`)
    assert(profileGone.status === 404, `deleted profile -> ${profileGone.status}`)
    const agentStill = await httpJson('GET', `/v1/agents/${state.agent1.id}`)
    assert(agentStill.status === 200, 'deleting profile affected existing agent record')
    return 'agent2 deleted; sessions closed; profile soft-deleted without mutating agent1'
  })

  await test('usage records aggregate token usage per run', async () => {
    const usage = await httpJson('GET', '/v1/usage')
    assert(usage.status === 200 && usage.json.items.length >= 1, `usage -> ${JSON.stringify(usage.json)}`)
    const total = usage.json.items.reduce((sum, item) => sum + Number(item.total_tokens || 0), 0)
    assert(total > 0, `usage total_tokens zero: ${JSON.stringify(usage.json.items)}`)
    assert(usage.json.items.every((item) => item.tenant_id === 'tenant-a'), 'usage leaked across tenants')
    const foreign = await httpJson('GET', '/v1/usage', { ctx: TENANT_B })
    assert(foreign.status === 200 && foreign.json.items.length === 0, 'tenant B sees tenant A usage')
    return `${usage.json.items.length} usage rows, total_tokens=${total}`
  })

  await test('model provider probe performs a real completion and reports failures', async () => {
    const probe = await httpJson('POST', `/v1/models/${state.model2.json.id}/test`, { body: {} })
    assert(probe.status === 200, `probe -> ${probe.status} ${JSON.stringify(probe.json)}`)
    assert(probe.json.ok === true, `probe failed: ${JSON.stringify(probe.json)}`)
    assert(String(probe.json.reply).includes('REAL-OK'), `probe reply: ${JSON.stringify(probe.json)}`)
    assert(probe.json.latency_ms >= 0 && probe.json.api === 'openai-completions', `probe meta: ${JSON.stringify(probe.json)}`)
    assert(!JSON.stringify(probe.json).includes(SECRET), 'secret leaked in probe response')

    const unreachable = await httpJson('POST', '/v1/models', {
      body: {
        name: 'unreachable',
        model: 'x',
        base_url: 'http://127.0.0.1:9/v1',
        credential_id: state.modelCredential.json.id,
      },
    })
    assert(unreachable.status === 201, `create unreachable model -> ${unreachable.status}`)
    const failed = await httpJson('POST', `/v1/models/${unreachable.json.id}/test`, { body: {} })
    assert(failed.status === 200 && failed.json.ok === false, `unreachable probe: ${JSON.stringify(failed.json)}`)
    assert(failed.json.error?.code, `probe error code missing: ${JSON.stringify(failed.json)}`)
    assert(!JSON.stringify(failed.json).includes(SECRET), 'secret leaked in failed probe')
    const badApi = await httpJson('POST', '/v1/models', {
      body: { name: 'bad-api', model: 'x', base_url: 'http://127.0.0.1:9/v1', api: 'carrier-pigeon' },
    })
    assert(badApi.status === 400, `unsupported api -> ${badApi.status}`)
    return `ok probe ${probe.json.latency_ms}ms; network failure surfaced as ${failed.json.error.code}`
  })

  await test('skill upload stores files per tenant and enforces versioning', async () => {
    const files = [
      { path: 'SKILL.md', content: '---\nname: upload-demo\ndescription: uploaded demo skill\n---\n\n# Upload Demo\n\nUse it.\n' },
      { path: 'scripts/run.sh', content: 'echo hi\n' },
    ]
    const created = await httpJson('POST', '/v1/skills', { body: { files } })
    assert(created.status === 201, `upload skill -> ${created.status} ${JSON.stringify(created.json)}`)
    assert(created.json.name === 'upload-demo' && created.json.version === '1.0.0', `skill meta: ${JSON.stringify(created.json)}`)
    assert(created.json.metadata?.files === 2, `skill file count: ${JSON.stringify(created.json.metadata)}`)
    const script = await readFile(path.join(created.json.path, 'scripts', 'run.sh'), 'utf8')
    assert(script.includes('echo hi'), 'uploaded file content missing')

    const duplicate = await httpJson('POST', '/v1/skills', { body: { files } })
    assert(duplicate.status === 409 && duplicate.json?.error?.code === 'SKILL_VERSION_EXISTS',
      `duplicate version -> ${duplicate.status} ${JSON.stringify(duplicate.json)}`)
    const next = await httpJson('POST', '/v1/skills', { body: { files, version: '1.1.0' } })
    assert(next.status === 201 && next.json.version === '1.1.0', `second version -> ${next.status}`)

    const archive = buildZip([
      { path: 'zip-skill/SKILL.md', content: '---\nname: zip-skill\ndescription: zipped skill\n---\n' },
      { path: 'zip-skill/notes.txt', content: 'zip note' },
    ])
    const res = await fetch(`${BASE}/v1/skills/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip', authorization: `Bearer ${TOKEN}`, ...ALICE },
      body: archive,
    })
    const zipSkill = await res.json()
    assert(res.status === 201, `zip upload -> ${res.status} ${JSON.stringify(zipSkill)}`)
    assert(zipSkill.name === 'zip-skill', `zip skill unwrapped name: ${zipSkill.name}`)
    const note = await readFile(path.join(zipSkill.path, 'notes.txt'), 'utf8')
    assert(note === 'zip note', 'zip entry missing on disk')

    const foreign = await httpJson('GET', `/v1/skills/${zipSkill.id}`, { ctx: TENANT_B })
    assert(foreign.status === 404, `cross-tenant skill -> ${foreign.status}`)
    state.uploadedSkillId = zipSkill.id
    return `files + zip uploads; duplicate 409; tenant isolation 404`
  })

  await test('real stdio MCP: credential injection, tool discovery and authorization', async () => {
    const keyCredential = await httpJson('POST', '/v1/credentials', {
      body: { name: 'fixture-mcp-key', value: 'fixture-secret-key' },
    })
    assert(keyCredential.status === 201, `create mcp credential -> ${keyCredential.status}`)
    state.mcpKeyCredential = keyCredential.json.id

    const created = await httpJson('POST', '/v1/mcp-servers', {
      body: {
        name: 'fixture-echo',
        transport: 'stdio',
        command: process.execPath,
        args: [path.join(HERE, 'fixtures', 'mcp', 'echo-server.mjs')],
        config: { env: { FIXTURE_STRICT: '1' } },
        auth: { type: 'api_key', credential_id: keyCredential.json.id, env_var: 'FIXTURE_KEY' },
      },
    })
    assert(created.status === 201, `create stdio mcp -> ${created.status} ${JSON.stringify(created.json)}`)
    assert(!JSON.stringify(created.json).includes('fixture-secret-key'), 'mcp credential leaked in response')

    const discovered = await httpJson('POST', `/v1/mcp-servers/${created.json.id}/discover`)
    assert(discovered.status === 200, `discover -> ${discovered.status} ${JSON.stringify(discovered.json)}`)
    assert(discovered.json.server?.name === 'fixture-echo', `server info: ${JSON.stringify(discovered.json.server)}`)
    const names = discovered.json.tools.map((tool) => tool.name).sort()
    assert(names.join(',') === 'echo,secret', `discovered tools: ${names.join(',')}`)
    assert(discovered.json.tools.every((tool) => tool.enabled === true), 'new tools should be authorized by default')

    const authorized = await httpJson('PATCH', `/v1/mcp-servers/${created.json.id}/tools`, {
      body: { tools: [{ name: 'secret', enabled: false }] },
    })
    assert(authorized.status === 200, `authorize -> ${authorized.status} ${JSON.stringify(authorized.json)}`)
    assert(authorized.json.tools.find((tool) => tool.name === 'secret')?.enabled === false, 'tool flag not stored')
    state.mcpEchoId = created.json.id

    const noAuth = await httpJson('PATCH', `/v1/mcp-servers/${created.json.id}/tools`, {
      body: { tools: [{ name: 'echo', enabled: false }] },
    })
    assert(noAuth.status === 200, `revoke echo -> ${noAuth.status}`)
    const blocked = await httpJson('POST', '/v1/agent-profiles', {
      body: { name: 'mcp-blocked', config: { model_ref: state.model2.json.id, mcp_refs: [created.json.id] } },
    })
    assert(blocked.status === 201, `profile with no authorized tools -> ${blocked.status}`)
    const blockedAgent = await httpJson('POST', '/v1/agents', { body: { profile_id: blocked.json.id } })
    const blockedSession = await httpJson('POST', '/v1/sessions', { body: { agent_id: blockedAgent.json.id } })
    assert(blockedSession.status === 409 && blockedSession.json?.error?.code === 'MCP_TOOLS_UNAUTHORIZED',
      `unauthorized server not rejected: ${blockedSession.status} ${JSON.stringify(blockedSession.json)}`)

    const restored = await httpJson('PATCH', `/v1/mcp-servers/${created.json.id}/tools`, {
      body: { tools: [{ name: 'echo', enabled: true }] },
    })
    assert(restored.status === 200, `restore echo -> ${restored.status}`)
    return `discovered echo,secret via real stdio process; authorization + rejection enforced`
  })

  await test('authorized MCP tools reach the model while unauthorized ones stay hidden', async () => {
    const profile = await httpJson('POST', '/v1/agent-profiles', {
      body: {
        name: 'mcp-profile',
        config: { model_ref: state.model2.json.id, mcp_refs: [state.mcpEchoId], system_prompt: 'MCP-PROFILE' },
      },
    })
    assert(profile.status === 201, `mcp profile -> ${profile.status} ${JSON.stringify(profile.json)}`)
    const agent = await httpJson('POST', '/v1/agents', { body: { profile_id: profile.json.id, name: 'mcp-agent' } })
    assert(agent.status === 201, `mcp agent -> ${agent.status}`)
    const session = await httpJson('POST', '/v1/sessions', { body: { agent_id: agent.json.id } })
    assert(session.status === 201, `mcp session -> ${session.status} ${JSON.stringify(session.json)}`)
    const run = await httpJson('POST', `/v1/sessions/${session.json.session_id}/messages`, {
      body: { input: 'hello mcp tools', stream: false },
    })
    assert(run.status === 200 && run.json.status === 'COMPLETED', `mcp run -> ${JSON.stringify(run.json?.error)}`)
    const log = await readMockLog(mockLog)
    const request = log.at(-1)
    assert(request.tools.includes('mcp__fixture-echo__echo'), `authorized tool not injected: ${request.tools.join(',')}`)
    assert(!request.tools.includes('mcp__fixture-echo__secret'), `unauthorized tool exposed: ${request.tools.join(',')}`)
    return `model sees ${request.tools.filter((name) => name.startsWith('mcp__')).join(',')}`
  })

  await test('real HTTP MCP discovery over streamable HTTP', async () => {
    const port = await freePort()
    const proc = spawn(NODE, [path.join(HERE, 'fixtures', 'mcp', 'echo-server.mjs'), '--http', '--port', String(port)], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    try {
      await waitPort(port)
      const created = await httpJson('POST', '/v1/mcp-servers', {
        body: {
          name: 'fixture-http',
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          auth: { type: 'bearer', credential_id: state.mcpKeyCredential },
        },
      })
      assert(created.status === 201, `create http mcp -> ${created.status} ${JSON.stringify(created.json)}`)
      const discovered = await httpJson('POST', `/v1/mcp-servers/${created.json.id}/discover`)
      assert(discovered.status === 200, `http discover -> ${discovered.status} ${JSON.stringify(discovered.json).slice(0, 300)}`)
      assert(discovered.json.tools.length === 2, `http tools: ${JSON.stringify(discovered.json.tools)}`)
      return `streamable-http discovery returned ${discovered.json.tools.map((tool) => tool.name).join(',')}`
    } finally {
      proc.kill()
    }
  })

  await test('probe never fakes success: auth, model and network failures are reported verbatim', async () => {
    const port = await freePort()
    const proc = spawn(NODE, [path.join(HERE, 'fixtures', 'llm', 'stub-provider.mjs'), '--port', String(port)], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    try {
      await waitPort(port)
      const base = `http://127.0.0.1:${port}/v1`
      const ok = await httpJson('POST', '/v1/models/test', {
        body: { base_url: base, api: 'openai-completions', model: 'good-model', api_key: 'good-key' },
      })
      assert(ok.status === 200 && ok.json.ok === true, `stub success -> ${JSON.stringify(ok.json).slice(0, 300)}`)
      assert(/STUB-OK/.test(ok.json.reply), `stub reply: ${JSON.stringify(ok.json.reply)}`)
      assert(ok.json.target.model === 'good-model' && ok.json.target.endpoint.endsWith('/chat/completions'), `target: ${JSON.stringify(ok.json.target)}`)
      assert(ok.json.upstream.model === 'good-model', 'provider echoed model missing')

      const badKey = await httpJson('POST', '/v1/models/test', {
        body: { base_url: base, api: 'openai-completions', model: 'good-model', api_key: 'bad-key-9999' },
      })
      assert(badKey.status === 200 && badKey.json.ok === false, `bad key must fail: ${JSON.stringify(badKey.json).slice(0, 300)}`)
      assert(badKey.json.error.code === 'PROBE_AUTH_FAILED', `bad key code: ${badKey.json.error.code}`)
      assert(badKey.json.upstream.status === 401 && /Incorrect API key/.test(badKey.json.upstream.message), `upstream: ${JSON.stringify(badKey.json.upstream)}`)
      assert(!JSON.stringify(badKey.json).includes('bad-key-9999'), 'probe leaked the api key')

      const missing = await httpJson('POST', '/v1/models/test', {
        body: { base_url: base, model: 'nope', api_key: 'good-key' },
      })
      assert(missing.json.ok === false && missing.json.error.code === 'PROBE_ENDPOINT_OR_MODEL_NOT_FOUND', `missing model: ${JSON.stringify(missing.json.error)}`)
      assert(/does not exist/.test(missing.json.error.message), 'upstream message not surfaced')

      const dead = await httpJson('POST', '/v1/models/test', {
        body: { base_url: 'http://127.0.0.1:9/v1', model: 'x', api_key: 'good-key' },
      })
      assert(dead.json.ok === false && dead.json.error.code === 'PROBE_NETWORK_ERROR', `dead endpoint: ${JSON.stringify(dead.json.error)}`)
      return 'stub 200 / 401 / 404 / refused each reported honestly'
    } finally {
      proc.kill()
    }
  })

  await test('model edits are live and deleting a referenced model force-repairs profiles', async () => {
    const model = await httpJson('POST', '/v1/models', {
      body: {
        name: 'ref-model', model: 'mock-relay-model',
        base_url: `http://127.0.0.1:${mockPort}/v1`, credential_id: state.modelCredential.json.id,
      },
    })
    assert(model.status === 201, `create ref model -> ${model.status}`)
    const profile = await httpJson('POST', '/v1/agent-profiles', {
      body: { name: 'ref-profile', config: { model_ref: model.json.id, system_prompt: 'x' } },
    })
    assert(profile.status === 201, `create ref profile -> ${profile.status}`)

    const patched = await httpJson('PATCH', `/v1/models/${model.json.id}`, { body: { model: 'mock-relay-model-v2', max_output: 2048 } })
    assert(patched.status === 200 && patched.json.model === 'mock-relay-model-v2', `patch model -> ${patched.status} ${JSON.stringify(patched.json).slice(0, 200)}`)
    assert(patched.json.affected_profiles.length === 1 && patched.json.affected_profiles[0].name === 'ref-profile', `affected: ${JSON.stringify(patched.json.affected_profiles)}`)

    const blocked = await httpJson('DELETE', `/v1/models/${model.json.id}`)
    assert(blocked.status === 409 && blocked.json.error.code === 'RESOURCE_IN_USE', `delete -> ${blocked.status} ${JSON.stringify(blocked.json)}`)
    assert(/正被/.test(blocked.json.error.message), `message not human readable: ${blocked.json.error.message}`)
    assert(blocked.json.error.details.references[0].name === 'ref-profile', `references: ${JSON.stringify(blocked.json.error.details)}`)
    assert(blocked.json.error.details.hint.includes('force'), 'hint missing')

    const forced = await httpJson('DELETE', `/v1/models/${model.json.id}?force=1`)
    assert(forced.status === 200 && forced.json.affected_profiles.length === 1, `force delete -> ${forced.status}`)
    const after = await httpJson('GET', `/v1/agent-profiles/${profile.json.id}`)
    assert(after.json.state === 'needs_repair' && after.json.issues.length >= 1, `profile state: ${JSON.stringify(after.json).slice(0, 300)}`)
    const session = await httpJson('POST', '/v1/sessions', { body: { profile_id: profile.json.id } })
    assert(session.status === 409 && session.json.error.code === 'PROFILE_NEEDS_REPAIR', `repair error: ${session.status} ${JSON.stringify(session.json)}`)
    assert(/重新绑定/.test(session.json.error.message), `repair message: ${session.json.error.message}`)
    return 'edit -> live; delete -> readable 409 + force -> needs_repair + clear session error'
  })

  await test('credential deletion is impact-aware and later use fails clearly', async () => {
    const credential = await httpJson('POST', '/v1/credentials', { body: { name: 'ref-key', value: 'sk-ref-1234' } })
    assert(credential.status === 201, `create credential -> ${credential.status}`)
    const model = await httpJson('POST', '/v1/models', {
      body: { name: 'ref-key-model', model: 'mock-relay-model', base_url: `http://127.0.0.1:${mockPort}/v1`, credential_id: credential.json.id },
    })
    assert(model.status === 201, `create model -> ${model.status}`)

    const blocked = await httpJson('DELETE', `/v1/credentials/${credential.json.id}`)
    assert(blocked.status === 409 && blocked.json.error.code === 'RESOURCE_IN_USE', `credential delete -> ${blocked.status}`)
    assert(blocked.json.error.details.references.some((item) => item.name === 'ref-key-model'), `references: ${JSON.stringify(blocked.json.error.details)}`)
    const forced = await httpJson('DELETE', `/v1/credentials/${credential.json.id}?force=1`)
    assert(forced.status === 200, `force credential delete -> ${forced.status}`)

    const probe = await httpJson('POST', `/v1/models/${model.json.id}/test`)
    assert(probe.status === 409 && probe.json.error.code === 'MODEL_CREDENTIAL_MISSING', `probe -> ${probe.status} ${JSON.stringify(probe.json)}`)
    assert(/重新绑定/.test(probe.json.error.message), `probe message: ${probe.json.error.message}`)
    const session = await httpJson('POST', '/v1/sessions', { body: { model_ref: model.json.id } })
    assert(session.status === 409 && session.json.error.code === 'MODEL_CREDENTIAL_MISSING', `session -> ${session.status} ${JSON.stringify(session.json)}`)
    return 'credential impact listed; forced delete surfaces MODEL_CREDENTIAL_MISSING with a repair hint'
  })

  await test('console model form: inline key persists, no-auth endpoints run, bad URLs are rejected', async () => {
    const port = await freePort()
    const proc = spawn(NODE, [path.join(HERE, 'fixtures', 'llm', 'stub-provider.mjs'), '--port', String(port)], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    try {
      await waitPort(port)
      const stubBase = `http://127.0.0.1:${port}/v1`

      // 1. A key typed into the form is encrypted, bound and usable afterwards.
      const created = await httpJson('POST', '/v1/models', {
        body: { name: 'inline-key-model', model: 'good-model', base_url: stubBase, api_key: 'good-key' },
      })
      assert(created.status === 201, `create inline -> ${created.status} ${JSON.stringify(created.json).slice(0, 300)}`)
      assert(Boolean(created.json.credential_id), `inline key not bound: ${JSON.stringify(created.json).slice(0, 300)}`)
      assert(created.json.saved_credential?.created === true, `saved_credential: ${JSON.stringify(created.json.saved_credential)}`)
      assert(!JSON.stringify(created.json).includes('good-key'), 'inline key echoed back')

      const savedProbe = await httpJson('POST', `/v1/models/${created.json.id}/test`)
      assert(savedProbe.json.ok === true, `saved model probe -> ${JSON.stringify(savedProbe.json).slice(0, 300)}`)
      assert(savedProbe.json.target.has_key === true && Boolean(savedProbe.json.target.credential?.name), `probe target: ${JSON.stringify(savedProbe.json.target)}`)

      // 2. The draft probe saves the very key it verified.
      const draftProbe = await httpJson('POST', '/v1/models/test', {
        body: { name: 'draft-model', base_url: stubBase, model: 'good-model', api_key: 'good-key' },
      })
      assert(draftProbe.json.ok === true && Boolean(draftProbe.json.saved_credential?.id), `draft probe: ${JSON.stringify(draftProbe.json).slice(0, 300)}`)
      assert(draftProbe.json.steps.some((step) => step.id === 'persist'), 'persist step missing')

      // 3. auth_mode none: no key required, nothing sent in Authorization.
      const noAuth = await httpJson('POST', '/v1/models', {
        body: { name: 'local-no-auth', model: 'mock-relay-model', base_url: `http://127.0.0.1:${mockPort}/v1`, auth_mode: 'none' },
      })
      assert(noAuth.status === 201 && noAuth.json.auth_mode === 'none', `no-auth model -> ${noAuth.status} ${JSON.stringify(noAuth.json).slice(0, 200)}`)
      assert(!noAuth.json.credential_id, 'no-auth model should not bind a credential')
      const noAuthProbe = await httpJson('POST', `/v1/models/${noAuth.json.id}/test`)
      assert(noAuthProbe.json.ok === true && noAuthProbe.json.target.auth_mode === 'none', `no-auth probe -> ${JSON.stringify(noAuthProbe.json).slice(0, 300)}`)

      // 4. A browser-autofilled account name in Base URL never reaches the store.
      const bad = await httpJson('POST', '/v1/models', { body: { name: 'x', model: 'y', base_url: 'admin' } })
      assert(bad.status === 400 && bad.json.error.details.field === 'base_url', `bad url -> ${bad.status} ${JSON.stringify(bad.json)}`)
      assert(/Base URL/.test(bad.json.error.message), `bad url message: ${bad.json.error.message}`)
      const badDraft = await httpJson('POST', '/v1/models/test', { body: { name: 'x', model: 'y', base_url: 'admin' } })
      assert(badDraft.status === 400 && badDraft.json.error.details.field === 'base_url', `bad draft url -> ${badDraft.status} ${JSON.stringify(badDraft.json)}`)
      const badHost = await httpJson('POST', '/v1/models', { body: { name: 'x', model: 'y', base_url: 'http://admin/v1' } })
      assert(badHost.status === 400 && badHost.json.error.details.field === 'base_url', `bad host -> ${badHost.status} ${JSON.stringify(badHost.json)}`)

      // 5. A no-auth model also runs a real turn end to end.
      const session = await httpJson('POST', '/v1/sessions', { body: { model_ref: noAuth.json.id, model_name: 'local-no-auth' } })
      assert(session.status === 201, `no-auth session -> ${session.status} ${JSON.stringify(session.json)}`)
      const run = await httpJson('POST', `/v1/sessions/${session.json.session_id}/messages`, {
        body: { input: 'no-auth turn', stream: false },
      })
      assert(run.status === 200 && run.json.status === 'COMPLETED', `no-auth run -> ${JSON.stringify(run.json?.error ?? run.json).slice(0, 300)}`)
      return 'inline key bound + verified, no-auth endpoint probed and ran, autofilled base_url rejected per field'
    } finally {
      proc.kill()
    }
  })

  await test('data lives on disk and the backup export is real', async () => {
    const storage = await httpJson('GET', '/v1/system/storage')
    assert(storage.status === 200, `storage -> ${storage.status} ${JSON.stringify(storage.json)}`)
    assert(storage.json.db_file.endsWith('runtime.db'), `db_file: ${storage.json.db_file}`)
    assert(storage.json.db_bytes > 0, `db_bytes: ${storage.json.db_bytes}`)
    assert(storage.json.counts.models >= 1 && storage.json.counts.sessions >= 1, `counts: ${JSON.stringify(storage.json.counts)}`)
    assert(/SQLite/.test(storage.json.durability), `durability: ${storage.json.durability}`)

    const backup = await httpJson('GET', '/v1/backup/export')
    assert(backup.status === 200 && backup.json.format === 'dsrt-backup', `backup -> ${backup.status}`)
    assert(Array.isArray(backup.json.resources?.models) && backup.json.resources.models.length >= 1, 'models missing from backup')
    assert(Array.isArray(backup.json.sessions) && backup.json.sessions.length >= 1, 'sessions missing from backup')
    assert(Array.isArray(backup.json.runs) && backup.json.runs.length >= 1, 'messages/runs missing from backup')
    assert(!JSON.stringify(backup.json).includes('sk-ref-1234'), 'backup leaked a plaintext key')
    return `storage ${storage.json.db_bytes}B on disk; backup has ${backup.json.resources.models.length} models, ${backup.json.sessions.length} sessions, ${backup.json.runs.length} messages`
  })

  await test('chat runs from model + skills + mcp without a user-visible profile', async () => {
    const session = await httpJson('POST', '/v1/sessions', {
      body: {
        model_ref: state.model2.json.id,
        model_name: '平台模型A',
        skill_refs: [state.skillId],
        mcp_refs: [state.mcpEchoId],
      },
    })
    assert(session.status === 201, `chat-first session -> ${session.status} ${JSON.stringify(session.json)}`)
    assert(session.json.title === '平台模型A', `title: ${session.json.title}`)
    const run = await httpJson('POST', `/v1/sessions/${session.json.session_id}/messages`, {
      body: { input: 'chat-first hello', stream: false },
    })
    assert(run.status === 200 && run.json.status === 'COMPLETED', `chat-first run -> ${JSON.stringify(run.json?.error)}`)
    const log = await readMockLog(mockLog)
    const request = log.at(-1)
    assert(request.tools.includes('mcp__fixture-echo__echo'), `mcp tool missing: ${request.tools.join(',')}`)
    assert(request.allText.includes('example-skill'), 'skill not staged for chat-first run')
    return 'session created straight from model/skill/mcp; tools + skill reached the model'
  })

  await test('user accounts: token login is authoritative and data stays isolated', async () => {
    const suffix = STAMP.slice(-8).replace(/[^a-z0-9]/gi, '').toLowerCase()
    const userA = `ua${suffix}`
    const userB = `ub${suffix}`
    const created = await httpJson('POST', '/v1/users', { body: { username: userA, password: 'secret123', display_name: 'User A' } })
    assert(created.status === 201, `create user -> ${created.status} ${JSON.stringify(created.json)}`)
    assert(!JSON.stringify(created.json).includes('secret123'), 'password echoed back')
    const duplicate = await httpJson('POST', '/v1/users', { body: { username: userA, password: 'secret123' } })
    assert(duplicate.status === 409 && duplicate.json.error.code === 'USERNAME_TAKEN', `duplicate -> ${duplicate.status}`)

    const login = await httpJson('POST', '/v1/auth/login', { body: { username: userA, password: 'secret123' }, token: null, ctx: {} })
    assert(login.status === 200 && login.json.token, `login -> ${login.status} ${JSON.stringify(login.json)}`)
    const badLogin = await httpJson('POST', '/v1/auth/login', { body: { username: userA, password: 'nope' }, token: null, ctx: {} })
    assert(badLogin.status === 401 && badLogin.json.error.code === 'INVALID_CREDENTIALS', `bad login -> ${badLogin.status}`)

    const userToken = login.json.token
    const me = await httpJson('GET', '/v1/auth/me', { token: userToken, ctx: {} })
    assert(me.status === 200 && me.json.user.username === userA, `me -> ${JSON.stringify(me.json)}`)
    assert(me.json.context.tenant_id !== 'tenant-a', `user tenant should be private: ${me.json.context.tenant_id}`)

    // A spoofed tenant header must not move the request into tenant-a.
    const spoofed = await httpJson('GET', '/v1/models', { token: userToken, ctx: { 'x-tenant-id': 'tenant-a' } })
    assert(spoofed.status === 200 && spoofed.json.items.length === 0, `spoofed tenant saw ${spoofed.json.items.length} models`)

    const credential = await httpJson('POST', '/v1/credentials', {
      token: userToken, ctx: {}, body: { name: `ua-cred-${suffix}`, value: 'sk-user-a' },
    })
    assert(credential.status === 201, `user credential -> ${credential.status}`)

    const createdB = await httpJson('POST', '/v1/users', { body: { username: userB, password: 'secret123' } })
    assert(createdB.status === 201, `create user B -> ${createdB.status}`)
    const loginB = await httpJson('POST', '/v1/auth/login', { body: { username: userB, password: 'secret123' }, token: null, ctx: {} })
    const listB = await httpJson('GET', '/v1/credentials', { token: loginB.json.token, ctx: {} })
    assert(listB.status === 200 && listB.json.items.length === 0, `user B sees ${listB.json.items.length} credentials of A`)

    const adminView = await httpJson('GET', '/v1/credentials')
    assert(!adminView.json.items.some((item) => item.name === `ua-cred-${suffix}`), 'user resource leaked into tenant-a')

    const loggedOut = await httpJson('POST', '/v1/auth/logout', { token: userToken, ctx: {} })
    assert(loggedOut.status === 200, `logout -> ${loggedOut.status}`)
    const afterLogout = await httpJson('GET', '/v1/models', { token: userToken, ctx: {} })
    assert(afterLogout.status === 401, `revoked token -> ${afterLogout.status}`)
    return 'login/me/logout work; token wins over spoofed headers; users cannot see each other'
  })

  await test('API keys authenticate OpenAI-compatible chat completions', async () => {
    // A dedicated model so this test does not depend on models other tests edit.
    const credential = await httpJson('POST', '/v1/credentials', {
      body: { name: 'compat-cred', value: SECRET },
    })
    assert(credential.status === 201, `compat credential -> ${credential.status}`)
    const model = await httpJson('POST', '/v1/models', {
      body: {
        name: 'compat-model',
        model: 'compat-model',
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        credential_id: credential.json.id,
      },
    })
    assert(model.status === 201, `compat model -> ${model.status} ${JSON.stringify(model.json)}`)

    const spec = await fetch(`${BASE}/v1/openapi.json`)
    const specJson = await spec.json()
    assert(spec.status === 200 && specJson.paths?.['/v1/chat/completions'], `openapi -> ${spec.status}`)

    const created = await httpJson('POST', '/v1/api-keys', { body: { name: 'e2e-key' } })
    assert(created.status === 201 && created.json.key?.startsWith('rtk_'), `create key -> ${created.status} ${JSON.stringify(created.json)}`)
    assert(created.json.key_prefix && !created.json.key_prefix.includes(created.json.key.slice(4)), 'key prefix leaks the full key')
    const key = created.json.key
    state.apiKeyId = created.json.id

    const listed = await httpJson('GET', '/v1/api-keys')
    assert(listed.status === 200 && listed.json.items.some((item) => item.id === created.json.id), 'created key missing from list')
    assert(!JSON.stringify(listed.json).includes(key), 'plaintext key echoed in list')
    const otherTenant = await httpJson('GET', '/v1/api-keys', { ctx: TENANT_B })
    assert(otherTenant.json.items.length === 0, 'api keys leaked across tenants')

    const badModel = await httpJson('POST', '/v1/chat/completions', {
      token: key,
      ctx: {},
      body: { model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert(badModel.status === 404 && badModel.json.error.code === 'MODEL_NOT_FOUND', `unknown model -> ${badModel.status} ${JSON.stringify(badModel.json)}`)

    const first = await httpJson('POST', '/v1/chat/completions', {
      token: key,
      ctx: {},
      body: { model: model.json.id, messages: [{ role: 'user', content: 'compat hello' }] },
    })
    assert(first.status === 200, `compat call -> ${first.status} ${JSON.stringify(first.json)}`)
    assert(first.json.object === 'chat.completion' && first.json.id?.startsWith('chatcmpl-'), `completion shape: ${JSON.stringify(first.json).slice(0, 300)}`)
    assert(first.json.choices?.[0]?.message?.content === 'REAL-OK model=compat-model', `content: ${JSON.stringify(first.json.choices)}`)
    assert(first.json.usage?.total_tokens > 0, `usage: ${JSON.stringify(first.json.usage)}`)
    assert(first.headers.get('x-request-id'), 'x-request-id header missing')

    // Same conversation continues on the reused session: only the new turn is
    // sent, the engine already holds the earlier one.
    const second = await httpJson('POST', '/v1/chat/completions', {
      token: key,
      ctx: {},
      body: {
        model: 'compat-model',
        messages: [
          { role: 'user', content: 'compat hello' },
          { role: 'assistant', content: first.json.choices[0].message.content },
          { role: 'user', content: 'second turn' },
        ],
      },
    })
    assert(second.status === 200 && second.json.choices[0].message.content === 'REAL-OK model=compat-model', `second turn -> ${JSON.stringify(second.json?.error ?? second.status)}`)
    const log = await readMockLog(mockLog)
    const request = log.at(-1)
    assert(request.allText.includes('second turn') && request.allText.includes('compat hello'), 'reused session lost earlier context')
    const sessions = await httpJson('GET', '/v1/sessions')
    assert(sessions.json.items.filter((item) => item.title === 'API · compat-model').length === 1, 'compat conversation should reuse one session')
    return `key=${created.json.key_prefix} model=${model.json.id} warm session reused`
  })

  await test('OpenAI-compatible streaming emits SSE chunks and revoked keys are rejected', async () => {
    const created = await httpJson('POST', '/v1/api-keys', { body: { name: 'e2e-stream-key' } })
    const key = created.json.key
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'compat-model',
        stream: true,
        messages: [{ role: 'user', content: 'stream turn' }],
      }),
      signal: AbortSignal.timeout(180_000),
    })
    assert(res.status === 200, `stream status -> ${res.status}`)
    assert((res.headers.get('content-type') || '').includes('text/event-stream'), `stream content-type: ${res.headers.get('content-type')}`)
    const text = await res.text()
    const payloads = text.split('\n\n')
      .filter((block) => block.startsWith('data: '))
      .map((block) => block.slice(6).trim())
    assert(payloads.at(-1) === '[DONE]', `stream must end with [DONE]: ${payloads.at(-1)}`)
    const chunks = payloads.filter((item) => item !== '[DONE]').map((item) => JSON.parse(item))
    assert(chunks[0]?.choices?.[0]?.delta?.role === 'assistant', `first chunk: ${JSON.stringify(chunks[0])}`)
    const content = chunks.map((chunk) => chunk.choices?.[0]?.delta?.content ?? '').join('')
    assert(content === 'REAL-OK model=compat-model', `streamed content: ${JSON.stringify(content)}`)
    const finish = chunks.at(-1)?.choices?.[0]?.finish_reason
    assert(finish === 'stop', `finish_reason: ${finish}`)

    const revoked = await httpJson('DELETE', `/v1/api-keys/${created.json.id}`)
    assert(revoked.status === 200 && revoked.json.revoked === true, `revoke -> ${revoked.status}`)
    const afterRevoke = await httpJson('POST', '/v1/chat/completions', {
      token: key,
      ctx: {},
      body: { model: 'compat-model', messages: [{ role: 'user', content: 'after revoke' }] },
    })
    assert(afterRevoke.status === 401 && afterRevoke.json.error.code === 'UNAUTHORIZED', `revoked key -> ${afterRevoke.status} ${JSON.stringify(afterRevoke.json)}`)
    return 'streamed chunks match, [DONE] present, revoked key -> 401'
  })
} finally {
  try {
    await platform.close()
  } catch {}
  try {
    platform.server.close()
  } catch {}
  try {
    mockProc.kill()
  } catch {}
  const passed = results.filter((result) => result.ok).length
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
  if (passed !== results.length) process.exitCode = 1
}
