#!/usr/bin/env node
/**
 * docker-bin: stdio bridge that runs one user's Harness engine in its own
 * container.
 *
 * The SDK client launches `node <dshBin> --profile sdk --patch ...` and speaks
 * JSON-RPC over stdio. In docker mode adapter.mjs points dshBin at this file;
 * we keep the same stdio contract and execute inside `docker run -i`:
 *
 *   host runtime (docker.sock)          engine container
 *   node docker-bin.mjs --profile sdk   node /app/repo/apps/cli/lib/bin.js
 *        │  spawn docker run -i               --profile sdk ...
 *        └──────────── stdio passthrough ───────┘
 *
 * Configuration comes from the environment set by adapter.mjs:
 *   DSRT_ENGINE_IMAGE       image holding the built repo (required)
 *   DSRT_INNER_BIN          dsh bin path *inside* the image
 *   DSRT_ENGINE_NAME        container name (dsrt-engine-<userKey>)
 *   DSRT_ENGINE_NETWORK     docker network (e.g. dsrt-sandbox)
 *   DSRT_ENGINE_MEMORY      optional `docker run --memory` value
 *   DSRT_ENGINE_PIDS        pids limit (default 512)
 *   DSRT_PROJECT            project prefix inside the image (default /app)
 *   DSRT_HOST_PROJECT       optional host dir mounted read-only at
 *                           <project>/repo (run against a host checkout
 *                           instead of a baked image)
 *   DSRT_RUNTIME_ROOT       runtime dir inside the image (default
 *                           <project>/runtime)
 *   DSRT_HOST_RUNTIME       optional host dir behind <runtime-root> so patch
 *                           files can be mounted read-only into the engine
 *   DSRT_DATA_ROOT / DSRT_HOST_DATA              container path -> host path
 *   DSRT_DSH_HOME  / DSRT_HOST_DSH_HOME          container path -> host path
 *
 * The daemon sees host paths, so the runtime's own mounts (named volumes,
 * container-local dirs) are not bind-mountable. DSRT_HOST_* names the host
 * directory behind each state root; every per-user mount is translated through
 * them and fails closed when the mapping is missing.
 *
 * Only LLM_* / DSH_* / MCP_* / DEEPSEEK_* environment entries cross into the
 * engine (the relay key lives in its container env only, like any process
 * credential; `docker inspect` on the engine shows it, sessions/logs never do).
 */

import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'

const image = process.env.DSRT_ENGINE_IMAGE
if (!image) {
  console.error('docker-bin: DSRT_ENGINE_IMAGE is not set; cannot start the containerized engine')
  process.exit(78)
}

const innerBin = process.env.DSRT_INNER_BIN || '/app/repo/apps/cli/lib/bin.js'
const project = process.env.DSRT_PROJECT || '/app'
const containerName = process.env.DSRT_ENGINE_NAME || ''
const network = process.env.DSRT_ENGINE_NETWORK || ''
const dataRoot = process.env.DSRT_DATA_ROOT || ''
const hostData = process.env.DSRT_HOST_DATA || ''
const hostProject = process.env.DSRT_HOST_PROJECT || ''
const runtimeRoot = process.env.DSRT_RUNTIME_ROOT || `${project}/runtime`
const hostRuntime = process.env.DSRT_HOST_RUNTIME || ''
const dshHome = process.env.DSRT_DSH_HOME || ''
const hostDshHome = process.env.DSRT_HOST_DSH_HOME || ''

/** docker CLI wants forward slashes even for Windows bind sources. */
const toPosix = (value) => value.replace(/\\/g, '/')

/** Map one container path to the host path the daemon can bind-mount. */
function toHost(logical) {
  const normalized = path.posix.normalize(toPosix(logical))
  const dataPrefix = toPosix(dataRoot)
  const homePrefix = toPosix(dshHome)
  const runtimePrefix = toPosix(runtimeRoot)
  if (dataPrefix && (normalized === dataPrefix || normalized.startsWith(dataPrefix + '/'))) {
    if (!hostData) return null
    return toPosix(hostData) + normalized.slice(dataPrefix.length)
  }
  if (homePrefix && (normalized === homePrefix || normalized.startsWith(homePrefix + '/'))) {
    if (!hostDshHome) return null
    return toPosix(hostDshHome) + normalized.slice(homePrefix.length)
  }
  if (runtimePrefix && (normalized === runtimePrefix || normalized.startsWith(runtimePrefix + '/'))) {
    if (!hostRuntime) return null
    return toPosix(hostRuntime) + normalized.slice(runtimePrefix.length)
  }
  return null
}

/** Fail closed: a state root the daemon cannot see must never become a stray dir. */
function mountFor(logical) {
  const host = toHost(logical)
  if (!host) {
    throw new Error(
      `docker-bin: no host mapping for ${logical}; set RUNTIME_HOST_DATA / RUNTIME_HOST_DSH_HOME to the host directories behind the runtime mounts`,
    )
  }
  return `${host}:${logical}`
}

const mounts = []
const addMount = (value) => {
  if (!mounts.includes(value)) mounts.push(value)
}

for (const key of ['DSH_HOME', 'DSH_CWD', 'DSH_SESSION_ROOT']) {
  const logical = process.env[key]
  if (logical) addMount(mountFor(logical))
}

// Host checkout mode: the built repo is mounted instead of baked into the image.
if (hostProject) addMount(`${hostProject}:${project}/repo:ro`)

// Patch overlays are mounted read-only. A patch inside the image project or
// runtime tree is normally baked in; when its host directory is known we mount
// just that file so a stock image (host checkout mode) works too.
const argv = process.argv.slice(2)
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] !== '--patch') continue
  const patchPath = argv[index + 1]
  if (!patchPath || !path.posix.isAbsolute(toPosix(patchPath))) continue
  const target = path.posix.normalize(toPosix(patchPath))
  const host = toHost(target)
  if (host) addMount(`${host}:${target}:ro`)
  else if (target === project || target.startsWith(project + '/')) continue
  else addMount(`${target}:${target}:ro`)
}

const forward = /^(LLM_|DSH_|MCP_|DEEPSEEK_)/
const envArgs = []
for (const [key, value] of Object.entries(process.env)) {
  if (value === undefined || !forward.test(key)) continue
  envArgs.push('-e', `${key}=${value}`)
}
// The root filesystem is read-only; scratch space lives on the tmpfs.
envArgs.push('-e', 'HOME=/tmp', '-e', 'TMPDIR=/tmp')

const args = ['run', '-i', '--rm']
if (containerName) args.push('--name', containerName, '--label', `dsrt.engine=${containerName}`)
if (network) args.push('--network', network)
args.push(
  '--init',
  '--read-only',
  // exec: the native loader materializes .node files under /tmp and mmaps them.
  '--tmpfs', '/tmp:exec',
  '--cap-drop', 'ALL',
  '--security-opt', 'no-new-privileges',
  '--pids-limit', process.env.DSRT_ENGINE_PIDS || '512',
  '--label', 'managed_by=deepseek-runtime',
)
if (process.env.DSRT_ENGINE_MEMORY) args.push('--memory', process.env.DSRT_ENGINE_MEMORY)
for (const mount of mounts) args.push('-v', mount)
args.push(...envArgs)
args.push('-w', process.env.DSH_CWD && toHost(process.env.DSH_CWD) ? process.env.DSH_CWD : project)
args.push(image, 'node', innerBin, ...argv)

// A gateway crash can leave the named container behind; removing our own name
// first makes respawn deterministic without touching anything unlabeled.
if (containerName) spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })

const child = spawn('docker', args, { stdio: 'inherit', env: process.env })
let exited = false
const forwardSignal = (signal) => {
  try {
    child.kill(signal)
  } catch {}
}
process.on('SIGTERM', () => forwardSignal('SIGTERM'))
process.on('SIGINT', () => forwardSignal('SIGINT'))
child.on('error', (error) => {
  console.error(`docker-bin: failed to start docker: ${error.message}`)
  process.exit(127)
})
child.on('exit', (code, signal) => {
  exited = true
  if (containerName) spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
  process.exit(code ?? (signal ? 1 : 0))
})
process.on('exit', () => {
  if (!exited && containerName) spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
})
