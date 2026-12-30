#!/usr/bin/env node
// Opt-in, billable: three real scheduling turns and a process restart.
// Usage: pnpm build && node scripts/e2e/e2e-queue-scheduler-session-test.mjs --live
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { startIsolatedServer } from './isolated-server.mjs'
import { probeDbPath } from './settings-guard.mjs'

if (!process.argv.includes('--live')) {
  console.log('SKIP: use --live to run the configured tool agent (billable)')
  process.exit(0)
}
const withWork = process.argv.includes('--with-work')
const workAgentId = withWork && process.env.C3_E2E_WORK_AGENT_ID
const overdue = process.argv.includes('--overdue')
assert.ok(!overdue || withWork, '--overdue requires --with-work for unattended dispatch')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'c3-scheduler-live-')))
const workspace = mkdtempSync(join(dir, 'workspace-'))
const workspaceName = basename(workspace)
const stateDir = join(dir, 'state')
let service, ws, frames, db, intentId
const held = new Set()
const log = (...args) => console.log('[live]', new Date().toISOString(), ...args)
const send = (type, fields = {}) => ws.send(JSON.stringify({ type, workspaceName, ...fields }))
async function read(type, predicate = () => true, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const error = frames.find((m) => m.type === 'error')
    if (error) throw new Error('WS error ' + error.error.code)
    const i = frames.findIndex((m) => m.type === type && predicate(m))
    if (i >= 0) return frames.splice(i, 1)[0]
    if (ws.readyState === WebSocket.CLOSED) throw new Error('disconnected')
    await delay(50)
  }
  throw new Error('Timed out waiting for ' + type)
}
async function start(missedDeadline) {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  socket.close()
  await once(socket, 'close')
  const boot = Date.now()
  service = await startIsolatedServer({ stateDir, port })
  db = new DatabaseSync(service.dbPath, { readOnly: true })
  if (missedDeadline) {
    // Observe only SQLite until recovery has begun. No WS or user action
    // should be needed to start an overdue round.
    const query = db.prepare(
      'SELECT started_at FROM queue_scheduler_round WHERE scheduler_id=? AND round_no=3',
    )
    let row
    do {
      row = query.get(missedDeadline.scheduler_id)
      if (row) break
      await delay(50)
    } while (Date.now() - boot < 10_000)
    assert.ok(row && row.started_at >= boot, 'overdue round not started before WS connection')
    log('recovered without client, ms from process launch', row.started_at - boot)
  }
  assert.equal(realpathSync(await probeDbPath(service.wsUrl)), realpathSync(service.dbPath))
  frames = []
  ws = new WebSocket(service.wsUrl)
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data)
    if (msg.type === 'queue_detail') {
      if (msg.detail.workspaceName !== workspaceName) return
      const view = msg.detail.scheduler
      const n = view?.rounds[0]?.roundNo
      // The snapshot already contains a real candidate. Withhold it before
      // dispatch to isolate the scheduler from dev runs and their early wakes.
      if (view?.phase === 'checking' && n && !held.has(n)) {
        held.add(n)
        log('checking', n, 'pid', service.server.pid)
        if (!withWork || n !== 3) send('queue_control', { action: 'force_skip', intentId })
      }
    }
    if (
      [
        'error',
        'ready',
        'workspaces',
        'workspace_setting',
        'create_intent_result',
        'queue_detail',
        'scheduler_transcript',
      ].includes(msg.type)
    )
      frames.push(msg)
  }
  await read('ready')
  log('server ready', service.server.pid, 'workspace', workspaceName)
}
async function stop() {
  db?.close()
  db = null
  ws?.close()
  const child = service?.server
  if (child && child.exitCode === null && child.signalCode === null) {
    const done = once(child, 'exit')
    child.kill('SIGTERM')
    await done
  }
  service = null
}
async function seed() {
  send('add_workspace', { name: workspaceName, path: workspace })
  await read('workspaces', (m) => m.workspaces.some((w) => w.name === workspaceName))
  send('save_workspace_setting', {
    config: {
      gitBranchMode: 'current-branch',
      defaultMainBranch: 'main',
      sddEnabled: false,
      queueSchedulerIntervalMinutes: 1,
      ...(withWork ? { defaultMode: { claude: 'acceptEdits' } } : {}),
      ...(workAgentId ? { workAgentId } : {}),
    },
  })
  const settings = await read(
    'workspace_setting',
    (m) => m.workspaceName === workspaceName && m.config.gitBranchMode === 'current-branch',
  )
  if (workAgentId) assert.equal(settings.config.workAgentId, workAgentId)
  send('create_intent')
  intentId = (await read('create_intent_result')).intent.id
  send('update_intent_content', {
    intentId,
    content: '在当前测试仓库根目录创建一个仅含 hello 的 hello.txt。只需完成这一个文件。',
  })
  send('update_intent_status', { intentId, status: 'todo' })
  send('set_intent_spec_mode', { intentId, mode: 'fast' })
  send('set_intent_automate', { intentId, automate: true })
  send('start_workflow')
}
async function verifyJob() {
  send('queue_control', { action: 'pause' })
  await read('queue_detail', (m) => m.detail.state === 'paused')
  const deadline = Date.now() + 180_000
  const job = db.prepare(`SELECT i.vendor, i.exit_code, s.agent_id
    FROM intent_sessions i LEFT JOIN session_metadata s
      ON s.workspace_name=? AND s.vendor=i.vendor AND s.vendor_session_id=i.session_id
    WHERE i.intent_id=? ORDER BY i.id DESC LIMIT 1`)
  let status, worker
  do {
    status = db.prepare('SELECT status FROM intents WHERE id=?').get(intentId)?.status
    worker = job.get(workspaceName, intentId)
    if (status === 'done' || worker?.exit_code === 'failure' || worker?.exit_code === 'cancelled')
      break
    await delay(500)
  } while (Date.now() < deadline)
  log('job', worker?.vendor, worker?.exit_code, status)
  assert.equal(status, 'done')
  assert.equal(worker?.exit_code, 'success')
  if (workAgentId) assert.equal(worker.agent_id, workAgentId)
  assert.equal(readFileSync(join(workspace, 'hello.txt'), 'utf8').trim(), 'hello')
}
async function verify() {
  let previous
  for (let n = 1; n <= 3; n++) {
    const m = await read(
      'queue_detail',
      (m) =>
        m.detail.scheduler?.rounds[0]?.roundNo === n &&
        m.detail.scheduler.rounds[0].finishedAt !== null,
      180_000,
    )
    const { scheduler, nextSchedulerRoundAt } = m.detail
    const r = scheduler.rounds[0]
    const row = db
      .prepare(
        `SELECT q.scheduler_id,q.agent_session_id,q.claimed_at,q.finished_at,q.next_check_at,
       s.vendor,s.vendor_session_id,s.last_modified FROM queue_scheduler_round q
       LEFT JOIN session_metadata s ON s.c3_id=q.agent_session_id AND s.workspace_name=q.workspace_name
       WHERE q.workspace_name=? AND q.scheduler_id=? AND q.round_no=?`,
      )
      .get(workspaceName, scheduler.id, n)
    log(
      'result',
      n,
      r.trigger,
      r.outcome,
      'scheduler',
      row.scheduler_id,
      'native',
      row.vendor,
      row.vendor_session_id,
      'sleepMs',
      r.nextCheckAt - r.finishedAt,
      'wakeLagMs',
      previous ? r.startedAt - previous.next_check_at : null,
    )
    send('get_scheduler_transcript')
    const transcript = await read('scheduler_transcript')
    const calls = transcript.items.filter((i) => i.kind === 'tool_use')
    log(
      'transcript',
      n,
      'items',
      transcript.items.length,
      'calls',
      calls.map((c) => c.toolName.split('__').at(-1)).join(','),
    )
    if (row.vendor === 'claude')
      for (const name of ['get_queue_state', 'submit_scheduling_plan', 'sleep_until_next_check']) {
        assert.ok(calls.filter((c) => c.toolName.split('__').at(-1) === name).length >= n, name)
      }
    assert.equal(r.outcome, 'agent')
    assert.equal(scheduler.phase, 'sleeping')
    assert.equal(r.trigger, n === 1 ? 'start' : 'deadline')
    assert.equal(row.finished_at, r.finishedAt)
    assert.equal(row.next_check_at, nextSchedulerRoundAt)
    assert.equal(r.nextCheckAt, nextSchedulerRoundAt)
    assert.ok(row.claimed_at >= r.startedAt && row.claimed_at <= r.finishedAt)
    assert.ok(row.vendor_session_id && row.agent_session_id === r.agentSessionId)
    assert.equal(transcript.sessionId, row.agent_session_id)
    assert.equal(r.nextCheckAt - r.finishedAt, 60_000)
    if (withWork && n === 3) assert.match(r.summary ?? '', /^launch\b/)
    else assert.equal(m.detail.items.find((i) => i.intentId === intentId)?.forceSkipped, true)
    if (previous) {
      assert.equal(row.scheduler_id, previous.scheduler_id)
      assert.equal(row.agent_session_id, previous.agent_session_id)
      assert.equal(row.vendor_session_id, previous.vendor_session_id)
      assert.equal(row.vendor, previous.vendor)
      assert.ok(row.last_modified > previous.last_modified)
      assert.ok(r.startedAt >= previous.next_check_at - 2)
      if (!overdue || n !== 3) assert.ok(r.startedAt < previous.next_check_at + 5000)
    }
    previous = row
    if (n === 3) break
    send('queue_control', { action: 'unskip', intentId })
    await read(
      'queue_detail',
      (m) =>
        m.detail.scheduler?.phase === 'sleeping' &&
        m.detail.scheduler.rounds[0]?.roundNo === n &&
        m.detail.items.some((i) => i.intentId === intentId && !i.forceSkipped),
    )
    if (n === 2) {
      const pid = service.server.pid
      await delay(2500)
      await stop()
      if (overdue) {
        await delay(Math.max(0, row.next_check_at + 3000 - Date.now()))
        assert.ok(Date.now() > row.next_check_at)
      }
      await start(overdue ? row : undefined)
      assert.notEqual(service.server.pid, pid)
      send('get_queue_detail')
      if (overdue) continue
      const restored = (await read('queue_detail', (m) => m.detail.scheduler?.phase === 'sleeping'))
        .detail
      assert.equal(restored.scheduler.id, row.scheduler_id)
      assert.equal(restored.schedulingSessionId, row.agent_session_id)
      assert.equal(restored.nextSchedulerRoundAt, row.next_check_at)
      log('recovered same deadline, remainingMs', row.next_check_at - Date.now())
    }
  }
  if (withWork) await verifyJob()
  send('stop_workflow')
  await read('queue_detail', (m) => m.detail.state === 'idle' && !m.detail.scheduler)
}
try {
  const git = (...args) => execFileSync('git', args, { cwd: workspace })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'live@c3')
  git('config', 'user.name', 'c3 test')
  git('commit', '--allow-empty', '-qm', 'init')
  if (withWork) {
    const origin = join(dir, 'origin.git')
    git('init', '-q', '--bare', '--initial-branch=main', origin)
    git('remote', 'add', 'origin', origin)
    git('push', '-qu', 'origin', 'main')
  }
  await start()
  await seed()
  await verify()
  console.log('RESULT: PASS')
} finally {
  await stop()
  rmSync(dir, { recursive: true, force: true })
}
