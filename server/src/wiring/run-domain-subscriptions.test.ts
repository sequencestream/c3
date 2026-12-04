/**
 * Tests for resident domain subscriptions — discussion and automation lifecycle
 * events that arrived in 2026-06-08-010 (discussion / automation run bus).
 *
 * Subscriptions to cover:
 *  1. `run:settled` + sessionKind=discussion → broadcastDiscussions
 *  2. `run:settled` + sessionKind=automation   → broadcastAutomations
 *  3. `run:started` + sessionKind=automation   → broadcastAutomations (so the
 *     list's live-session indicator lights up without polling)
 *  4. Cross-sessionKind isolation (session/discussion/automation don't leak into each
 *     other's handlers, and the existing subscription handlers are untouched)
 *
 * The existing session/intent subscriptions are tested by their own
 * integration tests; here we only cover the two new subscriptions and the
 * cross-kind guard (Acceptance criterion 3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../kernel/events/event-bus.js'
import type { DomainSubDeps } from './run-domain-subscriptions.js'
import type { SessionRuntime } from '../runs.js'
import type { Intent, IntentDevSession } from '@ccc/shared/protocol'

// ---------------------------------------------------------------------------
// Mock the feature modules that registerRunDomainSubscriptions depends on
// (we only test the subscription dispatch, not the real state).
// ---------------------------------------------------------------------------
vi.mock('../runs.js', () => ({ getRuntime: vi.fn(() => undefined) }))
vi.mock('../state.js', () => ({
  setSessionMode: vi.fn(),
  workspaceNameFor: (value: string) => value,
}))
vi.mock('../features/intents/store.js', () => ({
  getIntent: vi.fn(),
  getIntentBySpecSessionId: vi.fn(() => null),
  getIntentBySpecReviewSessionId: vi.fn(() => null),
  getIntentSessionBySessionId: vi.fn(() => null),
  insertIntentSession: vi.fn(),
  rebindChatSession: vi.fn(),
  safeInsertIntentLog: vi.fn(),
  setBranchName: vi.fn(),
  setIntentSessionId: vi.fn(),
  setLastWorkSession: vi.fn(),
  setLatestCommitHash: vi.fn(),
  upsertIntentPr: vi.fn(),
  setSpecReviewSessionId: vi.fn(),
  setSpecSessionId: vi.fn(),
  updateIntentSession: vi.fn(),
  updateStatus: vi.fn(),
  listIntents: vi.fn(() => []),
}))
vi.mock('../features/sessions/session-metadata-store.js', () => ({
  deleteByPendingId: vi.fn(),
  deleteByVendorId: vi.fn(),
  updateRowOwner: vi.fn(),
  upsertBoundRow: vi.fn(),
}))
vi.mock('../features/intents/dev-link.js', () => ({
  clearPendingDevLink: vi.fn(() => undefined),
  clearSessionRestarting: vi.fn(),
  isSessionRestarting: vi.fn(() => false),
  releaseDevLaunch: vi.fn(),
  takePendingDevLink: vi.fn(() => null),
}))
vi.mock('../features/intents/spec-link.js', () => ({
  clearPendingSpecLink: vi.fn(() => undefined),
  takePendingSpecLink: vi.fn(() => null),
}))
vi.mock('../features/intents/intent-link.js', () => ({
  clearPendingIntentLink: vi.fn(() => undefined),
  takePendingIntentLink: vi.fn(() => null),
}))
vi.mock('../features/intents/workflow.js', () => ({
  notifyTurnSettled: vi.fn(),
  notifySpecSessionSettled: vi.fn((workspacePath: string) => {
    void workspacePath
  }),
  notifySpecReviewSessionSettled: vi.fn((workspacePath: string) => {
    void workspacePath
  }),
  isIntentDrivenByWorkflow: vi.fn(() => false),
}))
vi.mock('../features/intents/spec-content-watch.js', () => ({
  settleSpecContentWatch: vi.fn(() => 'unchanged'),
}))
vi.mock('../features/intents/dev-cleanup.js', () => ({
  runManualDevCleanup: vi.fn(async () => ({ kind: 'skipped' })),
}))
vi.mock('../features/intents/fast-spec.js', () => ({
  settleFastTurn: vi.fn(async () => undefined),
}))
vi.mock('../features/intents/worktree.js', () => ({
  getWorktreePath: vi.fn((ws: string, id: string) => `${ws}/.wt/${id}`),
}))
vi.mock('../kernel/config/index.js', () => ({
  getGitBranchMode: vi.fn(() => 'current-branch'),
  getDefaultMainBranch: vi.fn(() => 'main'),
  getForgeOverride: vi.fn(() => undefined),
  getSessionAgentId: vi.fn(() => 'agent-1'),
  // SDD off by default in these tests: the fast-spec settle hook is scoped to
  // SDD-on fast-mode manual turns and must not intercept unrelated run:settled
  // cases. fast-spec's own behavior is covered in fast-spec.test.ts.
  getSddEnabled: vi.fn(() => false),
}))
vi.mock('../features/user-involve/store.js', () => ({
  cancelBySessionId: vi.fn(),
  createEvent: vi.fn(),
  isStoreAvailable: vi.fn(() => true),
}))
vi.mock('../kernel/agent-config/index.js', () => ({
  resolveSessionVendor: vi.fn(() => 'claude'),
  resolveSessionAgentSwitch: vi.fn(() => ({ agent: { vendor: 'claude' } })),
}))
vi.mock('../git.js', () => ({
  gitDiffStat: vi.fn(async () => 'file.ts | 10 +++'),
  hasCommittableChanges: vi.fn(async () => true),
  getHeadCommit: vi.fn(async () => 'abc1234'),
  getCurrentBranch: vi.fn(async () => 'feature/x'),
  commitAndPush: vi.fn(async () => ({ ok: true, committed: true })),
  createGhPr: vi.fn(async () => ({ ok: true, prId: '1', prUrl: 'http://x/pull/1' })),
}))

// Dynamic import so all vi.mocks are in place first.
const { registerRunDomainSubscriptions } = await import('./run-domain-subscriptions.js')

describe('resident domain subscriptions — discussion + automation', () => {
  let eb: EventBus
  const mockBroadcastDiscussions = vi.fn()
  const mockBroadcastAutomations = vi.fn()
  const mockBroadcastSessions = vi.fn()
  const mockBroadcastIntents = vi.fn()
  const mockBroadcastIntentSessions = vi.fn()
  const mockBroadcastWaitUserEvents = vi.fn()
  const mockPublishEvent = vi.fn()
  const mockSettleResearchTurn = vi.fn()

  function install(): void {
    const deps: DomainSubDeps = {
      eventBus: eb,
      broadcaster: {
        toAll: vi.fn(),
      } as unknown as import('../transport/broadcaster.js').Broadcaster,
      broadcastSessions: mockBroadcastSessions,
      broadcastIntents: mockBroadcastIntents,
      broadcastIntentSessions: mockBroadcastIntentSessions,
      broadcastDiscussions: mockBroadcastDiscussions,
      broadcastAutomations: mockBroadcastAutomations,
      broadcastWaitUserEvents: mockBroadcastWaitUserEvents,
      normalizeEvent: () => ({ ok: false, reason: 'not wired in this test' }),
      publishEvent: mockPublishEvent,
      settleResearchTurn: mockSettleResearchTurn,
    }
    registerRunDomainSubscriptions(deps)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    eb = new EventBus()
  })

  afterEach(() => {
    eb.clear()
  })

  // ── Discussion subscription ──────────────────────────────────────────

  it('discussion sub: run:settled with sessionKind=discussion fires broadcastDiscussions', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'disc-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'discussion',
      runKind: 'internal',
    })
    expect(mockBroadcastDiscussions).toHaveBeenCalledWith('/proj')
    expect(mockBroadcastDiscussions).toHaveBeenCalledTimes(1)
    expect(mockBroadcastAutomations).not.toHaveBeenCalled()
  })

  it('discussion sub: run:settled with sessionKind=work does NOT fire broadcastDiscussions', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'sess-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(mockBroadcastDiscussions).not.toHaveBeenCalled()
  })

  it('discussion sub: run:settled with sessionKind=automation does NOT fire broadcastDiscussions', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'sch-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'automation',
      runKind: 'headless',
    })
    expect(mockBroadcastDiscussions).not.toHaveBeenCalled()
  })

  // ── Automation subscription ────────────────────────────────────────────

  it('automation sub: run:settled with sessionKind=automation fires broadcastAutomations', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'log-1',
      workspacePath: '/ws-a',
      reason: 'complete',
      sessionKind: 'automation',
      runKind: 'headless',
    })
    expect(mockBroadcastAutomations).toHaveBeenCalledWith('/ws-a')
    expect(mockBroadcastAutomations).toHaveBeenCalledTimes(1)
    expect(mockBroadcastDiscussions).not.toHaveBeenCalled()
  })

  it('automation sub: run:settled with sessionKind=work does NOT fire broadcastAutomations', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'sess-1',
      workspacePath: '/ws-a',
      reason: 'error',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(mockBroadcastAutomations).not.toHaveBeenCalled()
  })

  it('automation sub: run:settled with sessionKind=discussion does NOT fire broadcastAutomations', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'disc-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'discussion',
      runKind: 'internal',
    })
    expect(mockBroadcastAutomations).not.toHaveBeenCalled()
  })

  // ── Cross-sessionKind isolation ─────────────────────────────────────────────

  it('run:settled sessionKind=work fires ONLY the existing broadcastSessions', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'sess-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(mockBroadcastSessions).toHaveBeenCalledWith('/proj')
    expect(mockBroadcastDiscussions).not.toHaveBeenCalled()
    expect(mockBroadcastAutomations).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=discussion triggers discussion sub but NOT automation sub', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'disc-x',
      workspacePath: '/p',
      reason: 'error',
      sessionKind: 'discussion',
      runKind: 'internal',
    })
    expect(mockBroadcastDiscussions).toHaveBeenCalledWith('/p')
    // The existing session subscription always broadcasts sessions on settle.
    expect(mockBroadcastSessions).toHaveBeenCalled()
    expect(mockBroadcastAutomations).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=automation triggers automation sub but NOT discussion sub', () => {
    install()
    eb.publish('run:settled', {
      sessionId: 'sch-x',
      workspacePath: '/ws',
      reason: 'aborted',
      sessionKind: 'automation',
      runKind: 'headless',
    })
    expect(mockBroadcastAutomations).toHaveBeenCalledWith('/ws')
    // The existing session subscription always broadcasts sessions on settle.
    expect(mockBroadcastSessions).toHaveBeenCalled()
    expect(mockBroadcastDiscussions).not.toHaveBeenCalled()
  })

  // ── run:started isolation ────────────────────────────────────────────

  it('run:started never triggers the discussion subscription', () => {
    install()
    eb.publish('run:started', {
      sessionId: 'x',
      workspacePath: '/proj',
      sessionKind: 'discussion',
      runKind: 'internal',
    })
    expect(mockBroadcastDiscussions).not.toHaveBeenCalled()
  })

  it('automation sub: run:started with sessionKind=automation fires broadcastAutomations', () => {
    install()
    eb.publish('run:started', {
      sessionId: 'log-1',
      workspacePath: '/ws-a',
      sessionKind: 'automation',
      runKind: 'headless',
    })
    expect(mockBroadcastAutomations).toHaveBeenCalledWith('/ws-a')
    expect(mockBroadcastAutomations).toHaveBeenCalledTimes(1)
    expect(mockBroadcastDiscussions).not.toHaveBeenCalled()
  })

  it('automation sub: run:started of another sessionKind does NOT fire broadcastAutomations', () => {
    install()
    for (const sessionKind of ['work', 'discussion', 'intent', 'spec'] as const) {
      eb.publish('run:started', {
        sessionId: `s-${sessionKind}`,
        workspacePath: '/proj',
        sessionKind,
        runKind: 'interactive',
      })
    }
    expect(mockBroadcastAutomations).not.toHaveBeenCalled()
  })

  // ── Wait-user-involve event cancel on run:settled (sessionKind=work) ────

  it('run:settled sessionKind=work cancels events and broadcasts via broadcastWaitUserEvents', async () => {
    install()
    const { cancelBySessionId } = await import('../features/user-involve/store.js')
    eb.publish('run:settled', {
      sessionId: 'sess-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(cancelBySessionId).toHaveBeenCalledWith('sess-x')
    expect(mockBroadcastWaitUserEvents).toHaveBeenCalledWith('/proj')
  })

  it('run:settled sessionKind=work (error reason) cancels events and broadcasts', async () => {
    install()
    const { cancelBySessionId } = await import('../features/user-involve/store.js')
    eb.publish('run:settled', {
      sessionId: 'sess-y',
      workspacePath: '/proj',
      reason: 'error',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(cancelBySessionId).toHaveBeenCalledWith('sess-y')
    expect(mockBroadcastWaitUserEvents).toHaveBeenCalledWith('/proj')
  })

  it('rolls an unbound intent work run back to todo and deletes its pending projection', async () => {
    install()
    const devLink = await import('../features/intents/dev-link.js')
    const store = await import('../features/intents/store.js')
    const metadata = await import('../features/sessions/session-metadata-store.js')
    vi.mocked(devLink.clearPendingDevLink).mockReturnValueOnce('intent-1')
    vi.mocked(store.getIntent).mockReturnValueOnce({
      id: 'intent-1',
      workspacePath: '/proj',
      title: 'Sandbox work',
      content: '',
      priority: 'medium',
      impactLevel: null,
      module: '',
      status: 'in_progress',
      dependsOn: [],
      lastWorkSessionId: null,
    } as unknown as Intent)

    eb.publish('run:settled', {
      sessionId: 'pending:failed',
      workspacePath: '/proj',
      reason: 'error',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    expect(devLink.releaseDevLaunch).toHaveBeenCalledWith('intent-1')
    expect(metadata.deleteByPendingId).toHaveBeenCalledWith('pending:failed')
    expect(store.updateStatus).toHaveBeenCalledWith('intent-1', 'todo')
    expect(mockBroadcastIntents).toHaveBeenCalledWith('/proj')
  })

  it('run:settled sessionKind=work (aborted reason) cancels events and broadcasts', async () => {
    install()
    const { cancelBySessionId } = await import('../features/user-involve/store.js')
    eb.publish('run:settled', {
      sessionId: 'sess-z',
      workspacePath: '/proj',
      reason: 'aborted',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(cancelBySessionId).toHaveBeenCalledWith('sess-z')
    expect(mockBroadcastWaitUserEvents).toHaveBeenCalledWith('/proj')
  })

  it('run:settled sessionKind=discussion does NOT cancel events or broadcastWaitUserEvents', async () => {
    install()
    const { cancelBySessionId } = await import('../features/user-involve/store.js')
    eb.publish('run:settled', {
      sessionId: 'disc-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'discussion',
      runKind: 'internal',
    })
    expect(cancelBySessionId).not.toHaveBeenCalled()
    expect(mockBroadcastWaitUserEvents).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=automation does NOT cancel events or broadcastWaitUserEvents', async () => {
    install()
    const { cancelBySessionId } = await import('../features/user-involve/store.js')
    eb.publish('run:settled', {
      sessionId: 'sch-x',
      workspacePath: '/ws',
      reason: 'complete',
      sessionKind: 'automation',
      runKind: 'headless',
    })
    expect(cancelBySessionId).not.toHaveBeenCalled()
    expect(mockBroadcastWaitUserEvents).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=work skips when events store is unavailable', async () => {
    const store = await import('../features/user-involve/store.js')
    vi.mocked(store.isStoreAvailable).mockReturnValueOnce(false)
    install()
    eb.publish('run:settled', {
      sessionId: 'sess-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(mockBroadcastWaitUserEvents).not.toHaveBeenCalled()
  })

  // ── Intent-sessions: insert at run:bound ──────────────────────────────

  it('run:bound with pending dev link inserts intent_sessions record', async () => {
    const { getRuntime } = await import('../runs.js')
    const { takePendingDevLink } = await import('../features/intents/dev-link.js')
    const { insertIntentSession } = await import('../features/intents/store.js')
    const { resolveSessionVendor } = await import('../kernel/agent-config/index.js')
    const { updateRowOwner } = await import('../features/sessions/session-metadata-store.js')

    vi.mocked(getRuntime).mockReturnValueOnce({
      workspacePath: '/proj',
      sessionKind: 'work',
      runKind: 'interactive',
      mode: 'edit',
      buffer: [],
      viewers: new Set(),
    } as unknown as SessionRuntime)
    vi.mocked(takePendingDevLink).mockReturnValueOnce({ intentId: 'intent-1', deliveryId: 'del-1' })
    vi.mocked(resolveSessionVendor).mockReturnValue('codex')

    install()

    eb.publish('run:bound', { prevId: 'prev-1', realId: 'real-1', workspacePath: '/proj' })

    // The launch's delivery context is persisted with the session record, not
    // re-derived at bind time.
    expect(insertIntentSession).toHaveBeenCalledWith(
      'intent-1',
      'real-1',
      'codex',
      undefined,
      'del-1',
    )
    expect(updateRowOwner).toHaveBeenCalledWith({
      sessionId: 'real-1',
      vendor: 'codex',
      ownerKind: 'intent',
      ownerId: 'intent-1',
    })
  })

  it('run:bound with NO pending dev link does NOT insert intent_sessions', async () => {
    const { insertIntentSession } = await import('../features/intents/store.js')
    install()
    eb.publish('run:bound', { prevId: 'prev-x', realId: 'real-x', workspacePath: '/proj' })
    expect(insertIntentSession).not.toHaveBeenCalled()
  })

  // ── Spec-sessions: backfill spec_session_id at run:bound ───────────────

  it('run:bound on a spec runtime replaces the pre-bind pending occupancy with the real id', async () => {
    const { getRuntime } = await import('../runs.js')
    const { takePendingSpecLink } = await import('../features/intents/spec-link.js')
    const { getIntent, setSpecSessionId } = await import('../features/intents/store.js')
    const { deleteByVendorId, updateRowOwner, upsertBoundRow } =
      await import('../features/sessions/session-metadata-store.js')
    const { resolveSessionVendor } = await import('../kernel/agent-config/index.js')

    vi.mocked(getRuntime).mockReturnValueOnce({
      workspacePath: '/proj',
      sessionKind: 'spec',
      runKind: 'interactive',
      mode: 'default',
      buffer: [],
      viewers: new Set(),
    } as unknown as SessionRuntime)
    vi.mocked(takePendingSpecLink).mockReturnValueOnce('intent-9')
    vi.mocked(resolveSessionVendor).mockReturnValue('codex')
    // The intent still holds the pre-bind pending occupancy; the bind replaces
    // it with the real id. A `pending:` old value is that placeholder — never
    // de-owned as a bound session (its projection row is deleted below).
    vi.mocked(getIntent).mockReturnValue({
      id: 'intent-9',
      title: 'Spec target',
      specSessionId: 'pending:9',
    } as Intent)

    install()
    eb.publish('run:bound', { prevId: 'pending:9', realId: 'real-9', workspacePath: '/proj' })

    expect(takePendingSpecLink).toHaveBeenCalledWith('pending:9')
    expect(updateRowOwner).not.toHaveBeenCalled()
    expect(setSpecSessionId).toHaveBeenCalledWith('intent-9', 'real-9')
    expect(deleteByVendorId).toHaveBeenCalledWith('codex', 'pending:9')
    expect(upsertBoundRow).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'real-9',
        workspacePath: '/proj',
        sessionKind: 'spec',
        ownerKind: 'intent',
        ownerId: 'intent-9',
        title: 'Spec target',
      }),
    )
    expect(mockBroadcastIntents).toHaveBeenCalledWith('/proj')
  })

  it('run:bound does not replace a spec_session_id a newer owner already took', async () => {
    const { getRuntime } = await import('../runs.js')
    const { takePendingSpecLink } = await import('../features/intents/spec-link.js')
    const { getIntent, setSpecSessionId } = await import('../features/intents/store.js')
    const { updateRowOwner } = await import('../features/sessions/session-metadata-store.js')
    const { resolveSessionVendor } = await import('../kernel/agent-config/index.js')

    vi.mocked(getRuntime).mockReturnValueOnce({
      workspacePath: '/proj',
      sessionKind: 'spec',
      runKind: 'interactive',
      mode: 'default',
      buffer: [],
      viewers: new Set(),
    } as unknown as SessionRuntime)
    vi.mocked(takePendingSpecLink).mockReturnValueOnce('intent-9')
    vi.mocked(resolveSessionVendor).mockReturnValue('codex')
    // The field no longer equals THIS run's pending id — a newer owner (a real
    // bound session) took the slot. The late bind must not clobber it.
    vi.mocked(getIntent).mockReturnValue({
      id: 'intent-9',
      title: 'Spec target',
      specSessionId: 'real-newer',
    } as Intent)

    install()
    eb.publish('run:bound', { prevId: 'pending:9', realId: 'real-9', workspacePath: '/proj' })

    expect(setSpecSessionId).not.toHaveBeenCalled()
    // The REAL prior owner is still de-owned as the slot moves on.
    expect(updateRowOwner).toHaveBeenCalledWith({
      sessionId: 'real-newer',
      vendor: 'codex',
      ownerKind: null,
      ownerId: null,
    })
  })

  it('run:settled sessionKind=spec sweeps the pending spec link', async () => {
    const { clearPendingSpecLink } = await import('../features/intents/spec-link.js')
    install()
    eb.publish('run:settled', {
      sessionId: 'spec-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'spec',
      runKind: 'interactive',
    })
    expect(clearPendingSpecLink).toHaveBeenCalledWith('spec-x')
  })

  it('run:settled sessionKind=spec releases the occupancy of a pending that never bound', async () => {
    const { clearPendingSpecLink } = await import('../features/intents/spec-link.js')
    const { getIntent, setSpecSessionId } = await import('../features/intents/store.js')
    install()
    vi.mocked(clearPendingSpecLink).mockReturnValueOnce('intent-9')
    vi.mocked(getIntent).mockReturnValue({
      id: 'intent-9',
      specSessionId: 'pending:never-bound',
    } as Intent)

    eb.publish('run:settled', {
      sessionId: 'pending:never-bound',
      workspacePath: '/proj',
      reason: 'error',
      sessionKind: 'spec',
      runKind: 'interactive',
    })

    expect(clearPendingSpecLink).toHaveBeenCalledWith('pending:never-bound')
    // The occupancy is cleared because the field still equals the settled
    // pending id — a launch that died before binding must free the slot.
    expect(setSpecSessionId).toHaveBeenCalledWith('intent-9', null)
  })

  it('run:settled sessionKind=spec_review releases the review occupancy of a pending that never bound', async () => {
    const { registerPendingSpecReviewLink } =
      await import('../features/intents/spec-review-link.js')
    const { getIntent, setSpecReviewSessionId } = await import('../features/intents/store.js')
    install()
    vi.mocked(getIntent).mockReturnValue({
      id: 'intent-9',
      specReviewSessionId: 'pending:never-bound-review',
    } as Intent)
    registerPendingSpecReviewLink('pending:never-bound-review', 'intent-9')

    eb.publish('run:settled', {
      sessionId: 'pending:never-bound-review',
      workspacePath: '/proj',
      reason: 'error',
      sessionKind: 'spec_review',
      runKind: 'interactive',
    })

    expect(setSpecReviewSessionId).toHaveBeenCalledWith('intent-9', null)
  })

  // ── Intent-sessions: backfill intent_session_id at run:bound (refine) ───

  it('run:bound on a refining intent runtime backfills intent_session_id', async () => {
    const { getRuntime } = await import('../runs.js')
    const { takePendingIntentLink } = await import('../features/intents/intent-link.js')
    const { setIntentSessionId } = await import('../features/intents/store.js')
    const { resolveSessionVendor } = await import('../kernel/agent-config/index.js')
    const { deleteByVendorId, upsertBoundRow } =
      await import('../features/sessions/session-metadata-store.js')
    vi.mocked(resolveSessionVendor).mockReturnValue('claude')

    vi.mocked(getRuntime).mockReturnValue({
      workspacePath: '/proj',
      sessionKind: 'intent',
      runKind: 'interactive',
      mode: 'default',
      buffer: [],
      viewers: new Set(),
    } as unknown as SessionRuntime)
    vi.mocked(takePendingIntentLink).mockReturnValueOnce('intent-7')

    install()
    eb.publish('run:bound', { prevId: 'pending-7', realId: 'real-7', workspacePath: '/proj' })

    expect(takePendingIntentLink).toHaveBeenCalledWith('pending-7')
    expect(setIntentSessionId).toHaveBeenCalledWith('intent-7', 'real-7')
    expect(deleteByVendorId).toHaveBeenCalledWith('claude', 'pending-7')
    expect(upsertBoundRow).toHaveBeenCalledWith({
      sessionId: 'real-7',
      workspacePath: '/proj',
      vendor: 'claude',
      agentId: 'agent-1',
      title: 'New Intent',
      sessionKind: 'intent',
      ownerKind: 'intent',
      ownerId: 'intent-7',
    })
    expect(mockBroadcastIntents).toHaveBeenCalledWith('/proj')

    vi.mocked(getRuntime).mockReturnValue(undefined as unknown as SessionRuntime)
  })

  it('run:bound on a non-refine intent runtime does NOT backfill intent_session_id', async () => {
    const { getRuntime } = await import('../runs.js')
    const { setIntentSessionId } = await import('../features/intents/store.js')
    const { resolveSessionVendor } = await import('../kernel/agent-config/index.js')
    const { upsertBoundRow } = await import('../features/sessions/session-metadata-store.js')
    vi.mocked(resolveSessionVendor).mockReturnValue('claude')

    vi.mocked(getRuntime).mockReturnValue({
      workspacePath: '/proj',
      sessionKind: 'intent',
      runKind: 'interactive',
      mode: 'default',
      buffer: [],
      viewers: new Set(),
    } as unknown as SessionRuntime)
    // takePendingIntentLink default returns null → no backfill.

    install()
    eb.publish('run:bound', { prevId: 'pending-n', realId: 'real-n', workspacePath: '/proj' })

    expect(setIntentSessionId).not.toHaveBeenCalled()
    expect(upsertBoundRow).toHaveBeenCalledWith({
      sessionId: 'real-n',
      workspacePath: '/proj',
      vendor: 'claude',
      agentId: 'agent-1',
      title: 'New Intent',
      sessionKind: 'intent',
      ownerKind: null,
      ownerId: null,
    })

    vi.mocked(getRuntime).mockReturnValue(undefined as unknown as SessionRuntime)
  })

  it('run:settled sessionKind=intent sweeps the pending intent link', async () => {
    const { clearPendingIntentLink } = await import('../features/intents/intent-link.js')
    install()
    eb.publish('run:settled', {
      sessionId: 'intent-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'intent',
      runKind: 'interactive',
    })
    expect(clearPendingIntentLink).toHaveBeenCalledWith('intent-x')
  })

  // ── Intent-sessions: write conclusion at run:settled ───────────────────

  it('run:settled sessionKind=work matched to intent writes conclusion with git diff', async () => {
    const { listIntents, getIntentSessionBySessionId, updateIntentSession } =
      await import('../features/intents/store.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      {
        id: 'intent-1',
        lastWorkSessionId: 'sess-m1',
        title: 'Test',
        workspaceName: '/proj',
      } as Intent,
    ])
    vi.mocked(getIntentSessionBySessionId).mockReturnValueOnce({
      id: 42,
      intentId: 'intent-1',
      sessionId: 'sess-m1',
    } as unknown as IntentDevSession)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-m1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    // Wait for the fire-and-forget async to complete.
    await vi.waitFor(() => {
      expect(updateIntentSession).toHaveBeenCalled()
    })

    const call = vi.mocked(updateIntentSession).mock.calls[0]!
    const id = call[0]
    const patch = call[1] as Partial<{ exitCode: string; summary: string; endAt: number }>
    expect(id).toBe(42)
    expect(patch.exitCode).toBe('success')
    expect(patch.endAt).toBeGreaterThan(0)
    expect(patch.summary).toContain('exitCode')
    expect(patch.summary).toContain('success')
    expect(patch.summary).toContain('file.ts | 10 +++')
  })

  // ── Manual vs automation session-end cleanup dispatch (MSC-R1) ──
  it('run:settled sessionKind=work: a manual matched session triggers runManualDevCleanup', async () => {
    const { listIntents } = await import('../features/intents/store.js')
    const { isIntentDrivenByWorkflow } = await import('../features/intents/workflow.js')
    const { runManualDevCleanup } = await import('../features/intents/dev-cleanup.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      { id: 'intent-man', lastWorkSessionId: 'sess-man', title: 'M' } as Intent,
    ])
    vi.mocked(isIntentDrivenByWorkflow).mockReturnValueOnce(false)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-man',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    await vi.waitFor(() => {
      expect(runManualDevCleanup).toHaveBeenCalledWith(
        'intent-man',
        '/proj',
        expect.anything(),
        'sess-man',
      )
    })
  })

  it('run:settled sessionKind=work: an automation-owned session does NOT trigger cleanup', async () => {
    const { listIntents } = await import('../features/intents/store.js')
    const { isIntentDrivenByWorkflow } = await import('../features/intents/workflow.js')
    const { runManualDevCleanup } = await import('../features/intents/dev-cleanup.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      { id: 'intent-auto', lastWorkSessionId: 'sess-auto', title: 'A' } as Intent,
    ])
    vi.mocked(isIntentDrivenByWorkflow).mockReturnValueOnce(true)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-auto',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    // Give the (not-expected) fire-and-forget a tick; it must never be called.
    await new Promise((r) => setTimeout(r, 10))
    expect(runManualDevCleanup).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=work: a RESTART-aborted turn skips cleanup but keeps its conclusion', async () => {
    const { listIntents, getIntentSessionBySessionId, updateIntentSession } =
      await import('../features/intents/store.js')
    const { runManualDevCleanup } = await import('../features/intents/dev-cleanup.js')
    const { isSessionRestarting, clearSessionRestarting } =
      await import('../features/intents/dev-link.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      { id: 'intent-restart', lastWorkSessionId: 'sess-restart', title: 'R' } as Intent,
    ])
    vi.mocked(getIntentSessionBySessionId).mockReturnValueOnce({
      id: 77,
      intentId: 'intent-restart',
      sessionId: 'sess-restart',
    } as unknown as IntentDevSession)
    vi.mocked(isSessionRestarting).mockReturnValueOnce(true)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-restart',
      workspacePath: '/proj',
      reason: 'aborted',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    // The `cancelled` conclusion is still the audit record of the stopped turn.
    await vi.waitFor(() => {
      expect(updateIntentSession).toHaveBeenCalled()
    })
    const patch = vi.mocked(updateIntentSession).mock.calls[0]![1] as Partial<{ exitCode: string }>
    expect(patch.exitCode).toBe('cancelled')
    // But a hand-off is not a delivery: no commit/push/PR cleanup.
    await new Promise((r) => setTimeout(r, 10))
    expect(runManualDevCleanup).not.toHaveBeenCalled()
    // The marker is consumed on the settle it was set for.
    expect(clearSessionRestarting).toHaveBeenCalledWith('sess-restart')
  })

  it('run:settled sessionKind=work: a RESTART-aborted fast turn does NOT reverse-author a spec', async () => {
    const { listIntents } = await import('../features/intents/store.js')
    const { getSddEnabled } = await import('../kernel/config/index.js')
    const { settleFastTurn } = await import('../features/intents/fast-spec.js')
    const { isSessionRestarting } = await import('../features/intents/dev-link.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      {
        id: 'intent-fast',
        lastWorkSessionId: 'sess-fast',
        title: 'F',
        effectiveSpecMode: 'fast',
      } as Intent,
    ])
    vi.mocked(getSddEnabled).mockReturnValueOnce(true)
    vi.mocked(isSessionRestarting).mockReturnValueOnce(true)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-fast',
      workspacePath: '/proj',
      reason: 'aborted',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    await new Promise((r) => setTimeout(r, 10))
    expect(settleFastTurn).not.toHaveBeenCalled()
  })

  it('run:settled matched intent with error reason writes failure exit_code', async () => {
    const { listIntents, getIntentSessionBySessionId, updateIntentSession } =
      await import('../features/intents/store.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      { id: 'intent-2', lastWorkSessionId: 'sess-e1', title: 'Error Intent' } as Intent,
    ])
    vi.mocked(getIntentSessionBySessionId).mockReturnValueOnce({
      id: 99,
      intentId: 'intent-2',
      sessionId: 'sess-e1',
    } as unknown as IntentDevSession)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-e1',
      workspacePath: '/proj',
      reason: 'error',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    await vi.waitFor(() => {
      expect(updateIntentSession).toHaveBeenCalled()
    })

    const patch = vi.mocked(updateIntentSession).mock.calls[0]![1] as Partial<{ exitCode: string }>
    expect(patch.exitCode).toBe('failure')
  })

  it('run:settled matched intent with aborted reason writes cancelled exit_code', async () => {
    const { listIntents, getIntentSessionBySessionId, updateIntentSession } =
      await import('../features/intents/store.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      { id: 'intent-3', lastWorkSessionId: 'sess-a1', title: 'Aborted Intent' } as Intent,
    ])
    vi.mocked(getIntentSessionBySessionId).mockReturnValueOnce({
      id: 77,
      intentId: 'intent-3',
      sessionId: 'sess-a1',
    } as unknown as IntentDevSession)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-a1',
      workspacePath: '/proj',
      reason: 'aborted',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    await vi.waitFor(() => {
      expect(updateIntentSession).toHaveBeenCalled()
    })

    const patch = vi.mocked(updateIntentSession).mock.calls[0]![1] as Partial<{ exitCode: string }>
    expect(patch.exitCode).toBe('cancelled')
  })

  it('run:settled matched intent with NO intent session record — no error, no update', async () => {
    const { listIntents, getIntentSessionBySessionId, updateIntentSession } =
      await import('../features/intents/store.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      { id: 'intent-4', lastWorkSessionId: 'sess-n1', title: 'No Record Intent' } as Intent,
    ])
    // getIntentSessionBySessionId returns null (default mock)
    vi.mocked(getIntentSessionBySessionId).mockReturnValueOnce(null)

    install()
    eb.publish('run:settled', {
      sessionId: 'sess-n1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    // Small delay to let the async settle.
    await Promise.resolve()
    expect(updateIntentSession).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=work NOT matched to intent — no intent session write', async () => {
    const { listIntents, updateIntentSession } = await import('../features/intents/store.js')
    // listIntents returns an array with no matching lastWorkSessionId
    vi.mocked(listIntents).mockReturnValueOnce([
      { id: 'intent-other', lastWorkSessionId: 'other-sess' } as Intent,
    ])

    install()
    eb.publish('run:settled', {
      sessionId: 'unmatched-sess',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })

    await Promise.resolve()
    expect(updateIntentSession).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=discussion does NOT trigger intent session write', async () => {
    const { updateIntentSession } = await import('../features/intents/store.js')

    install()
    eb.publish('run:settled', {
      sessionId: 'disc-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'discussion',
      runKind: 'internal',
    })

    await Promise.resolve()
    expect(updateIntentSession).not.toHaveBeenCalled()
  })

  it('run:settled sessionKind=automation does NOT trigger intent session write', async () => {
    const { updateIntentSession } = await import('../features/intents/store.js')

    install()
    eb.publish('run:settled', {
      sessionId: 'sch-x',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'automation',
      runKind: 'headless',
    })

    await Promise.resolve()
    expect(updateIntentSession).not.toHaveBeenCalled()
  })

  // ── Spec content settle (run:settled, sessionKind=spec) ──────────────────────

  it('spec settle: a promoted content change broadcasts intents and wakes the queue', async () => {
    const watch = await import('../features/intents/spec-content-watch.js')
    const workflow = await import('../features/intents/workflow.js')
    vi.mocked(watch.settleSpecContentWatch).mockReturnValueOnce('promoted')

    install()
    // The run bound, so its intent is resolved from the ledger rather than a
    // pending link.
    const store = await import('../features/intents/store.js')
    vi.mocked(store.getIntentBySpecSessionId).mockReturnValueOnce({ id: 'int-1' } as Intent)

    eb.publish('run:settled', {
      sessionId: 'spec-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'spec',
      runKind: 'interactive',
    })

    // The persisted status must be visible (broadcast) and the queue re-derived
    // (dirty mark) — the reviewer starts only on a later pass over `pending`.
    expect(watch.settleSpecContentWatch).toHaveBeenCalledWith('int-1')
    expect(mockBroadcastIntents).toHaveBeenCalledWith('/proj')
    expect(workflow.notifySpecSessionSettled).toHaveBeenCalledWith('/proj', 'int-1')
  })

  it('spec settle: unchanged content still notifies the queue for early scheduling', async () => {
    const watch = await import('../features/intents/spec-content-watch.js')
    const workflow = await import('../features/intents/workflow.js')
    vi.mocked(watch.settleSpecContentWatch).mockReturnValueOnce('unchanged')
    const store = await import('../features/intents/store.js')
    vi.mocked(store.getIntentBySpecSessionId).mockReturnValueOnce({ id: 'int-1' } as Intent)

    install()
    eb.publish('run:settled', {
      sessionId: 'spec-1',
      workspacePath: '/proj',
      reason: 'error',
      sessionKind: 'spec',
      runKind: 'interactive',
    })

    expect(watch.settleSpecContentWatch).toHaveBeenCalledWith('int-1')
    expect(mockBroadcastIntents).not.toHaveBeenCalled()
    expect(workflow.notifySpecSessionSettled).toHaveBeenCalledWith('/proj', 'int-1')
  })

  it('spec_review settle: wakes the queue through notifySpecReviewSessionSettled', async () => {
    const workflow = await import('../features/intents/workflow.js')
    const store = await import('../features/intents/store.js')
    vi.mocked(store.getIntentBySpecReviewSessionId).mockReturnValueOnce({ id: 'int-1' } as Intent)

    install()
    eb.publish('run:settled', {
      sessionId: 'rev-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'spec_review',
      runKind: 'interactive',
    })

    expect(workflow.notifySpecReviewSessionSettled).toHaveBeenCalledWith('/proj', 'int-1')
  })

  it('work settle: matches relay review and fix sessions to their intent', async () => {
    const workflow = await import('../features/intents/workflow.js')
    const store = await import('../features/intents/store.js')
    vi.mocked(store.listIntents).mockReturnValueOnce([
      {
        id: 'int-relay',
        lastWorkSessionId: 'dev-old',
        reviewSessionId: 'pr-rev-1',
        fixSessionId: 'pr-fix-1',
      } as Intent,
    ])

    install()
    eb.publish('run:settled', {
      sessionId: 'pr-rev-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(workflow.notifyTurnSettled).toHaveBeenCalledWith(
      '/proj',
      'pr-rev-1',
      'complete',
      'int-relay',
    )

    vi.mocked(workflow.notifyTurnSettled).mockClear()
    vi.mocked(store.listIntents).mockReturnValueOnce([
      {
        id: 'int-relay',
        lastWorkSessionId: 'dev-old',
        reviewSessionId: 'pr-rev-1',
        fixSessionId: 'pr-fix-1',
      } as Intent,
    ])
    eb.publish('run:settled', {
      sessionId: 'pr-fix-1',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    expect(workflow.notifyTurnSettled).toHaveBeenCalledWith(
      '/proj',
      'pr-fix-1',
      'complete',
      'int-relay',
    )
  })

  it('work settle: manual relay review/fix skip runManualDevCleanup and settleFastTurn', async () => {
    const { listIntents } = await import('../features/intents/store.js')
    const { isIntentDrivenByWorkflow } = await import('../features/intents/workflow.js')
    const { runManualDevCleanup } = await import('../features/intents/dev-cleanup.js')
    const { settleFastTurn } = await import('../features/intents/fast-spec.js')
    const { getSddEnabled } = await import('../kernel/config/index.js')

    vi.mocked(getSddEnabled).mockReturnValue(true)
    vi.mocked(isIntentDrivenByWorkflow).mockReturnValue(false)

    const relayIntent = {
      id: 'int-relay',
      lastWorkSessionId: 'dev-old',
      reviewSessionId: 'pr-rev-man',
      fixSessionId: 'pr-fix-man',
      effectiveSpecMode: 'fast',
    } as Intent

    install()
    vi.mocked(listIntents).mockReturnValueOnce([relayIntent])
    eb.publish('run:settled', {
      sessionId: 'pr-rev-man',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    vi.mocked(listIntents).mockReturnValueOnce([relayIntent])
    eb.publish('run:settled', {
      sessionId: 'pr-fix-man',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(runManualDevCleanup).not.toHaveBeenCalled()
    expect(settleFastTurn).not.toHaveBeenCalled()
  })

  it('work settle: queue relay review skips cleanup even when isIntentDrivenByWorkflow is false', async () => {
    const { listIntents } = await import('../features/intents/store.js')
    const { isIntentDrivenByWorkflow } = await import('../features/intents/workflow.js')
    const { runManualDevCleanup } = await import('../features/intents/dev-cleanup.js')

    vi.mocked(listIntents).mockReturnValueOnce([
      {
        id: 'int-queue-relay',
        lastWorkSessionId: 'dev-queue',
        reviewSessionId: 'pr-rev-q',
      } as Intent,
    ])
    // relayInFlight is not inFlight — the guard must be lastWorkSessionId, not this flag alone.
    vi.mocked(isIntentDrivenByWorkflow).mockReturnValue(false)

    install()
    eb.publish('run:settled', {
      sessionId: 'pr-rev-q',
      workspacePath: '/proj',
      reason: 'complete',
      sessionKind: 'work',
      runKind: 'interactive',
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(runManualDevCleanup).not.toHaveBeenCalled()
  })
})
