// Run with: node --test tests/bridge.test.mjs
// The daemon over a fake `codex app-server` that echoes the notifications a `test/emit` request carries.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const BRIDGE = fileURLToPath(new URL('../scripts/bridge.mjs', import.meta.url))
const MSG = fileURLToPath(new URL('../scripts/codex-msg', import.meta.url))
const HOLD_MS = 300
const FAKE_CODEX = `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import readline from 'node:readline'
// Stands for an MCP server Codex started: it ignores SIGTERM, so only a SIGKILL ends it.
if (process.env.FAKE_CODEX_CHILD_PID) {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
  fs.writeFileSync(process.env.FAKE_CODEX_CHILD_PID, String(child.pid))
}
const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ method: message.method, params: message.params }) + '\\n')
  if (message.method === 'test/exit') process.exit(0)
  if (message.method === 'test/emit') message.params.messages.forEach(send)
  if (message.method === 'thread/resume' && message.params.threadId.startsWith('slow-')) {
    setTimeout(() => send({ id: message.id, result: { thread: { id: message.params.threadId } } }), 150)
    return
  }
  if (message.method === 'thread/start' && message.params.sandbox) {
    send({ id: message.id, result: { thread: { id: message.params.cwd } } })
    return
  }
  if (message.id !== undefined) send({ id: message.id, result: {} })
}).on('close', () => process.exit(0))
`

const call = (address, method, urlPath, body) => new Promise((resolve, reject) => {
  // http.request(url, options) takes a URL first; a Unix socket goes in the options alone.
  const req = http.request(...(address.startsWith('http') ? [new URL(address + urlPath), { method }] : [{ socketPath: address, path: urlPath, method }]), res => {
    let data = ''
    res.on('data', chunk => (data += chunk))
    res.on('end', () => resolve(JSON.parse(data)))
  })
  req.on('error', reject)
  req.end(body === undefined ? undefined : JSON.stringify(body))
})

const note = (method, params) => ({ method, params })

/** Starts the daemon over the fake Codex; resolves its address, its process and a stop that cleans up. */
async function startDaemon(env = {}, setup = () => {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-test-'))
  const dir = path.join(base, 'd-1')
  fs.mkdirSync(dir)
  // What earlier daemons left beside this one's directory.
  await setup(base)
  const fake = path.join(base, 'fake-codex.mjs')
  fs.writeFileSync(fake, FAKE_CODEX, { mode: 0o755 })
  const daemon = spawn(process.execPath, [BRIDGE, '--daemon', fake, dir], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env, ...env } })
  // The daemon's stderr is its lifecycle log.
  let log = ''
  daemon.stderr.setEncoding('utf8').on('data', chunk => (log += chunk))
  const stop = async () => {
    daemon.kill()
    await new Promise(resolve => setTimeout(resolve, 300))
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  }
  const file = path.join(dir, 's')
  for (let i = 0; i < 100; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 100))
    try {
      const candidate = process.platform === 'win32' ? fs.readFileSync(file, 'utf8') : file
      if ((await call(candidate, 'GET', '/health')).ok) return { address: candidate, daemon, stop, dir, base, fake, log: () => log }
    } catch {}
  }
  await stop()
  assert.fail('the daemon did not start')
}
const turn = (threadId, id, status, extra = {}) => note('turn/completed', { threadId, turn: { id, status, items: [], ...extra } })

test('a failed turn end is held back and dropped when the thread works on; a real failure ends after the hold', async () => {
  const { address, stop } = await startDaemon({ CODEX_BRIDGE_FAILED_HOLD_MS: String(HOLD_MS) })
  try {
    const emit = messages => call(address, 'POST', '/rpc', { method: 'test/emit', params: { messages } })
    const wait = (threadId, timeoutMs) => call(address, 'POST', '/wait', { threadId, timeoutMs })
    const capacity = { message: 'Selected model is at capacity. Please try a different model.' }

    // Codex reports the turn failed, then works on in it: the failure never reaches a waiter.
    await emit([
      note('turn/started', { threadId: 'th-1', turn: { id: 't1' } }),
      note('error', { threadId: 'th-1', turnId: 't1', willRetry: false, error: capacity }),
      turn('th-1', 't1', 'failed', { error: capacity }),
      note('item/started', { threadId: 'th-1', turnId: 't1', item: { type: 'commandExecution', command: 'blender -b' } }),
    ])
    assert.equal((await wait('th-1', HOLD_MS * 3)).status, 'timeout')
    await emit([turn('th-1', 't1', 'completed')])
    assert.equal((await wait('th-1', 1000)).turn.status, 'completed')

    // Work after an ended turn: the thread is followed as running again.
    await emit([note('item/started', { threadId: 'th-1', turnId: 't1', item: { type: 'reasoning' } })])
    assert.deepEqual((await call(address, 'GET', '/health')).active, { 'th-1': 't1' })

    // A failure with no work after it ends the turn once the hold passes.
    const startedAt = Date.now()
    await emit([note('turn/started', { threadId: 'th-2', turn: { id: 't2' } }), turn('th-2', 't2', 'failed', { error: capacity })])
    const failed = await wait('th-2', 5000)
    assert.deepEqual([failed.status, failed.turn.status, failed.turn.error], ['completed', 'failed', capacity])
    assert.ok(Date.now() - startedAt >= HOLD_MS - 50)
  } finally {
    await stop()
  }
})

test('the processes codex started end with the daemon, and with codex when it exits on its own', { skip: process.platform === 'win32' && 'Unix process groups; Windows stops the tree with taskkill /T' }, async () => {
  const isAlive = pid => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  for (const end of ['the daemon is stopped', 'codex exits']) {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-child-')), 'pid')
    const { address, daemon, stop } = await startDaemon({ FAKE_CODEX_CHILD_PID: pidFile })
    try {
      const child = Number(fs.readFileSync(pidFile, 'utf8'))
      assert.ok(isAlive(child), end)
      const exited = new Promise(resolve => daemon.on('exit', resolve))
      if (end === 'codex exits') await call(address, 'POST', '/rpc', { method: 'test/exit', timeoutMs: 1000 })
      else daemon.kill('SIGTERM')
      await exited
      for (let i = 0; i < 30 && isAlive(child); i += 1) await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(isAlive(child), false, end)
    } finally {
      await stop()
      fs.rmSync(path.dirname(pidFile), { recursive: true, force: true })
    }
  }
})

test('codex-msg: message_agent queues {text, to} for the job, list_agents reads the roster the plugin posted', async () => {
  const { address, stop } = await startDaemon()
  const server = spawn(process.execPath, [MSG, 'key-1'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, CODEX_BRIDGE_ADDRESS: address } })
  const lines = readline.createInterface({ input: server.stdout })
  const answers = new Map()
  lines.on('line', line => {
    const message = JSON.parse(line)
    answers.get(message.id)?.(message)
  })
  let id = 0
  const request = (method, params) => new Promise(resolve => {
    id += 1
    answers.set(id, resolve)
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const tool = async (name, args) => (await request('tools/call', { name, arguments: args })).result
  try {
    assert.deepEqual((await request('tools/list', {})).result.tools.map(one => one.name), ['message_agent', 'list_agents'])
    assert.equal((await tool('message_agent', { text: 'ping', to: 'peer_b' })).content[0].text, 'Queued for peer_b. If Claude Code refuses it, a "not delivered" notice arrives as a new user message; a reply, if any, arrives the same way.')
    await tool('message_agent', { text: 'question', to: 'main' })
    const waited = await call(address, 'POST', '/wait', { threadId: 'th-x', msgKey: 'key-1', timeoutMs: 1000 })
    assert.deepEqual(waited, { status: 'message', messages: [{ text: 'ping', to: 'peer_b' }, { text: 'question' }] })
    assert.equal((await tool('message_agent', { text: '' })).isError, true)

    assert.match((await tool('list_agents', {})).content[0].text, /^No agent list yet/)
    await call(address, 'POST', '/roster', { text: '- main\n- peer_b (codex:luna, running)' })
    assert.equal((await tool('list_agents', {})).content[0].text, '- main\n- peer_b (codex:luna, running)')
  } finally {
    server.kill()
    await stop()
  }
})

test('a relay whose Codex CLI does not run says so and what to do in its first line, then exits 1', async () => {
  const relay = spawn(process.execPath, [BRIDGE, path.join(os.tmpdir(), 'no-such-codex-cli'), 'relaytest'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  let stdout = ''
  relay.stdout.on('data', chunk => (stdout += chunk))
  const code = await new Promise(resolve => relay.on('exit', resolve))
  const first = JSON.parse(stdout.split('\n')[0])
  assert.equal(code, 1)
  assert.equal(first.type, 'fatal')
  assert.match(first.message, /cannot run the Codex CLI .*no-such-codex-cli/)
  assert.match(first.message, /npm i -g @openai\/codex@latest/)
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const isAlive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Opens the daemon's event stream as a relay would; resolves once the hello line came, with a detach that closes it. */
const attach = (address, query) => new Promise((resolve, reject) => {
  const urlPath = `/events?${query}`
  const req = http.request(...(address.startsWith('http') ? [new URL(address + urlPath), { method: 'GET' }] : [{ socketPath: address, path: urlPath, method: 'GET' }]), res => {
    res.once('data', () => resolve(() => req.destroy()))
  })
  req.on('error', reject)
  req.end()
})

test('with no relay the daemon keeps a running turn while the named Claude Code process lives, and exits after it ends', async () => {
  const claude = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const { address, daemon, stop, log } = await startDaemon({ CODEX_BRIDGE_GRACE_MS: '300', CODEX_BRIDGE_WATCH_MS: '100' })
  try {
    const exited = new Promise(resolve => daemon.on('exit', resolve))
    await call(address, 'POST', '/rpc', { method: 'test/emit', params: { messages: [note('turn/started', { threadId: 'th-1', turn: { id: 't1' } })] } })
    const detach = await attach(address, `relay=4242&claude=${claude.pid}`)
    detach()

    // Many grace periods with no relay: codex and the turn are still there.
    await sleep(1500)
    assert.equal(daemon.exitCode, null)
    assert.deepEqual((await call(address, 'GET', '/health')).active, { 'th-1': 't1' })

    claude.kill()
    const code = await Promise.race([exited, sleep(5000).then(() => 'still running')])
    assert.equal(code, 0)
    const text = log()
    assert.match(text, /relay 4242 attached/)
    assert.match(text, new RegExp(`watching Claude Code pid ${claude.pid}`))
    assert.match(text, /relay 4242 detached; codex and 1 running turn\(s\) stay/)
    assert.match(text, new RegExp(`Claude Code pid ${claude.pid} is gone`))
    assert.match(text, new RegExp(`shutting down: grace of 300 ms over: Claude Code pid ${claude.pid} is gone and no relay is attached; 1 turn\\(s\\) running`))
    assert.match(text, /^\d{4}-\d\d-\d\dT\S+ daemon \d+: /m)
  } finally {
    claude.kill()
    await stop()
  }
})

test('a daemon start removes the logs of daemons that are gone, keeping its own, live ones and ones written in the last 10 minutes', async () => {
  // A pid that no longer runs.
  const ended = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  await new Promise(resolve => ended.once('exit', resolve))
  const old = Date.now() / 1000 - 3600
  const put = (base, name, mtime = old) => {
    fs.writeFileSync(path.join(base, name), 'earlier daemon\n')
    fs.utimesSync(path.join(base, name), mtime, mtime)
  }
  const daemonDir = (base, name, pid) => {
    fs.mkdirSync(path.join(base, name))
    fs.writeFileSync(path.join(base, name, 'pid'), String(pid))
  }
  const { stop, base, log } = await startDaemon({}, base => {
    put(base, 'd-1.log')
    // Gone: its directory was cleaned up, or its recorded pid ended (a crash).
    put(base, 'gone-cleaned.log')
    put(base, 'gone-crashed.log')
    daemonDir(base, 'gone-crashed', ended.pid)
    // Live: another session's daemon, idle for an hour.
    put(base, 'live.log')
    daemonDir(base, 'live', process.pid)
    // A relay's note before it creates the directory and launches its daemon.
    put(base, 'launching.log', Date.now() / 1000)
    put(base, 'not-a-log.txt')
  })
  try {
    assert.deepEqual(fs.readdirSync(base).filter(name => !fs.statSync(path.join(base, name)).isDirectory() || name.startsWith('gone')).sort(),
      ['d-1.log', 'fake-codex.mjs', 'gone-crashed', 'launching.log', 'live.log', 'not-a-log.txt'])
    assert.match(log(), /removed 2 log\(s\) of daemons that are gone/)
    assert.doesNotMatch(log(), /could not remove/)
  } finally {
    await stop()
  }
})

test("a daemon's cleanup removes its directory only while the recorded pid is its own", async () => {
  for (const isOwn of [true, false]) {
    const { address, daemon, stop, dir, log } = await startDaemon()
    try {
      // Another daemon a relay started in the same directory recorded its pid there.
      fs.writeFileSync(path.join(dir, 'pid'), String(isOwn ? daemon.pid : process.pid))
      const exited = new Promise(resolve => daemon.on('exit', resolve))
      await call(address, 'POST', '/rpc', { method: 'test/exit', timeoutMs: 1000 })
      await exited
      assert.equal(fs.existsSync(dir), !isOwn)
      if (!isOwn) {
        assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(process.pid))
        assert.match(log(), new RegExp(`left .* in place: it belongs to pid ${process.pid}`))
      }
      assert.match(log(), /codex app-server exited \(code 0/)
    } finally {
      await stop()
    }
  }
})

test('a relay waits for a slow daemon whose pid lives instead of starting another over it', async () => {
  // The relay's daemon directory: <private base>/<session key>-<BUILD>.
  const build = createHash('sha256').update(BRIDGE).update(fs.readFileSync(BRIDGE)).digest('hex').slice(0, 8)
  const base = process.platform === 'win32' ? path.join(os.tmpdir(), 'cxb') : `/tmp/cxb-${process.getuid()}`
  fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  const key = randomBytes(8).toString('hex')
  const dir = path.join(base, `${key}-${build}`)
  fs.mkdirSync(dir, { mode: 0o700 })
  // Its daemon: alive (this process's pid is recorded), but /health hangs while `isSlow`.
  fs.writeFileSync(path.join(dir, 'pid'), String(process.pid))
  let isSlow = true
  let eventsUrl = null
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/health')) {
      if (isSlow) return
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, pid: process.pid, active: { 'th-1': 't1' } }))
    }
    if (req.url.includes('/events')) {
      eventsUrl = req.url
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      return res.write(JSON.stringify({ type: 'hello', reattached: true, active: { 'th-1': 't1' } }) + '\n')
    }
    res.writeHead(404).end()
  })
  if (process.platform === 'win32') {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    fs.writeFileSync(path.join(dir, 's'), `http://127.0.0.1:${server.address().port}/secret`)
  } else await new Promise(resolve => server.listen(path.join(dir, 's'), resolve))

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-relay-'))
  const fake = path.join(scratch, 'fake-codex.mjs')
  fs.writeFileSync(fake, FAKE_CODEX, { mode: 0o755 })
  const relay = spawn(process.execPath, [BRIDGE, fake, key], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: { ...process.env, CLAUDE_CONFIG_DIR: scratch, CODEX_BRIDGE_HEALTH_TIMEOUT_MS: '200', CODEX_BRIDGE_LIVE_WAIT_MS: '20000' },
  })
  const lines = []
  readline.createInterface({ input: relay.stdout }).on('line', line => lines.push(JSON.parse(line)))
  try {
    await sleep(2000)
    assert.equal(relay.exitCode, null)
    assert.deepEqual(lines, [])
    assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(process.pid))
    const waiting = fs.readFileSync(`${dir}.log`, 'utf8')
    assert.match(waiting, new RegExp(`relay ${relay.pid}: daemon ${process.pid} did not answer /health 3 times in 200 ms; its pid lives, waiting for it`))
    assert.doesNotMatch(waiting, /launching/)

    isSlow = false
    for (let i = 0; i < 50 && lines.length === 0; i += 1) await sleep(100)
    assert.equal(lines[0]?.type, 'ready')
    assert.deepEqual(lines[0].active, { 'th-1': 't1' })
    // Its own build's daemon: no update waits.
    assert.equal(lines[0].oldBuild, undefined)
    // The relay names its parent, here this process, as the Claude Code process to watch.
    assert.match(eventsUrl, new RegExp(`relay=${relay.pid}&claude=${process.pid}$`))
    assert.match(fs.readFileSync(`${dir}.log`, 'utf8'), new RegExp(`daemon ${process.pid} answered`))
  } finally {
    relay.kill()
    server.closeAllConnections()
    server.close()
    await sleep(300)
    for (const leftover of [dir, `${dir}.log`, scratch]) fs.rmSync(leftover, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("a relay that drives another build's busy daemon names that build and its running turns in its ready line", async () => {
  const base = process.platform === 'win32' ? path.join(os.tmpdir(), 'cxb') : `/tmp/cxb-${process.getuid()}`
  fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  const key = randomBytes(8).toString('hex')
  // No daemon of this build; the previous build's runs two turns.
  const dir = path.join(base, `${key}-0ldbu11d`)
  fs.mkdirSync(dir, { mode: 0o700 })
  const active = { 'th-1': 't1', 'th-2': 't2' }
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, pid: process.pid, build: '0ldbu11d', active }))
    }
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      return res.write(JSON.stringify({ type: 'hello', reattached: true, active }) + '\n')
    }
    res.writeHead(404).end()
  })
  if (process.platform === 'win32') {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    fs.writeFileSync(path.join(dir, 's'), `http://127.0.0.1:${server.address().port}/secret`)
  } else await new Promise(resolve => server.listen(path.join(dir, 's'), resolve))

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-relay-'))
  const fake = path.join(scratch, 'fake-codex.mjs')
  fs.writeFileSync(fake, FAKE_CODEX, { mode: 0o755 })
  const relay = spawn(process.execPath, [BRIDGE, fake, key], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, CLAUDE_CONFIG_DIR: scratch } })
  const lines = []
  readline.createInterface({ input: relay.stdout }).on('line', line => lines.push(JSON.parse(line)))
  try {
    for (let i = 0; i < 100 && lines.length === 0; i += 1) await sleep(100)
    assert.equal(lines[0]?.type, 'ready')
    assert.deepEqual(lines[0].oldBuild, { build: '0ldbu11d', turns: 2 })
  } finally {
    relay.kill()
    server.closeAllConnections()
    server.close()
    await sleep(300)
    for (const leftover of [dir, `${dir}.log`, scratch]) fs.rmSync(leftover, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("a sub-agent's note after its parent's turn ended does not revive the parent; /subagents lists running sub-agent turns at any depth (#19)", async () => {
  const { address, stop } = await startDaemon()
  try {
    const emit = messages => call(address, 'POST', '/rpc', { method: 'test/emit', params: { messages } })
    const spawned = (parent, turnId, child) => note('item/completed', { threadId: parent, turnId, item: { type: 'subAgentActivity', id: `s-${child}`, kind: 'started', agentThreadId: child, agentPath: '/root/x' } })
    await emit([
      note('turn/started', { threadId: 'lead', turn: { id: 't1' } }),
      spawned('lead', 't1', 'kid'),
      note('turn/started', { threadId: 'kid', turn: { id: 'k1' } }),
      spawned('kid', 'k1', 'grandkid'),
      note('turn/started', { threadId: 'grandkid', turn: { id: 'g1' } }),
      spawned('lead', 't1', 'done-kid'),
      note('turn/started', { threadId: 'done-kid', turn: { id: 'd1' } }),
      turn('done-kid', 'd1', 'completed'),
      turn('lead', 't1', 'interrupted'),
      // The finished sub-agent reports on the lead's thread under its ended turn; an "interacted" note names the parent.
      note('item/completed', { threadId: 'lead', turnId: 't1', item: { type: 'subAgentActivity', id: 's9', kind: 'completed', agentThreadId: 'done-kid', agentPath: '/root/x' } }),
      note('item/completed', { threadId: 'kid', turnId: 'k1', item: { type: 'subAgentActivity', id: 's8', kind: 'interacted', agentThreadId: 'lead', agentPath: '/root' } }),
    ])
    assert.equal((await call(address, 'POST', '/wait', { threadId: 'lead', timeoutMs: 1 })).status, 'idle')
    assert.deepEqual((await call(address, 'POST', '/subagents', { threadId: 'lead' })).active, { kid: 'k1', grandkid: 'g1' })
    assert.deepEqual((await call(address, 'POST', '/subagents', { threadId: 'kid' })).active, { grandkid: 'g1' })
  } finally {
    await stop()
  }
})

test("releasing a job's thread unsubscribes its sub-agents at any depth, a running one once its turn ends; a resumed job keeps them", async () => {
  const requests = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-requests-')), 'log')
  const { address, stop } = await startDaemon({ FAKE_CODEX_LOG: requests })
  try {
    const emit = messages => call(address, 'POST', '/rpc', { method: 'test/emit', params: { messages } })
    const spawned = (parent, turnId, child) => note('item/completed', { threadId: parent, turnId, item: { type: 'subAgentActivity', id: `s-${child}`, kind: 'started', agentThreadId: child, agentPath: '/root/x' } })
    const unsubscribed = () => fs.readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(one => one.method === 'thread/unsubscribe').map(one => one.params.threadId)
    const settle = () => new Promise(resolve => setTimeout(resolve, 200))
    await emit([
      note('turn/started', { threadId: 'lead', turn: { id: 't1' } }),
      spawned('lead', 't1', 'kid'),
      note('turn/started', { threadId: 'kid', turn: { id: 'k1' } }),
      spawned('kid', 'k1', 'grandkid'),
      note('turn/started', { threadId: 'grandkid', turn: { id: 'g1' } }),
      turn('grandkid', 'g1', 'completed'),
      spawned('lead', 't1', 'busy'),
      note('turn/started', { threadId: 'busy', turn: { id: 'b1' } }),
      turn('kid', 'k1', 'completed'),
      turn('lead', 't1', 'completed'),
    ])
    await call(address, 'POST', '/rpc', { method: 'thread/unsubscribe', params: { threadId: 'lead' } })
    await settle()
    assert.deepEqual(unsubscribed().sort(), ['grandkid', 'kid', 'lead'])
    await emit([turn('busy', 'b1', 'completed')])
    await settle()
    assert.deepEqual(unsubscribed().sort(), ['busy', 'grandkid', 'kid', 'lead'])

    // Released while its sub-agent runs, then resumed before that turn ends: the sub-agent stays subscribed.
    await emit([note('turn/started', { threadId: 'lead2', turn: { id: 'u1' } }), spawned('lead2', 'u1', 'kid2'), note('turn/started', { threadId: 'kid2', turn: { id: 'v1' } }), turn('lead2', 'u1', 'completed')])
    await call(address, 'POST', '/rpc', { method: 'thread/unsubscribe', params: { threadId: 'lead2' } })
    await call(address, 'POST', '/rpc', { method: 'thread/resume', params: { threadId: 'lead2' } })
    await emit([turn('kid2', 'v1', 'completed')])
    await settle()
    assert.deepEqual(unsubscribed().filter(id => id.endsWith('2')), ['lead2'])
  } finally {
    await stop()
    fs.rmSync(path.dirname(requests), { recursive: true, force: true, maxRetries: 5 })
  }
})

test('workspace jobs get separate writable TMPDIRs, release them, and recreate scratch on resume', async () => {
  const requests = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-job-test-')), 'requests')
  const { address, stop } = await startDaemon({ FAKE_CODEX_LOG: requests })
  const rpc = (method, params) => call(address, 'POST', '/rpc', { method, params })
  const lastRequest = () => JSON.parse(fs.readFileSync(requests, 'utf8').trim().split('\n').at(-1)).params
  try {
    const start = async threadId => {
      await rpc('thread/start', { sandbox: 'workspace-write', cwd: threadId, config: { mcp_servers: {} } })
      const { config } = lastRequest()
      assert.deepEqual(config.mcp_servers, {})
      const scratch = config['shell_environment_policy.set.TMPDIR']
      assert.deepEqual(config['sandbox_workspace_write.writable_roots'], [scratch])
      assert.equal(config['sandbox_workspace_write.exclude_slash_tmp'], true)
      assert.equal(config['sandbox_workspace_write.exclude_tmpdir_env_var'], true)
      if (process.platform !== 'win32') assert.equal(fs.statSync(scratch).mode & 0o777, 0o700)
      return scratch
    }
    const first = await start('first')
    const second = await start('second')
    assert.notEqual(first, second)
    fs.writeFileSync(path.join(first, 'result'), 'temporary')
    await rpc('turn/start', { threadId: 'first', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false } })
    assert.deepEqual(lastRequest().sandboxPolicy, {
      type: 'workspaceWrite', writableRoots: [first], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true,
    })
    await rpc('test/emit', { messages: [
      note('item/started', { threadId: 'first', item: { type: 'subAgentActivity', kind: 'started', agentThreadId: 'child' } }),
      note('turn/started', { threadId: 'child', turn: { id: 'child-turn' } }),
    ] })
    await rpc('thread/unsubscribe', { threadId: 'first' })
    assert.equal(fs.existsSync(first), true)
    await rpc('test/emit', { messages: [turn('child', 'child-turn', 'completed')] })
    assert.equal(fs.existsSync(first), false)
    assert.equal(fs.existsSync(second), true)
    await rpc('thread/resume', { threadId: 'first', sandbox: 'workspace-write' })
    assert.equal(lastRequest().config['shell_environment_policy.set.TMPDIR'], first)
    assert.deepEqual(fs.readdirSync(first), [])
    await rpc('test/emit', { messages: [note('thread/closed', { threadId: 'first' })] })
    assert.equal(fs.existsSync(first), false)
    await stop()
    assert.equal(fs.existsSync(second), false)
  } finally {
    await stop()
    fs.rmSync(path.dirname(requests), { recursive: true, force: true })
  }
})

test('scratch cleanup and resume refuse replaced job directories and symlink parents', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-replace-test-'))
  const requests = path.join(fixture, 'requests')
  const { address, stop } = await startDaemon({ FAKE_CODEX_LOG: requests, TMPDIR: fixture, TMP: fixture, TEMP: fixture })
  const rpc = (method, params) => call(address, 'POST', '/rpc', { method, params })
  const forwarded = () => fs.readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse)
  try {
    const start = async id => {
      await rpc('thread/start', { sandbox: 'workspace-write', cwd: id })
      return forwarded().at(-1).params.config['shell_environment_policy.set.TMPDIR']
    }
    const scratch = await start('job')
    fs.renameSync(scratch, scratch + '-original')
    fs.mkdirSync(scratch)
    const sentinel = path.join(scratch, 'replacement')
    fs.writeFileSync(sentinel, 'keep')
    await rpc('thread/unsubscribe', { threadId: 'job' })
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep')
    const replaced = await rpc('thread/resume', { sandbox: 'workspace-write', threadId: 'job' })
    assert.match(replaced.error.message, /identity changed/)
    const reserved = await start('reserved')
    await rpc('thread/unsubscribe', { threadId: 'reserved' })
    fs.mkdirSync(reserved)
    fs.writeFileSync(path.join(reserved, 'keep'), 'reserved replacement')
    const occupied = await rpc('thread/resume', { sandbox: 'workspace-write', threadId: 'reserved' })
    assert.match(occupied.error.message, /EEXIST/)
    assert.equal(forwarded().some(request => request.method === 'thread/resume'), false)

    if (process.platform !== 'win32') {
      const second = await start('second')
      const parent = path.dirname(second)
      fs.renameSync(parent, parent + '-original')
      fs.symlinkSync(parent + '-original', parent, 'dir')
      const aliased = await rpc('thread/resume', { sandbox: 'workspace-write', threadId: 'second' })
      assert.match(aliased.error.message, /unsafe scratch directory/)
      assert.equal(forwarded().some(request => request.method === 'thread/resume'), false)
      await rpc('thread/unsubscribe', { threadId: 'second' })
      assert.ok(fs.statSync(second).isDirectory())
    }
    await stop()
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep')
  } finally {
    await stop()
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})

test('a deleted scratch parent is made again for new and released jobs, and a job that had files there fails clearly', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-lost-test-'))
  const requests = path.join(fixture, 'requests')
  const { address, stop } = await startDaemon({ FAKE_CODEX_LOG: requests, TMPDIR: fixture, TMP: fixture, TEMP: fixture })
  const rpc = (method, params) => call(address, 'POST', '/rpc', { method, params })
  const forwarded = () => fs.readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse)
  const granted = () => forwarded().at(-1).params.config['shell_environment_policy.set.TMPDIR']
  const start = async id => {
    const answer = await rpc('thread/start', { sandbox: 'workspace-write', cwd: id })
    assert.equal(answer.error, undefined)
    return granted()
  }
  try {
    const released = await start('released')
    await rpc('thread/unsubscribe', { threadId: 'released' })
    const owner = await start('owner')
    fs.writeFileSync(path.join(owner, 'draft'), 'lost')
    const parent = path.dirname(owner)
    fs.rmSync(parent, { recursive: true })
    const early = await rpc('turn/start', { threadId: 'owner', sandboxPolicy: { type: 'workspaceWrite' } })
    assert.match(early.error.message, /temporary folder is gone/)

    const fresh = await start('fresh')
    assert.equal(path.dirname(fresh), parent)
    assert.deepEqual(fs.readdirSync(fresh), [])
    if (process.platform !== 'win32') assert.equal(fs.statSync(parent).mode & 0o777, 0o700)
    await rpc('thread/resume', { sandbox: 'workspace-write', threadId: 'released' })
    assert.equal(granted(), released)
    assert.deepEqual(fs.readdirSync(released), [])

    const before = forwarded().length
    for (const [method, params] of [
      ['thread/resume', { sandbox: 'workspace-write', threadId: 'owner' }],
      ['turn/start', { threadId: 'owner', sandboxPolicy: { type: 'workspaceWrite' } }],
    ]) {
      const answer = await rpc(method, params)
      assert.match(answer.error.message, /temporary folder is gone, with the files it kept there .*start a new job/)
    }
    assert.equal(forwarded().length, before)
    assert.equal(fs.existsSync(owner), false)

    // Once it is released, as after its turn, it resumes with an empty folder like any released job.
    await rpc('thread/unsubscribe', { threadId: 'owner' })
    await rpc('thread/resume', { sandbox: 'workspace-write', threadId: 'owner' })
    assert.equal(granted(), owner)
    assert.deepEqual(fs.readdirSync(owner), [])
  } finally {
    await stop()
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})

test('whatever stands where the scratch parent was is refused and left alone', async () => {
  const kinds = {
    directory: parent => fs.mkdirSync(parent),
    ...(process.platform === 'win32' ? {} : {
      'link to a directory': parent => { fs.mkdirSync(`${parent}-target`); fs.symlinkSync(`${parent}-target`, parent, 'dir') },
      'broken link': parent => fs.symlinkSync(`${parent}-nowhere`, parent),
    }),
  }
  for (const [kind, put] of Object.entries(kinds)) {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-swapped-test-'))
    const requests = path.join(fixture, 'requests')
    const { address, stop } = await startDaemon({ FAKE_CODEX_LOG: requests, TMPDIR: fixture, TMP: fixture, TEMP: fixture })
    const start = cwd => call(address, 'POST', '/rpc', { method: 'thread/start', params: { sandbox: 'workspace-write', cwd } })
    const forwarded = () => fs.readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse)
    try {
      await start('first')
      const parent = path.dirname(forwarded().at(-1).params.config['shell_environment_policy.set.TMPDIR'])
      fs.renameSync(parent, `${parent}-original`)
      put(parent)
      const before = forwarded().length
      const answer = await start('second')
      assert.match(answer.error.message, /identity changed|unsafe scratch directory|ENOENT/, kind)
      assert.equal(forwarded().length, before, kind)
      await stop()
      assert.ok(fs.lstatSync(parent), kind)
      if (kind !== 'broken link') assert.deepEqual(fs.readdirSync(parent), [], kind)
      assert.equal(fs.existsSync(`${parent}-nowhere`), false, kind)
    } finally {
      await stop()
      fs.rmSync(fixture, { recursive: true, force: true })
    }
  }
})

test('a timed-out resume keeps the scratch from cold and previously released threads until thread end', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-timeout-test-'))
  const requests = path.join(fixture, 'requests')
  const { address, stop } = await startDaemon({ FAKE_CODEX_LOG: requests, TMPDIR: fixture, TMP: fixture, TEMP: fixture })
  const rpc = (method, params, timeoutMs) => call(address, 'POST', '/rpc', { method, params, timeoutMs })
  const scratch = () => JSON.parse(fs.readFileSync(requests, 'utf8').trim().split('\n').at(-1)).params
    .config['shell_environment_policy.set.TMPDIR']
  try {
    await rpc('thread/start', { sandbox: 'workspace-write', cwd: 'slow-released' })
    const released = scratch()
    await rpc('thread/unsubscribe', { threadId: 'slow-released' })
    assert.equal(fs.existsSync(released), false)
    for (const threadId of ['slow-cold', 'slow-released']) {
      const result = await rpc('thread/resume', { sandbox: 'workspace-write', threadId }, 40)
      assert.match(result.error.message, /timed out/)
      const temp = scratch()
      assert.equal(fs.statSync(temp).mode & 0o700, 0o700)
      await rpc('thread/unsubscribe', { threadId })
      assert.ok(fs.existsSync(temp))
      await rpc('test/emit', { messages: [note('thread/closed', { threadId })] })
      assert.equal(fs.existsSync(temp), false)
    }
  } finally {
    await stop()
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})

test('where the system refuses Unix sockets and a folder in /tmp, and every address but localhost goes through a proxy, a relay still serves the session', { skip: process.platform === 'win32' && 'Windows has no Unix socket here' }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-nounix-'))
  const fake = path.join(scratch, 'fake-codex.mjs')
  fs.writeFileSync(fake, FAKE_CODEX, { mode: 0o755 })
  // What a seccomp filter on socket(AF_UNIX) does to a listening server, and a read-only /tmp to the bridge's folder there.
  const block = path.join(scratch, 'block.cjs')
  fs.writeFileSync(block, `const fs = require('node:fs')
const readOnly = name => {
  const real = fs[name]
  fs[name] = (path, ...rest) => {
    if (String(path).startsWith('/tmp/cxb-')) throw Object.assign(new Error('EROFS: read-only file system, ' + path), { code: 'EROFS' })
    return real(path, ...rest)
  }
}
readOnly('mkdirSync')
readOnly('accessSync')
const net = require('node:net')
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) {
  if (typeof args[0] !== 'string') return listen.apply(this, args)
  const done = args.at(-1)
  if (typeof done === 'function') this.once('listening', done)
  process.nextTick(() => this.emit('error', Object.assign(new Error('listen EPERM: operation not permitted'), { code: 'EPERM' })))
  return this
}
`)
  const proxied = []
  const proxy = http.createServer((req, res) => {
    proxied.push(req.url)
    res.writeHead(403).end()
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const env = { ...process.env, CLAUDE_CONFIG_DIR: scratch, TMPDIR: scratch, NODE_OPTIONS: `--require ${block}`, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: 'localhost', no_proxy: 'localhost' }
  const key = randomBytes(8).toString('hex')
  const relays = []
  const ready = async (more = {}) => {
    const relay = spawn(process.execPath, [BRIDGE, fake, key], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, ...more } })
    relays.push(relay)
    const lines = []
    readline.createInterface({ input: relay.stdout }).on('line', line => lines.push(JSON.parse(line)))
    for (let i = 0; i < 100 && lines.length === 0; i += 1) await sleep(100)
    assert.equal(lines[0]?.type, 'ready', JSON.stringify(lines[0]))
    return lines[0]
  }
  try {
    const first = await ready()
    for (const address of [first.socket, first.registry]) assert.match(address, /^http:\/\/localhost:\d+\/[0-9a-f]{32}$/)
    const health = await call(first.socket, 'GET', '/health')
    assert.equal(health.ok, true)
    const denied = await new Promise(resolve => http.get(`${new URL(first.socket).origin}/health`, resolve))
    assert.equal(denied.statusCode, 403)
    denied.resume()

    const message = spawn(process.execPath, [MSG, 'key-1'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...env, NO_PROXY: '', no_proxy: '', CODEX_BRIDGE_ADDRESS: first.socket } })
    const answer = new Promise(resolve => readline.createInterface({ input: message.stdout }).once('line', resolve))
    message.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'message_agent', arguments: { text: 'ping' } } })}\n`)
    assert.match(JSON.parse(await answer).result.content[0].text, /^Queued for the main session/)
    message.kill()

    relays[0].kill()
    const again = await ready()
    assert.equal(again.socket, first.socket)
    assert.equal((await call(again.socket, 'GET', '/health')).pid, health.pid)

    const sandboxed = await ready({ CODEX_OUTER_SANDBOX: '1' })
    const own = await call(sandboxed.socket, 'GET', '/health')
    assert.notEqual(own.pid, health.pid)
    assert.equal((await call(first.socket, 'GET', '/health')).pid, health.pid)
    assert.deepEqual(proxied, [])
    process.kill(own.pid)
    process.kill(health.pid)
  } finally {
    for (const relay of relays) relay.kill()
    proxy.closeAllConnections()
    proxy.close()
    await sleep(300)
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })
  }
})
