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

vi.mock('../../kernel/config/index.js', () => ({
  getQueueAutoMergeEnabled: vi.fn(() => false),
}))

vi.mock('./workflow.js', () => ({
  getQueueDetail: vi.fn(() => ({ items: [] })),
  runQueueSchedulingDispatchPass: vi.fn(async () => []),
  runQueueSchedulingMerge: vi.fn(async () => ({ ok: true, detail: 'ok' })),
}))

const ws = '/proj/scheduler-test'

describe('queue scheduler round', () => {
  beforeEach(async () => {
    vi.useFakeTimers()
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
