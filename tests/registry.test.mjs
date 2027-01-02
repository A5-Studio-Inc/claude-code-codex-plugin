// Run with: node --test tests/registry.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { claudeAddress, pruneAgents, readAgents, RECORD_MAX_AGE_MS, serveRegistry, writeAgent } from '../scripts/registry.mjs'

test('separate sessions persist independently, survive registry-server restart, and retain stale records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-registry-test-'))
  const first = await serveRegistry(dir)
  const second = await serveRegistry(dir)
  let restarted
  const call = async (server, endpoint, body) => {
    const res = await fetch(`${server.address}/registry/${endpoint}`, { method: 'POST', body: JSON.stringify(body) })
    return { status: res.status, ...await res.json() }
  }
  // Written now: a relay start prunes records older than RECORD_MAX_AGE_MS.
  const now = Date.now()
  const agent = (id, sessionId) => ({
    id, name: id, threadId: `thread-${id}`, sessionId, updatedAt: now, status: 'interrupted',
    model: 'gpt-6.1-sol', effort: 'high', cwd: '/work', lastMessage: 'Dragon: \u2264 500 words \u2014 \u0433\u043e\u0442\u043e\u0432\u043e', activity: '',
    startedAt: 1, turnStartedAt: 1, turnEndedAt: now, tokens: 0, digest: [], outbox: [],
    sandbox: 'workspace-write', approvals: 'ask', currentTurnId: null, lastTurnId: null, lastTurnStatus: null, error: null,
  })
  const archived = { ...agent('a2', 'other-session'), name: 'archived', lastMessage: '0123456789'.repeat(10_000) }
  try {
    await Promise.all([
      call(first, 'write', { agent: agent('a1', 'old-session') }),
      call(second, 'write', { agent: archived }),
    ])
    assert.deepEqual(Object.keys(readAgents({ ids: ['a1', 'a2'] }, dir)).sort(), ['a1', 'a2'])
    first.server.closeAllConnections()
    await new Promise(resolve => first.server.close(resolve))
    restarted = await serveRegistry(dir)
    const recovered = await call(restarted, 'read', { sessionId: 'new-session', ids: ['a1'] })
    assert.equal(recovered.agents.a1.threadId, 'thread-a1')
    assert.equal(recovered.agents.a1.lastMessage, agent('a1', 'old-session').lastMessage)
    assert.equal(recovered.agents.a1.status, 'interrupted')
    assert.equal(recovered.agents.a2, undefined)
    assert.equal((await call(restarted, 'read', { ref: 'a2' })).agents.a2.threadId, 'thread-a2')
    assert.equal((await call(restarted, 'read', { ref: archived.name })).agents.a2.lastMessage, archived.lastMessage)
    writeAgent({ ...agent('a1', 'old-session'), updatedAt: 1, status: 'running' }, dir)
    assert.equal(readAgents({ ids: ['a1'] }, dir).a1.status, 'interrupted')
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a1.json', 'a2.json'])
    // A corrupt record cannot hide its intact neighbor.
    fs.writeFileSync(path.join(dir, 'broken.json'), '{')
    assert.equal(readAgents({ ids: ['a1'] }, dir).a1.threadId, 'thread-a1')
    assert.equal((await call(restarted, 'write', { agent: agent('../escape', 's') })).status, 400)
    assert.equal((await fetch(`${new URL(restarted.address).origin}/registry/read`, { method: 'POST', body: '{}' })).status, 404)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, 'a1.json')).mode & 0o777, 0o600)
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    }
  } finally {
    for (const server of [first.server, second.server, restarted?.server]) {
      if (!server?.listening) continue
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('registry answers while the main thread is blocked and under concurrent large writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-registry-test-'))
  const registry = await serveRegistry(dir)
  const agent = id => ({
    id, name: id, threadId: `t-${id}`, sessionId: 's', updatedAt: 10, status: 'running',
    model: 'm', effort: 'high', cwd: '/w', lastMessage: 'x'.repeat(500_000), activity: '',
    startedAt: 1, turnStartedAt: 1, turnEndedAt: 0, tokens: 0, digest: [], outbox: [],
    sandbox: 'workspace-write', approvals: 'ask', currentTurnId: null, lastTurnId: null, lastTurnStatus: null, error: null,
  })
  try {
    const post = (endpoint, body) => fetch(`${registry.address}/registry/${endpoint}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
    // A separate process asks while this thread is blocked, as the host does while the bridge sits in a synchronous stdout write.
    const client = spawn(process.execPath, ['-e', `
      const t = Date.now()
      fetch(process.argv[1] + '/registry/read', { method: 'POST', body: '{"sessionId":"s"}' }).then(r => r.text()).then(() => console.log(Date.now() - t))
    `, registry.address], { stdio: ['ignore', 'pipe', 'inherit'] })
    const closed = new Promise(resolve => client.once('close', resolve))
    let answered = ''
    client.stdout.on('data', chunk => { answered += chunk })
    await new Promise(resolve => setTimeout(resolve, 100))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
    await closed
    assert.ok(Number(answered) < 1000, `the client waited ${answered} ms for this blocked thread`)
    const writes = Array.from({ length: 10 }, (_, i) => post('write', { agent: agent(`a${i}`) }))
    assert.ok((await Promise.all(writes)).every(res => res.status === 200))
    const read = await (await post('read', { sessionId: 's' })).json()
    assert.equal(Object.keys(read.agents).length, 10)
  } finally {
    await new Promise(resolve => registry.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a relay start prunes records of jobs that run nothing and are older than 7 days; running, recent and unreadable ones stay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-registry-test-'))
  const now = Date.now()
  const old = now - RECORD_MAX_AGE_MS - 60_000
  const record = (id, updatedAt, extra = {}) => ({
    id, name: id, threadId: `t-${id}`, sessionId: 's', updatedAt, status: 'idle',
    model: 'm', effort: 'high', cwd: '/w', lastMessage: '', activity: '',
    startedAt: 1, turnStartedAt: 1, turnEndedAt: updatedAt, tokens: 0, digest: [], outbox: [],
    sandbox: 'workspace-write', approvals: 'ask', currentTurnId: null, lastTurnId: null, lastTurnStatus: null, error: null,
    ...extra,
  })
  // Files as an older write left them: mtime at the record's own time.
  const put = (name, text, mtime) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, text)
    fs.utimesSync(file, mtime / 1000, mtime / 1000)
  }
  const putRecord = (agent, mtime = agent.updatedAt) => put(`${agent.id}.json`, JSON.stringify(agent), mtime)
  let registry
  try {
    putRecord(record('stale', old))
    putRecord(record('stale_failed', old, { status: 'failed', error: 'x' }))
    putRecord(record('recent', now - 60_000))
    putRecord(record('old_running', old, { status: 'running', currentTurnId: 'turn-1' }))
    putRecord(record('old_starting', old, { status: 'starting' }))
    putRecord(record('old_retry', old, { status: 'failed', capacityRetryAt: old + 30_000 }))
    // A session's own write landing as the prune runs: renamed over the stale record after its first read.
    putRecord(record('raced', old))
    put('broken.json', '{', old)
    put('newer-format.json', JSON.stringify({ id: 'newer-format', version: 2 }), old)
    put('stale.json.0123.tmp', '{', old)
    put('fresh.json.4567.tmp', '{', now)
    put('crashed.json.lock', '', old)
    put('notes.txt', 'kept', old)

    registry = await serveRegistry(dir)
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      'broken.json', 'fresh.json.4567.tmp', 'newer-format.json', 'notes.txt',
      'old_retry.json', 'old_running.json', 'old_starting.json', 'recent.json',
    ])
    // A write that lands between the first read and the removal keeps the record: the pruner reads it again under its lock.
    putRecord(record('raced', old))
    const read = fs.readFileSync
    let raced = false
    fs.readFileSync = function (file, ...rest) {
      const text = read.call(this, file, ...rest)
      if (!raced && String(file) === path.join(dir, 'raced.json')) {
        raced = true
        writeAgent(record('raced', now, { status: 'running', currentTurnId: 'turn-2' }), dir)
      }
      return text
    }
    try {
      assert.deepEqual(pruneAgents(dir, now), [])
    } finally {
      fs.readFileSync = read
    }
    assert.equal(raced, true)
    assert.equal(readAgents({ ids: ['raced'] }, dir).raced.status, 'running')
    assert.ok(!fs.readdirSync(dir).some(name => name.endsWith('.lock')))
    fs.unlinkSync(path.join(dir, 'raced.json'))
    // A record whose lock a writer holds is left for the next relay start.
    putRecord(record('locked', old))
    fs.writeFileSync(path.join(dir, 'locked.json.lock'), '')
    assert.deepEqual(pruneAgents(dir, now), [])
    fs.unlinkSync(path.join(dir, 'locked.json.lock'))
    assert.deepEqual(pruneAgents(dir, now), ['locked.json'])
    // Pruning again removes nothing more, and a missing directory is no error.
    assert.deepEqual(pruneAgents(dir, now), [])
    assert.deepEqual(pruneAgents(path.join(dir, 'missing'), now), [])
    // Once the age passes, the recent record goes too.
    assert.deepEqual(pruneAgents(dir, now + RECORD_MAX_AGE_MS), ['recent.json'])
  } finally {
    if (registry) await new Promise(resolve => registry.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("Claude Code's address of a server says localhost only where a proxy is set and NO_PROXY exempts localhost alone", () => {
  const address = 'http://127.0.0.1:5000/s3cret'
  const proxy = { HTTP_PROXY: 'http://127.0.0.1:3128' }
  assert.equal(claudeAddress(address, { ...proxy, NO_PROXY: 'localhost' }), 'http://localhost:5000/s3cret')
  assert.equal(claudeAddress(address, { http_proxy: proxy.HTTP_PROXY, no_proxy: 'localhost' }), 'http://localhost:5000/s3cret')
  for (const env of [{}, { NO_PROXY: 'localhost' }, { ...proxy, NO_PROXY: 'localhost,127.0.0.1' }, proxy]) assert.equal(claudeAddress(address, env), address)
})
