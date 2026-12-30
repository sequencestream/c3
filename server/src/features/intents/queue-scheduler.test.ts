import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { getDb, resetDbForTests } from '../../kernel/infra/db.js'
import { resetQueueStoreForTests, setQueueControl } from './queue-store.js'
import { QueueSchedulerSession } from './queue-scheduler.js'
import type { SchedulingTurn } from './queue-scheduler-session.js'
import {
  claimSchedulingRound,
  openSchedulingRound,
  restoreScheduler,
  schedulingHistory,
} from './queue-scheduler-store.js'
import type { SchedulingPlan, SchedulingSnapshot } from './queue-scheduler-tools.js'

vi.mock('../../state.js', () => ({ workspaceNameFor: (path: string) => path }))
vi.mock('./queue-scheduler-session.js', () => ({ runSchedulingAgentRound: vi.fn() }))
let interval = 60_000
vi.mock('../../kernel/config/index.js', () => ({ getQueueSchedulerRoundMs: () => interval }))

const ws = 'c3'
const control = (state: 'running' | 'paused' | 'idle') =>
  setQueueControl(ws, { state, forceSkipped: [], startedAt: 1 })
const inspect = vi.fn<() => SchedulingSnapshot>()
const dispatch = vi.fn(() => ['launch A'])
const agent = vi.fn<(turn: SchedulingTurn) => Promise<SchedulingPlan | null>>()
const create = () => new QueueSchedulerSession(ws, { inspect, dispatch, publish: vi.fn() }, agent)
let session: QueueSchedulerSession
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const plan = { mergeIntentId: null, waitMs: null, reason: 'waiting' }
const snapshot: SchedulingSnapshot = {
  tracked: true,
  actions: [{ kind: 'launch', intentId: 'a', title: 'A' }],
  mergeIntentId: null,
  recoverMerge: false,
  intervalSeconds: 60,
  nextRetryInSeconds: null,
  blocked: [],
}
const sync = () => session.sync('running', true)
const last = () => session.view?.rounds[0]
const oldPath = process.env.C3_DB_PATH
beforeEach(() => {
  vi.useFakeTimers()
  process.env.C3_DB_PATH = ':memory:'
  resetDbForTests()
  resetQueueStoreForTests()
  interval = 60_000
  inspect.mockReset().mockReturnValue(snapshot)
  dispatch.mockClear()
  agent.mockReset().mockImplementation(async (t) => {
    t.bind('agent-id')
    return plan
  })
  expect(control('running')).toBe(true)
  session = create()
})
afterEach(() => {
  session.dispose()
  vi.useRealTimers()
  resetDbForTests()
  resetQueueStoreForTests()
  if (oldPath) process.env.C3_DB_PATH = oldPath
  else delete process.env.C3_DB_PATH
})

describe('durable queue scheduler', () => {
  it('runs immediately and resumes the same binding across 100 wakes', async () => {
    sync()
    const id = session.view?.id
    await advance(99 * 60_000)
    expect(agent).toHaveBeenCalledTimes(100)
    expect(
      agent.mock.calls
        .slice(1)
        .every(([t]) => t.schedulerId === id && t.round.agentSessionId === 'agent-id'),
    ).toBe(true)
    expect(last()?.roundNo).toBe(100)
    expect(session.view?.phase).toBe('sleeping')
    expect(schedulingHistory(id!, 100)).toHaveLength(100)
  })
  it('respects the delay from the end of the turn and coalesces attempts while busy', async () => {
    let finish!: () => void
    agent.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        finish = r
      })
      return plan
    })
    sync()
    await advance()
    sync()
    session.noteQualifiedStop()
    expect(session.checkNow()).toBe(false)
    await advance(120_000)
    expect(agent).toHaveBeenCalledTimes(1)
    finish()
    await advance()
    expect(last()?.nextCheckAt).toBe(Date.now() + 60_000)
  })
  it('restores a sleeping deadline and the binding even after configuration changes', async () => {
    interval = 3_600_000
    sync()
    await advance()
    const id = session.view?.id
    const at = last()?.nextCheckAt
    session.dispose()
    resetQueueStoreForTests()
    session = create()
    interval = 60_000
    await advance(60_000)
    sync()
    expect(last()?.nextCheckAt).toBe(at)
    await advance(3_539_999)
    expect(agent).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(agent.mock.calls[1]?.[0].schedulerId).toBe(id)
    expect(agent.mock.calls[1]?.[0].round.agentSessionId).toBe('agent-id')
    expect(last()?.nextCheckAt).toBe(Date.now() + interval)
  })
  it('limits sleep to the workspace interval and keeps the binding across local checks', async () => {
    agent.mockImplementationOnce(async (t) => {
      t.bind('kept')
      return { ...plan, waitMs: 3_600_000 }
    })
    sync()
    await advance()
    expect(last()?.nextCheckAt).toBe(Date.now() + 60_000)
    inspect.mockReturnValueOnce({ ...snapshot, actions: [] })
    await advance(60_000)
    expect(last()).toMatchObject({ outcome: 'local', agentSessionId: 'kept' })
    agent.mockResolvedValueOnce(plan)
    await advance(60_000)
    expect(agent.mock.calls[1]?.[0].round.agentSessionId).toBe('kept')
  })

  it('honors a shorter sleep requested by the agent', async () => {
    agent.mockResolvedValueOnce({ ...plan, waitMs: 40_000 })
    sync()
    await advance()
    expect(last()?.nextCheckAt).toBe(Date.now() + 40_000)
    await advance(40_000)
    expect(last()?.roundNo).toBe(2)
  })
  it('persists the first qualified stop and never pushes the deadline back', async () => {
    sync()
    await advance(2_000)
    session.noteQualifiedStop()
    session.dispose()
    session = create()
    sync()
    await advance(20_000)
    session.noteQualifiedStop()
    await advance(9_999)
    expect(agent).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(last()?.trigger).toBe('early')
    await advance(50_000)
    session.noteQualifiedStop()
    await advance(10_000)
    expect(last()?.trigger).toBe('deadline')
  })
  it('does not call a model while blocked and stays dormant after drain', async () => {
    inspect.mockReturnValueOnce({ ...snapshot, actions: [] })
    sync()
    await advance()
    expect(last()?.outcome).toBe('local')
    expect(dispatch).not.toHaveBeenCalled()
    session.sync('running', false)
    await advance(600_000)
    expect(agent).not.toHaveBeenCalled()
    expect(session.view?.phase).toBe('standby')
    expect(last()?.nextCheckAt).toBeNull()
    sync()
    await advance()
    expect(last()?.trigger).toBe('queued')
  })
  it('keeps the identity on pause and rejects stale plans when resumed', async () => {
    let release!: () => void
    agent.mockImplementationOnce(async (t) => {
      t.bind('before-pause')
      await new Promise<void>((r) => {
        release = r
      })
      t.bind('stale')
      return { ...plan, mergeIntentId: 'stale' }
    })
    sync()
    await advance()
    const id = session.view?.id
    control('paused')
    session.pause()
    expect(agent.mock.calls[0]![0].signal.aborted).toBe(true)
    expect(session.checkNow()).toBe(false)
    control('running')
    sync()
    release()
    await advance()
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith(null)
    expect(session.view?.id).toBe(id)
    expect(last()?.trigger).toBe('resume')
    expect(session.view?.rounds[1]).toMatchObject({
      outcome: 'interrupted',
      agentSessionId: 'before-pause',
    })
  })
  it('manual checks keep the current binding and rebuild explicitly detaches it', async () => {
    sync()
    await advance()
    agent.mockResolvedValue(plan)
    session.checkNow()
    await advance()
    expect(last()).toMatchObject({ trigger: 'manual', agentSessionId: 'agent-id' })
    expect(session.checkNow(true)).toBe(true)
    expect(session.checkNow()).toBe(false)
    await advance()
    expect(last()).toMatchObject({ trigger: 'rebuild', agentSessionId: null })
  })
  it('stops waiting and starts a distinct session after explicit stop', async () => {
    sync()
    await advance()
    const id = session.view?.id
    control('idle')
    session.stop()
    await advance(90_000)
    expect(dispatch).toHaveBeenCalledTimes(1)
    control('running')
    sync()
    await advance()
    expect(session.view?.id).not.toBe(id)
    expect(last()?.roundNo).toBe(1)
  })
  it('recovers an abandoned claim without replaying it', async () => {
    const id = restoreScheduler(ws)
    openSchedulingRound(ws, id, 1, 'start', null)
    expect(claimSchedulingRound(id, 1)).toBe(true)
    expect(claimSchedulingRound(id, 1)).toBe(false)
    expect(() => openSchedulingRound(ws, id, 2, 'manual', null)).toThrow()
    sync()
    await advance()
    expect(schedulingHistory(id)[1]?.outcome).toBe('interrupted')
    expect(last()?.trigger).toBe('recovery')
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('does not merge on fallback and does not redispatch after a thrown action', async () => {
    agent.mockResolvedValueOnce(null)
    sync()
    await advance()
    expect(last()?.outcome).toBe('fallback')
    expect(dispatch).toHaveBeenCalledWith(null)
    dispatch.mockImplementationOnce(() => {
      throw new Error('launch failed')
    })
    await advance(60_000)
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(last()?.outcome).toBe('failed')
  })
  it('does not fall back to dispatch when the driver swallows a binding failure', async () => {
    getDb()!.exec(
      "CREATE TRIGGER reject_binding BEFORE UPDATE OF agent_session_id ON queue_scheduler_round WHEN new.agent_session_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'test'); END;",
    )
    agent.mockImplementationOnce(async (t) => {
      try {
        t.bind('unpersisted')
      } catch {
        return null
      }
      return plan
    })
    sync()
    await advance()
    expect(last()?.outcome).toBe('failed')
    expect(dispatch).not.toHaveBeenCalled()
  })
  it('refuses to dispatch when a claim cannot be persisted', async () => {
    getDb()!.exec(
      "CREATE TRIGGER reject_claim BEFORE UPDATE OF claimed_at ON queue_scheduler_round BEGIN SELECT RAISE(ABORT,'test'); END;",
    )
    sync()
    await advance()
    expect(dispatch).not.toHaveBeenCalled()
    expect(last()?.outcome).toBe('failed')
  })
  it('migrates older queue controls without losing their start time or skips', async () => {
    getDb()!.exec(
      "DROP TABLE queue_workspace_state; CREATE TABLE queue_workspace_state (workspace_name TEXT PRIMARY KEY,state TEXT NOT NULL,started_at INTEGER,force_skipped TEXT NOT NULL,updated_at INTEGER NOT NULL);INSERT INTO queue_workspace_state VALUES ('c3','running',42,'[123]',55)",
    )
    resetQueueStoreForTests()
    sync()
    await advance()
    expect(getDb()!.get('SELECT * FROM queue_workspace_state')).toMatchObject({
      scheduler_id: session.view?.id,
      started_at: 42,
      force_skipped: '[123]',
    })
  })
})
