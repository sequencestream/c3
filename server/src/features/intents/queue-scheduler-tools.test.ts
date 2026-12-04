import { describe, expect, it, vi, beforeEach } from 'vitest'
import { buildQueueSchedulerTools } from './queue-scheduler-tools.js'

const ws = '/proj/sched-tools'

vi.mock('../../state.js', () => ({
  resolveWorkspaceRoot: (ref: string) => {
    if (ref === ws || ref === 'sched-tools') return ws
    return null
  },
}))

vi.mock('../../kernel/config/index.js', () => ({
  getQueueAutoMergeEnabled: vi.fn(() => false),
  getQueueSchedulerRoundMs: vi.fn(() => 60_000),
}))

vi.mock('./store.js', () => ({
  listIntents: vi.fn(() => []),
  getIntent: vi.fn(),
}))

vi.mock('./queue-store.js', () => ({
  getQueueIntentMetaById: vi.fn(() => ({})),
  appendQueueDecisions: vi.fn(() => true),
}))

vi.mock('./merge-authority.js', () => ({
  mergeAuthorized: vi.fn(() => true),
  mergeRecoveryPending: vi.fn(() => false),
}))

vi.mock('./workflow.js', () => ({
  getQueueDetail: vi.fn(() => ({})),
  runQueueSchedulingDispatchPass: vi.fn(async () => []),
  runQueueSchedulingMerge: vi.fn(async () => ({ ok: true, detail: 'merged', outcome: 'merged' })),
}))

describe('queue-scheduler-tools — run_dispatch_pass', () => {
  it('reports zero dispatches when the kernel pass returns no actions', async () => {
    const workflow = await import('./workflow.js')
    vi.mocked(workflow.runQueueSchedulingDispatchPass).mockResolvedValue([])
    const tool = buildQueueSchedulerTools({
      workspacePath: ws,
      sessionId: 's',
      tickId: 't',
    }).find((x) => x.name === 'run_dispatch_pass')!
    const out = await tool.handler({})
    const body = JSON.parse(out.content[0]!.text) as { accepted: boolean; dispatched: unknown[] }
    expect(body.accepted).toBe(true)
    expect(body.dispatched).toEqual([])
  })
})

describe('queue-scheduler-tools — merge_intent_prs', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    const cfg = await import('../../kernel/config/index.js')
    vi.mocked(cfg.getQueueAutoMergeEnabled).mockReturnValue(false)
  })

  it('rejects when workspace auto-merge is off', async () => {
    const tool = buildQueueSchedulerTools({
      workspacePath: ws,
      sessionId: 's',
      tickId: 't',
    }).find((x) => x.name === 'merge_intent_prs')!
    const store = await import('./store.js')
    vi.mocked(store.getIntent).mockReturnValue({
      id: 'i1',
      automate: true,
      workspaceName: 'sched-tools',
      title: 't',
    } as never)
    const out = await tool.handler({ intentId: 'i1' })
    expect(out.isError).toBe(true)
    expect(out.content[0]!.text).toContain('queue_auto_merge_disabled')
  })

  it('rejects intents that belong to another workspace', async () => {
    const cfg = await import('../../kernel/config/index.js')
    vi.mocked(cfg.getQueueAutoMergeEnabled).mockReturnValue(true)
    const store = await import('./store.js')
    vi.mocked(store.getIntent).mockReturnValue({
      id: 'i1',
      automate: true,
      workspaceName: 'other',
      title: 't',
    } as never)
    const tool = buildQueueSchedulerTools({
      workspacePath: ws,
      sessionId: 's',
      tickId: 't',
    }).find((x) => x.name === 'merge_intent_prs')!
    const out = await tool.handler({ intentId: 'i1' })
    expect(out.isError).toBe(true)
    expect(out.content[0]!.text).toContain('intent_workspace_mismatch')
  })

  it('returns merge failures without double JSON encoding', async () => {
    const cfg = await import('../../kernel/config/index.js')
    vi.mocked(cfg.getQueueAutoMergeEnabled).mockReturnValue(true)
    const store = await import('./store.js')
    vi.mocked(store.getIntent).mockReturnValue({
      id: 'i1',
      automate: true,
      workspaceName: 'sched-tools',
      title: 't',
      reviewStatus: 'approved',
    } as never)
    vi.mocked(store.listIntents).mockReturnValue([])
    const workflow = await import('./workflow.js')
    vi.mocked(workflow.runQueueSchedulingMerge).mockResolvedValue({
      ok: false,
      detail: 'blocked_concurrency_gate',
      outcome: 'skipped',
    })
    const tool = buildQueueSchedulerTools({
      workspacePath: ws,
      sessionId: 's',
      tickId: 't',
    }).find((x) => x.name === 'merge_intent_prs')!
    const mergeAuth = await import('./merge-authority.js')
    vi.mocked(mergeAuth.mergeAuthorized).mockReturnValue(true)
    const out = await tool.handler({ intentId: 'i1' })
    const body = JSON.parse(out.content[0]!.text) as {
      accepted: boolean
      detail: string
      outcome: string
    }
    expect(body.accepted).toBe(false)
    expect(body.detail).toBe('blocked_concurrency_gate')
    expect(typeof body.detail).toBe('string')
    expect(() => JSON.parse(body.detail)).toThrow()
  })

  it('rejects non-queue intents', async () => {
    const cfg = await import('../../kernel/config/index.js')
    vi.mocked(cfg.getQueueAutoMergeEnabled).mockReturnValue(true)
    const store = await import('./store.js')
    vi.mocked(store.getIntent).mockReturnValue({
      id: 'i1',
      automate: false,
      workspaceName: 'sched-tools',
      title: 't',
    } as never)
    const tool = buildQueueSchedulerTools({
      workspacePath: ws,
      sessionId: 's',
      tickId: 't',
    }).find((x) => x.name === 'merge_intent_prs')!
    const out = await tool.handler({ intentId: 'i1' })
    expect(out.isError).toBe(true)
    expect(out.content[0]!.text).toContain('intent_not_in_queue')
  })
})
