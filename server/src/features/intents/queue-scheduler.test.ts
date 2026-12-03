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

  it('schedules the next round 60s after start', async () => {
    const {
      runDeterministicSchedulingRound,
      setQueueSchedulerRoundMsForTests,
      setSchedulingAgentRoundRunnerForTests,
      startQueueSchedulingLoop,
    } = await import('./queue-scheduler.js')
    const { getSchedulerNextRoundAt } = await import('./queue-scheduler-state.js')
    setQueueSchedulerRoundMsForTests(60_000)
    const runner = vi.fn(async () => runDeterministicSchedulingRound(ws))
    setSchedulingAgentRoundRunnerForTests(runner)
    startQueueSchedulingLoop(ws)
    await vi.runOnlyPendingTimersAsync()
    expect(runner).toHaveBeenCalledTimes(1)
    const next = getSchedulerNextRoundAt(ws)
    expect(next).not.toBeNull()
    if (next !== null) {
      expect(next - Date.now()).toBeGreaterThanOrEqual(59_000)
    }
  })
})
