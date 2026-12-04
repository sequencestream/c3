import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

vi.mock('./store.js', () => ({
  listIntents: vi.fn(() => [
    { id: 'i1', automate: true, status: 'todo', title: 't', reviewStatus: null, prs: [] },
  ]),
  getIntent: vi.fn(),
  isStoreAvailable: vi.fn(() => true),
}))

vi.mock('./queue-store.js', () => ({
  getQueueControl: vi.fn(() => ({ state: 'running', startedAt: 1, forceSkipped: [] })),
  appendQueueDecisions: vi.fn(() => true),
  getQueueIntentMetaById: vi.fn(() => ({})),
}))

const roundMsByWorkspace = new Map<string, number>()

vi.mock('../../kernel/config/index.js', () => ({
  getQueueAutoMergeEnabled: vi.fn(() => false),
  getQueueSchedulerRoundMs: vi.fn((workspacePath: string) => {
    return roundMsByWorkspace.get(workspacePath) ?? 60_000
  }),
}))

vi.mock('./workflow.js', () => ({
  getQueueDetail: vi.fn(() => ({ items: [] })),
  runQueueSchedulingDispatchPass: vi.fn(async () => []),
  runQueueSchedulingMerge: vi.fn(async () => ({ ok: true, detail: 'ok' })),
}))

const ws = '/proj/scheduler-test'
const wsA = '/proj/scheduler-a'
const wsB = '/proj/scheduler-b'

describe('queue scheduler round', () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    roundMsByWorkspace.clear()
    const m = await import('./queue-scheduler.js')
    m.resetQueueSchedulingForTests()
  })
  afterEach(async () => {
    vi.useRealTimers()
    const m = await import('./queue-scheduler.js')
    m.resetQueueSchedulingForTests()
  })

  it('sets a scheduling session id during a deterministic round', async () => {
    const { runDeterministicSchedulingRound } = await import('./queue-scheduler.js')
    const { getSchedulingSessionId } = await import('./queue-scheduler-state.js')
    await runDeterministicSchedulingRound(ws)
    expect(getSchedulingSessionId(ws)?.startsWith('queue-scheduler-')).toBe(true)
  })

  it('ensureQueueSchedulingLoop restarts after a drained queue stopped the loop', async () => {
    const store = await import('./store.js')
    vi.mocked(store.listIntents).mockReturnValue([])
    const {
      ensureQueueSchedulingLoop,
      setSchedulingAgentRoundRunnerForTests,
      runDeterministicSchedulingRound,
    } = await import('./queue-scheduler.js')
    const runner = vi.fn(async () => runDeterministicSchedulingRound(ws))
    setSchedulingAgentRoundRunnerForTests(runner)
    ensureQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).not.toHaveBeenCalled()

    vi.mocked(store.listIntents).mockReturnValue([
      { id: 'i1', automate: true, status: 'todo', title: 't', reviewStatus: null, prs: [] },
    ] as never)
    ensureQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('schedules the next round 60s after the previous round ends', async () => {
    const {
      setQueueSchedulerRoundMsForTests,
      setSchedulingAgentRoundRunnerForTests,
      startQueueSchedulingLoop,
    } = await import('./queue-scheduler.js')
    const { getSchedulerNextRoundAt } = await import('./queue-scheduler-state.js')
    setQueueSchedulerRoundMsForTests(60_000)
    let roundEndedAt = 0
    const runner = vi.fn(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
      roundEndedAt = Date.now()
    })
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(runner).toHaveBeenCalledTimes(1)
    const next = getSchedulerNextRoundAt(ws)
    expect(next).not.toBeNull()
    if (next !== null) {
      expect(next - roundEndedAt).toBeGreaterThanOrEqual(59_000)
    }
  })

  it('does not overlap two scheduling rounds', async () => {
    const { setSchedulingAgentRoundRunnerForTests, startQueueSchedulingLoop } =
      await import('./queue-scheduler.js')
    let release: (() => void) | undefined
    const blocked = new Promise<void>((r) => {
      release = r
    })
    const runner = vi.fn(async () => {
      await blocked
    })
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)
    release?.()
    await vi.advanceTimersByTimeAsync(0)
  })

  it('schedules 30s after the first qualified stop when regular interval has more time left', async () => {
    const {
      setQueueSchedulerRoundMsForTests,
      setQueueSchedulerEarlyAfterStopMsForTests,
      setSchedulingAgentRoundRunnerForTests,
      startQueueSchedulingLoop,
      noteQualifiedQueueSessionStop,
    } = await import('./queue-scheduler.js')
    const { getSchedulerNextRoundAt } = await import('./queue-scheduler-state.js')
    setQueueSchedulerRoundMsForTests(60_000)
    setQueueSchedulerEarlyAfterStopMsForTests(30_000)
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)

    const base = Date.now()
    noteQualifiedQueueSessionStop(ws)
    expect(getSchedulerNextRoundAt(ws)).toBe(base + 30_000)

    await vi.advanceTimersByTimeAsync(29_000)
    expect(runner).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runner).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(runner).toHaveBeenCalledTimes(2)
  })

  it('ignores a second qualified stop for the early anchor', async () => {
    const {
      setQueueSchedulerRoundMsForTests,
      setSchedulingAgentRoundRunnerForTests,
      startQueueSchedulingLoop,
      noteQualifiedQueueSessionStop,
    } = await import('./queue-scheduler.js')
    const { getSchedulerNextRoundAt } = await import('./queue-scheduler-state.js')
    setQueueSchedulerRoundMsForTests(60_000)
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()

    const firstAt = Date.now()
    noteQualifiedQueueSessionStop(ws)
    expect(getSchedulerNextRoundAt(ws)).toBe(firstAt + 30_000)
    await vi.advanceTimersByTimeAsync(20_000)
    noteQualifiedQueueSessionStop(ws)
    expect(getSchedulerNextRoundAt(ws)).toBe(firstAt + 30_000)
  })

  it('keeps the regular deadline when it is sooner than 30s after stop', async () => {
    const {
      setQueueSchedulerRoundMsForTests,
      setSchedulingAgentRoundRunnerForTests,
      startQueueSchedulingLoop,
      noteQualifiedQueueSessionStop,
    } = await import('./queue-scheduler.js')
    setQueueSchedulerRoundMsForTests(60_000)
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    await vi.advanceTimersByTimeAsync(50_000)

    noteQualifiedQueueSessionStop(ws)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(runner).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(runner).toHaveBeenCalledTimes(2)
  })

  it('does not early-schedule without an active inter-round wait', async () => {
    const { noteQualifiedQueueSessionStop } = await import('./queue-scheduler.js')
    const { getSchedulerNextRoundAt } = await import('./queue-scheduler-state.js')
    expect(getSchedulerNextRoundAt(ws)).toBeNull()
    noteQualifiedQueueSessionStop(ws)
    expect(getSchedulerNextRoundAt(ws)).toBeNull()
  })

  it('drops a stop anchor when the queue scheduling loop stops', async () => {
    const {
      setQueueSchedulerRoundMsForTests,
      setSchedulingAgentRoundRunnerForTests,
      startQueueSchedulingLoop,
      stopQueueSchedulingLoop,
      noteQualifiedQueueSessionStop,
    } = await import('./queue-scheduler.js')
    setQueueSchedulerRoundMsForTests(60_000)
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    noteQualifiedQueueSessionStop(ws)
    stopQueueSchedulingLoop(ws)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(runner).toHaveBeenCalledTimes(1)

    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(runner).toHaveBeenCalledTimes(2)
  })

  it('runs the first round immediately for each workspace', async () => {
    roundMsByWorkspace.set(wsA, 600_000)
    roundMsByWorkspace.set(wsB, 60_000)
    const { setSchedulingAgentRoundRunnerForTests, startQueueSchedulingLoop } =
      await import('./queue-scheduler.js')
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(wsA)
    startQueueSchedulingLoop(wsB)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(2)
  })

  it('waits the configured interval before the next round (1 minute workspace)', async () => {
    roundMsByWorkspace.set(wsB, 60_000)
    const { setSchedulingAgentRoundRunnerForTests, startQueueSchedulingLoop } =
      await import('./queue-scheduler.js')
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(wsB)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)
    runner.mockClear()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(runner).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('waits the configured interval before the next round (10 minute workspace)', async () => {
    roundMsByWorkspace.set(wsA, 600_000)
    const { setSchedulingAgentRoundRunnerForTests, startQueueSchedulingLoop } =
      await import('./queue-scheduler.js')
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(wsA)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)
    runner.mockClear()
    await vi.advanceTimersByTimeAsync(599_000)
    expect(runner).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('does not reschedule an in-flight countdown when the interval changes', async () => {
    roundMsByWorkspace.set(ws, 600_000)
    const { setSchedulingAgentRoundRunnerForTests, startQueueSchedulingLoop } =
      await import('./queue-scheduler.js')
    const { getSchedulerNextRoundAt } = await import('./queue-scheduler-state.js')
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)
    const firstDeadline = getSchedulerNextRoundAt(ws)
    expect(firstDeadline).not.toBeNull()
    await vi.advanceTimersByTimeAsync(120_000)
    roundMsByWorkspace.set(ws, 300_000)
    const stillFirstDeadline = getSchedulerNextRoundAt(ws)
    expect(stillFirstDeadline).toBe(firstDeadline)
    const remaining = (stillFirstDeadline ?? 0) - Date.now()
    expect(remaining).toBeGreaterThanOrEqual(478_000)
    await vi.advanceTimersByTimeAsync(remaining)
    expect(runner).toHaveBeenCalledTimes(2)
    runner.mockClear()
    await vi.advanceTimersByTimeAsync(299_000)
    expect(runner).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runner).toHaveBeenCalledTimes(1)
    const afterSecond = getSchedulerNextRoundAt(ws)
    expect(afterSecond).not.toBeNull()
    if (afterSecond !== null) {
      expect(afterSecond - Date.now()).toBeGreaterThanOrEqual(299_000)
    }
  })

  it('does not start a scheduling round when nothing is tracked', async () => {
    const store = await import('./store.js')
    const { setSchedulingAgentRoundRunnerForTests, startQueueSchedulingLoop } =
      await import('./queue-scheduler.js')
    const { getSchedulingSessionId } = await import('./queue-scheduler-state.js')
    vi.mocked(store.listIntents).mockReturnValue([
      { id: 'i1', automate: true, status: 'done', title: 't', reviewStatus: null, prs: [] },
    ] as never)
    const runner = vi.fn(async () => undefined)
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).not.toHaveBeenCalled()
    expect(getSchedulingSessionId(ws)).toBeNull()
  })
})
