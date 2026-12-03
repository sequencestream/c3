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
