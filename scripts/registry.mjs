// Per-agent files survive daemon/session/version changes without one session
// replacing another session's registry snapshot.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

/** Reaches this machine's own servers: unlike Node's default agent it never goes through HTTP_PROXY. */
export const DIRECT = new http.Agent()

/**
 * A loopback address as Claude Code must call it. Its fetch follows HTTP_PROXY, so where NO_PROXY
 * exempts `localhost` alone, the address has to say `localhost`. Without a proxy it stays as it is:
 * the servers listen on 127.0.0.1, and another user could hold the same port on ::1.
 */
export const claudeAddress = (address, env = process.env) => {
  const exempt = (env.no_proxy ?? env.NO_PROXY ?? '').split(',').map(entry => entry.trim())
  const isProxied = [env.http_proxy, env.HTTP_PROXY].some(Boolean)
  return isProxied && exempt.includes('localhost') && !exempt.includes('127.0.0.1') ? address.replace(/^http:\/\/127\.0\.0\.1:/, 'http://localhost:') : address
}

export const registryDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'codex-agents')

const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id)
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string')
/** An outbox item, {text, to?}; a bare string is a record written before 1.0. */
const outboxItem = item => typeof item === 'string' ||
  (typeof item?.text === 'string' && (item.to === undefined || typeof item.to === 'string'))
const outboxItems = value => Array.isArray(value) && value.every(outboxItem)
const validAgent = agent => agent && validId(agent.id) && typeof agent.threadId === 'string' &&
  ['name', 'model', 'effort', 'cwd', 'lastMessage', 'activity', 'sessionId'].every(key => typeof agent[key] === 'string') &&
  ['updatedAt', 'startedAt', 'turnStartedAt', 'turnEndedAt', 'tokens'].every(key => Number.isFinite(agent[key])) &&
  strings(agent.digest) && (agent.outbox === undefined || outboxItems(agent.outbox)) &&
  ['read-only', 'workspace-write', 'full-access'].includes(agent.sandbox) &&
  ['ask', 'auto', 'never', 'yolo'].includes(agent.approvals) &&
  [agent.currentTurnId, agent.lastTurnId, agent.lastTurnStatus, agent.error].every(value => value === null || typeof value === 'string') &&
  ['starting', 'running', 'idle', 'interrupted', 'failed'].includes(agent.status)

/** How long a record of a job that runs nothing is kept: an older one is removed as a relay starts (pruneAgents). */
export const RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** A job whose turn runs, is starting, or waits for a capacity retry: its record is never pruned, however old. */
const isRunning = agent => agent.status === 'running' || agent.status === 'starting' ||
  agent.currentTurnId !== null || (agent.capacityRetryAt ?? null) !== null

/** Whether a parsed record may be pruned at `now`: a valid job running nothing, last written more than `maxAgeMs` before. */
const isPrunable = (agent, name, now, maxAgeMs) =>
  validAgent(agent) && name === `${agent.id}.json` && !isRunning(agent) && now - agent.updatedAt > maxAgeMs

/** A record's lock older than this was left by a holder that died: the next one takes it over. */
const LOCK_STALE_MS = 10_000

/**
 * Runs `fn` holding `<file>.lock` (created exclusively), waiting up to `waitMs` for another holder;
 * `{acquired: false}` when it could not take it in time. writeAgent and pruneAgents hold it, so a
 * record is never removed between a writer's check and its rename, nor a new one removed by a
 * pruner that read the old one.
 */
function withLock(file, waitMs, fn) {
  const lock = `${file}.lock`
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600))
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lock)
          continue
        }
      } catch {}
      if (Date.now() >= deadline) return { acquired: false }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  try {
    return { acquired: true, value: fn() }
  } finally {
    try {
      fs.unlinkSync(lock)
    } catch {}
  }
}

/**
 * Removes the records of jobs that run nothing and were last written more than `maxAgeMs` ago, and
 * temporary and lock files left that long ago; returns the removed file names. A record this build
 * cannot read (damaged, or written by a newer build) stays. Each record is read again under its lock
 * before removal, so a write that landed meanwhile keeps it; a record being written is skipped.
 * Writers of builds before this one take no lock, which leaves them the short window between that
 * read and the removal.
 */
export function pruneAgents(dir = registryDir, now = Date.now(), maxAgeMs = RECORD_MAX_AGE_MS) {
  if (!fs.existsSync(dir)) return []
  const removed = []
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name)
    try {
      if (name.endsWith('.tmp') || name.endsWith('.lock')) {
        if (now - fs.statSync(file).mtimeMs > maxAgeMs) {
          fs.unlinkSync(file)
          removed.push(name)
        }
        continue
      }
      if (!name.endsWith('.json') || !isPrunable(JSON.parse(fs.readFileSync(file, 'utf8')), name, now, maxAgeMs)) continue
      const pruned = withLock(file, 0, () => {
        if (!isPrunable(JSON.parse(fs.readFileSync(file, 'utf8')), name, now, maxAgeMs)) return false
        fs.unlinkSync(file)
        return true
      })
      if (pruned.value) removed.push(name)
    } catch (error) {
      // One record that cannot be read or removed must not stop the others' pruning or the registry.
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) process.stderr.write(`codex registry: cannot prune ${name}: ${error.message}\n`)
    }
  }
  return removed
}

export function readAgents(query, dir = registryDir) {
  if (!fs.existsSync(dir)) return {}
  const agents = {}
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const agent = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      if (!validAgent(agent) || name !== `${agent.id}.json`) continue
      agent.outbox = (agent.outbox ?? []).map(item => (typeof item === 'string' ? { text: item } : item))
      if (agent.sessionId === query.sessionId || query.ids?.includes(agent.id) ||
          (query.ref && (agent.id === query.ref || agent.name === query.ref))) agents[agent.id] = agent
    } catch (error) {
      // A damaged record must not hide the other agents or prevent startup.
      process.stderr.write(`codex registry: cannot read ${name}: ${error.message}\n`)
    }
  }
  return agents
}

export function writeAgent(agent, dir = registryDir) {
  if (!validAgent(agent)) throw new Error('invalid Codex agent record')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `${agent.id}.json`)
  const write = () => {
    // A reload can migrate an old plugin-store snapshot; keep the newer file.
    if (fs.existsSync(file)) {
      try {
        const held = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (validAgent(held) && held.id === agent.id && held.updatedAt > agent.updatedAt) return
      } catch {}
    }
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temporary, JSON.stringify(agent), { mode: 0o600 })
      fs.renameSync(temporary, file)
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
    }
  }
  // A pruner holds the lock for one read and one removal; a write never fails for want of it.
  if (!withLock(file, 2_000, write).acquired) write()
}

/** The new relay serves persistence even when it reattaches to an older daemon. */
export async function serveRegistry(dir = registryDir) {
  // The HTTP server runs on its own thread: the bridge's main thread blocks in a synchronous
  // stdout write whenever the host stops draining the pipe, and the host drains it only after
  // its registry calls return. A main-thread server would deadlock that cycle.
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { dir } })
  const address = await new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
  })
  worker.unref()
  const server = {
    listening: true,
    closeAllConnections() {},
    close(done) {
      server.listening = false
      worker.terminate().then(() => done?.())
    },
  }
  return { server, address }
}

async function listenRegistry(dir) {
  const secret = randomUUID().replaceAll('-', '')
  const server = http.createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'POST' || ![`/${secret}/registry/read`, `/${secret}/registry/write`].includes(req.url)) {
      return reply(404, { error: { message: 'not found' } })
    }
    try {
      let text = ''
      let bytes = 0
      req.setEncoding('utf8')
      for await (const chunk of req) {
        text += chunk
        bytes += Buffer.byteLength(chunk)
        if (bytes > 4 * 1024 * 1024) throw new Error('Codex registry request exceeds 4 MiB')
      }
      const body = JSON.parse(text)
      if (req.url.endsWith('/read')) return reply(200, { agents: readAgents(body, dir) })
      writeAgent(body.agent, dir)
      reply(200, { ok: true })
    } catch (error) {
      reply(400, { error: { message: error.message } })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { server, address: `http://127.0.0.1:${server.address().port}/${secret}` }
}

if (!isMainThread && workerData?.dir) {
  // Records are written for every job and never removed otherwise: each relay start drops the stale ones.
  pruneAgents(workerData.dir)
  const { server, address } = await listenRegistry(workerData.dir)
  parentPort.postMessage(address)
}
