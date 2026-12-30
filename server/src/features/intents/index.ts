/**
 * `intents` feature handlers — slice 1/3 (ADR-0009).
 *
 * Intent ledger view: list, comm-session open/new/refine, dev launch,
 * status/automation toggles, and the automation orchestrator start/stop. The
 * runStatus cache + judged-sessions de-dup live in `./run-status`; the automation
 * hooks bag in `./automation` (both feature-private). Cross-feature services
 * (launcher, broadcasts) are reached via `ctx`; per-connection delivery via `conn`.
 */
import { randomUUID } from 'node:crypto'
import { resolveRunInitiatedBySubject } from '../auth/authorization.js'
import { dirname } from 'node:path'
import {
  PENDING_SESSION_PREFIX,
  VENDOR_IDS,
  type CreateIntentBase,
  type DevLaunchStage,
  type Intent,
  type SessionAgentSwitch,
  type VendorId,
} from '@ccc/shared/protocol'
import {
  addViewer,
  ensureRuntime,
  getRuntime,
  isRunning,
  removeRuntime,
  removeViewer,
  stopRun,
} from '../../runs.js'
import { hasWorkspace, resolveWorkspaceRoot, pathToName, touchWorkspace } from '../../state.js'
import type { UiError } from '@ccc/shared'
import {
  activeIntentPrs,
  canEditIntentImpactLevel,
  canEditIntentSpecMode,
  resolveIntentRelayManualTrigger,
} from '@ccc/shared'
import {
  getDefaultMode,
  getGitBranchMode,
  getSddEnabled,
  getSpecReviewRequired,
  getSessionAgentId,
} from '../../kernel/config/index.js'
import {
  resolveSessionAgentBinding,
  resolveSessionAgentSwitch,
  resolveSessionVendor,
  setSessionAgent,
} from '../../kernel/agent-config/index.js'
import { groupUnavailableError, sessionAgentTargetForRole } from '../sessions/agent-target.js'
import {
  existingIntentSessionCwd,
  prepareIntentSessionWorktree,
  worktreeBaselineNotice,
  type IntentWorktreeFailure,
} from './session-worktree.js'
import type { WorktreeBaselineDrift } from './worktree-baseline.js'
import { readSpecFingerprint } from './spec-review.js'
import { canDeleteSession } from '../../kernel/agent/adapters/capabilities.js'
import { availableVendorSet } from '../../kernel/agent/vendor-runtime.js'
import { loadHistory, loadLastAssistantMessages, removeSession } from '../../sessions.js'
import {
  getChatSession,
  getIntent,
  deleteIntentRecords,
  isStoreAvailable,
  listChatSessions,
  listIntentLogs,
  listIntentSessions as listIntentWorkSessions,
  listIntents,
  renameChatSession,
  deleteChatSession,
  createEmptyIntent,
  findIntentIdByAnySessionId,
  safeInsertIntentLog,
  setAutomate,
  setBranchName,
  setChatSession,
  setLatestCommitHash,
  setImpactLevel,
  setIntentSessionId,
  setSpecMode,
  updateIntent,
  updateIntentDeps,
  updateStatus,
} from './store.js'
import { clearPendingIntentLink, registerPendingIntentLink } from './intent-link.js'
import { buildResetIntentPrompt } from './reset-prompts.js'
import { reconcileInProgress } from './reconcile.js'
import { syncIntentPrStatus } from './pr-status-sync.js'
import { judgeCompletion } from './judge.js'
import {
  cacheRunStatus,
  deriveRelayPhaseInFlight,
  enrichRunStatus,
  getJudgedSession,
  setJudgedSession,
} from './run-status.js'
import {
  admitRelayPhase,
  runManualRelayPhase,
  type RelayAdmissionFailure,
  type RelayPhaseEnv,
} from './queue-relay-actions.js'
import type { RelayPhase } from './relay-occupancy.js'
import {
  forceSkipIntent,
  getQueueDetail,
  requestQueueCheck,
  getWorkflowHooks,
  getWorkflowStatus,
  overrideIntentDecision,
  markQueueDirty,
  pauseWorkflow,
  resumeWorkflow,
  startWorkflow,
  stopWorkflow,
  unparkIntent,
} from './workflow.js'
import { loadHistoryForVendor } from '../sessions/history.js'
import { getDiscussion } from '../discussions/store.js'
import { getDelivery, insertIntentDelivery } from '../deliveries/store.js'
import { normalizeBranchName } from './dependency-gate.js'
import { commitAndPush } from '../../git.js'
import { getWorktreePath, removeIntentGitResources } from './worktree.js'
import { resolveSpecFileAbs } from './specs-root.js'
import {
  getByC3Id,
  deleteByVendorId,
  updateRealRowTitle,
  upsertBoundRow,
} from '../sessions/session-metadata-store.js'
import type { UiErrorCode } from '@ccc/shared/ui-codes.js'
import type { PromptImage, ServerToClient } from '@ccc/shared/protocol'
import type { KernelContext } from '../../kernel/types.js'
import type { Conn, Handler } from '../../transport/handler-registry.js'
import { launchWorkSession } from './session-launcher.js'
import { clearSessionRestarting, markSessionRestarting, waitForSessionSettled } from './dev-link.js'
import { applyIntentStatusChange, createPrForIntent, linkIntentPrForIntent } from './write-cores.js'

export { buildResetIntentPrompt }

// ---- Local helpers (agent binding for intent comm sessions) ----

/** Vendors whose host CLI resolved on PATH (ADR-0012) — inline, not from sessions/ (ADR-0009). */

/** The title-bar agent-switcher payload for a session, or undefined when absent. */
function agentSwitchFor(sessionId: string): SessionAgentSwitch | undefined {
  return resolveSessionAgentSwitch(sessionId, availableVendorSet()) ?? undefined
}

/**
 * The intent role's agent target, resolved once per creation flow BEFORE any
 * session artefact exists. `intentAgentId` empty ⇒ follow the default agent for
 * `workspacePath` (`intentAgentId → that workspace's defaultAgentId override →
 * the system defaultAgentId → system`), so intent-communication sessions can run on
 * a stronger/decoupled agent than "default for new sessions", and a project can pick
 * its own default without touching this role. Any link may be a virtual group, in
 * which case the session binds the GROUP and its first enabled member represents it.
 */
function intentAgentTarget(workspacePath: string): ReturnType<typeof sessionAgentTargetForRole> {
  return sessionAgentTargetForRole('intent', workspacePath)
}

/**
 * Bind the **intent agent** to a newly-created intent comm session (pending id).
 * `ref` is the target's routing identity — a group reference stays a group
 * reference so every run re-resolves it and re-failovers through its members.
 * Must be called after `ensureRuntime` so `resolveSessionLaunch`/agent switcher
 * find the pending intent in later lookups.
 *
 * Only for sessions the caller just CREATED. Restoring an existing session goes
 * through {@link ensureIntentAgentBinding} — a session that already carries a
 * binding must keep it.
 */
function bindIntentAgent(sessionId: string, ref: string): void {
  setSessionAgent(sessionId, ref)
}

/**
 * Fill in the intent-agent binding for a session that is being (re)opened, and
 * ONLY when it has no binding yet. Reopening is a RESUME, not a re-binding: a
 * session that already ran carries a frozen agent+vendor fact, and re-applying
 * the current `intentAgentId` to it would either be rejected cross-vendor (leaving
 * the projection describing an agent the session cannot run on) or silently
 * re-target it same-vendor. Changing `intentAgentId` therefore only affects
 * sessions created afterwards; an explicit reset is how a user moves an intent
 * conversation onto the newly-configured agent.
 *
 * Fails only when this session still needs a binding and the intent role points at
 * an unusable group — the caller reports that instead of writing a substitute.
 */
function ensureIntentAgentBinding(
  sessionId: string,
  target: ReturnType<typeof sessionAgentTargetForRole>,
): { ok: true } | { ok: false; groupRef: string } {
  if (getSessionAgentId(sessionId)) return { ok: true }
  if (!target.ok) return target
  bindIntentAgent(sessionId, target.target.ref)
  return { ok: true }
}

/**
 * Project an intent comm session into `session_metadata`. Both `agent_id` and
 * `vendor` come from ONE read of the session's own binding, so the row can never
 * pair the currently-configured intent agent with a different frozen vendor.
 */
function syncIntentSessionProjection(input: {
  workspacePath: string
  sessionId: string
  title: string
  ownerId?: string | null
}): void {
  const ownerId = input.ownerId ?? findIntentIdByAnySessionId(input.sessionId)
  const binding = resolveSessionAgentBinding(input.sessionId)
  upsertBoundRow({
    sessionId: input.sessionId,
    workspacePath: input.workspacePath,
    vendor: binding.vendor,
    agentId: binding.agentId,
    title: input.title,
    sessionKind: 'intent',
    ownerKind: ownerId ? 'intent' : null,
    ownerId,
  })
}

/**
 * Build the FIRST prompt of an intent-communication session: the target intent's
 * id/status/title/content preamble, the caller's user-input block, and the
 * in-place-update guard (`save_intents` must carry `id="<intentId>"` on exactly
 * one item; split-out items must not reuse it). Pure (no I/O) and the single
 * source of that guard wording — {@link startIntentSession} passes the user's
 * typed text, {@link discussionToIntent} a block built from the discussion title
 * + conclusion, {@link createIntent} the refine instruction below — so the call
 * sites cannot drift apart.
 */
export function buildIntentSessionFirstPrompt(intent: Intent, userInput: string): string {
  return `继续完善已存在意图 ${intent.id}(当前状态:${intent.status})。这是本轮唯一允许原地更新的目标。标题:${intent.title}。当前内容:${intent.content}\n\n用户输入:\n${userInput}\n\n定稿前先查询相关意图。调用 save_intents 时批次必须恰好一项携带 id="${intent.id}"；拆分出的其他项不得使用该 id。`
}

/**
 * The user-input block {@link createIntent} feeds the builder above. On that path
 * the text the user just typed is already the intent's `content`, so it is
 * *referenced* through the "当前内容" preamble instead of being pasted a second
 * time — a long creation input would otherwise occupy the first prompt twice.
 */
export const CREATE_INTENT_REFINE_INSTRUCTION =
  '请分析上述意图的当前内容，优化改善其结构，按 Why/What/Trade-offs/When/Acceptance 五维整理出可验证的意图条目'

/**
 * Create → bind → launch an intent-communication session **owned by `intent`**:
 * a fresh `pending:` intent runtime bound to the intent agent, persisted as a
 * chat session, projected with this intent as owner, written onto the intent as
 * `intentSessionId`, and registered as a pending→intent link so the resident
 * `run:bound` subscription rewrites that id to the real session id on first
 * bind. Replies `session_selected` (empty history) + a refreshed intent list,
 * then launches the first run.
 *
 * On failure the session is unwound (link, runtime, chat row, `intent_session_id`)
 * and `intent.startSessionFailed` reported, but the **intent is left in place**.
 * Shared by {@link startIntentSession} and {@link discussionToIntent} so the
 * binding sequence exists once.
 */
/**
 * The intent-directory refusal as a WS error frame. Only a directory that could
 * not be CREATED gets here — a worktree that merely fell behind its baseline is
 * a notice ({@link sendBaselineNotice}), not a refusal.
 */
function intentWorktreeError(failure: IntentWorktreeFailure): UiError {
  return failure.params ? { code: failure.code, params: failure.params } : { code: failure.code }
}

/**
 * Tell the requesting connection its session runs in a worktree that does not
 * contain the baseline tip. Sent AFTER the launch, because it changes nothing
 * about it: the two repairs stay explicit user actions, and a worktree behind
 * its base branch is reconciled when the PR is merged.
 */
function sendBaselineNotice(
  conn: Conn,
  intentId: string,
  drift: WorktreeBaselineDrift | null,
): void {
  if (drift) conn.send(worktreeBaselineNotice(intentId, drift))
}

async function bindAndLaunchIntentSession(
  ctx: KernelContext,
  conn: Conn,
  input: {
    proj: string
    intent: Intent
    /** Session (display) title — the intent title, or the discussion's for the bridge. */
    title: string
    prompt: string
    images?: PromptImage[]
  },
): Promise<void> {
  const { proj, intent, title } = input
  // Refuse before ANY artefact exists (viewer swap, runtime, chat row, link) when
  // the intent role points at a group with no usable member — a half-built session
  // is exactly what the unwind path below cannot fully undo.
  const target = intentAgentTarget(proj)
  if (!target.ok) {
    conn.send({ type: 'error', error: groupUnavailableError(target.groupRef) })
    return
  }
  // The intent's own directory, on its base branch — refining an intent means
  // reading the code the change will actually land on, not the main checkout's
  // current branch plus whatever is uncommitted in it. Read-only: the comm agent
  // writes no repository file, it shares the directory only to see it.
  const cwd = prepareIntentSessionWorktree(proj, intent)
  if (!cwd.ok) {
    conn.send({ type: 'error', error: intentWorktreeError(cwd.failure) })
    // A create request has already persisted the intent by the time it gets
    // here, so the refusal still owes the list its new row — same as the unwind
    // below. Callers whose intent predates the launch just re-broadcast a
    // snapshot that did not change.
    ctx.broadcastIntents(proj)
    return
  }
  const chatId = `${PENDING_SESSION_PREFIX}${randomUUID()}`
  try {
    if (conn.viewing) removeViewer(conn.viewing, conn.deliver)
    const rt = ensureRuntime(
      chatId,
      proj,
      'default',
      [],
      'intent',
      undefined,
      'interactive',
      resolveRunInitiatedBySubject(conn.subject),
    )
    rt.effectiveCwd = cwd.prepared.cwd
    bindIntentAgent(chatId, target.target.ref)
    setChatSession(proj, chatId, title)
    syncIntentSessionProjection({
      workspacePath: proj,
      sessionId: chatId,
      title,
      ownerId: intent.id,
    })
    setIntentSessionId(intent.id, chatId)
    registerPendingIntentLink(chatId, intent.id)
    conn.viewing = chatId
    addViewer(chatId, conn.deliver)
    conn.send({
      type: 'session_selected',
      workspaceName: pathToName(proj)!,
      sessionId: chatId,
      title,
      mode: 'default',
      history: [],
      status: 'idle',
      vendor: resolveSessionVendor(chatId),
      agentSwitch: agentSwitchFor(chatId),
    })
    ctx.broadcastIntents(proj)
    sendBaselineNotice(conn, intent.id, cwd.prepared.baselineDrift)
    await ctx.launchRun(rt, input.prompt, input.images)
  } catch (err) {
    clearPendingIntentLink(chatId)
    removeRuntime(chatId)
    try {
      deleteChatSession(proj, chatId)
    } catch {
      /* no persisted chat */
    }
    setIntentSessionId(intent.id, null)
    conn.send({
      type: 'error',
      error: { code: 'intent.startSessionFailed', params: { detail: String(err) } },
    })
    ctx.broadcastIntents(proj)
  }
}

// ---- Handlers ----

export const listIntentsHandler: Handler<'list_intents'> = (_ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  conn.send({
    type: 'intents',
    workspaceName: pathToName(proj)!,
    items: enrichRunStatus(listIntents(proj, msg.status)),
    sddEnabled: getSddEnabled(proj),
    specReviewRequired: getSpecReviewRequired(proj),
  })
}

/**
 * Resolve the `base_branch` a create request asks for, from the ONE source it
 * named. A delivery contributes only its id: the branch is read here from this
 * workspace's own delivery record, so a client cannot assert a branch mapping
 * the ledger disagrees with. A branch contributes its (trimmed) name.
 *
 * Every rejection leaves nothing behind because it runs BEFORE the insert — the
 * spec's "a refused create must not leave half an intent" is structural here,
 * not a cleanup path. `undefined` means "no explicit choice", which the store
 * primitive turns into the workspace base branch.
 */
function resolveCreateBaseBranch(
  workspacePath: string,
  base: CreateIntentBase | undefined,
): { ok: true; baseBranch: string | undefined } | { ok: false; code: UiErrorCode } {
  if (!base) return { ok: true, baseBranch: undefined }
  if (base.kind === 'branch') {
    const branch = base.branch.trim()
    if (!branch) return { ok: false, code: 'intent.baseBranchRequired' }
    return { ok: true, baseBranch: branch }
  }
  const delivery = getDelivery(base.deliveryId)
  if (!delivery || delivery.workspaceName !== pathToName(workspacePath)) {
    return { ok: false, code: 'intent.deliveryContextUnknown' }
  }
  const branchName = normalizeBranchName(delivery.branchName)
  if (!delivery.branchReady || branchName === null) {
    return { ok: false, code: 'delivery.guard.branchNotReady' }
  }
  return { ok: true, baseBranch: branchName }
}

/**
 * `create_intent` handler — register ONE intent and, when the request carries
 * content, continue straight into its owner communication session.
 *
 * The two steps are one handler rather than two round-trips so the session's
 * first prompt is built from the record just written (its id, content and base),
 * and so a launch failure is unwound by the single owner-session path every
 * other launcher already uses. The intent itself survives that unwind: it is a
 * persisted fact the user can retry or delete from the detail page, and rolling
 * it back would discard the content they just typed.
 *
 * Without content this stays exactly the pre-existing blank registration —
 * that is what the older client and the "+" placeholder path still do.
 *
 * Choosing a DELIVERY as the base means choosing the delivery, not just its
 * branch name: the association edge is written here too, so the PR target, the
 * dependency gate and the session's delivery context all resolve in that
 * delivery's context from the first moment — with no second "link to delivery"
 * round trip the user has to remember. Regardless of whether content was typed:
 * a blank registration that silently kept the branch but dropped the edge would
 * be exactly the corner state this removes.
 */
export const createIntent: Handler<'create_intent'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj || !hasWorkspace(proj)) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const base = resolveCreateBaseBranch(proj, msg.base)
  if (!base.ok) {
    conn.send({ type: 'error', error: { code: base.code } })
    return
  }
  const content = msg.content?.trim() ?? ''
  let intent: Intent
  try {
    intent = createEmptyIntent(proj, conn.subject ?? 'system', {
      content,
      baseBranch: base.baseBranch,
    })
  } catch (err) {
    conn.send({
      type: 'error',
      error: { code: 'intent.createFailed', params: { detail: String(err) } },
    })
    return
  }
  if (msg.base?.kind === 'delivery') {
    try {
      // The pair cannot already exist — the intent id was minted a statement ago
      // — so the primitive's "already linked" verdict is unreachable here and
      // there is nothing for this caller to report about it. The branch handed
      // over is the one the ledger itself resolved above, never the client's.
      insertIntentDelivery(msg.base.deliveryId, intent.id, base.baseBranch ?? null, {
        operationType: 'intent_linked',
        summary: `关联意图: ${intent.title.trim() || intent.id}`,
        actor: conn.subject ?? 'system',
      })
    } catch (err) {
      conn.send({
        type: 'error',
        error: { code: 'intent.createFailed', params: { detail: String(err) } },
      })
      // Same rule as a failed session launch: the intent is a persisted fact the
      // user can retry from or delete, so it stays — but the list still owes the
      // row it does not know about yet.
      ctx.broadcastIntents(proj)
      return
    }
    // Re-read so the receipt, the list broadcast and the first prompt all carry
    // `linkedDeliveries` — the creation is only "with a delivery" if what comes
    // back says so.
    intent = getIntent(intent.id) ?? intent
    // The delivery detail renders its associated intents from the same edge, so
    // the write has to reach that side too — same double broadcast
    // `link_intent_to_delivery` does.
    ctx.broadcastDeliveries(proj)
  }
  conn.send({ type: 'create_intent_result', workspaceName: pathToName(proj)!, intent })
  if (!content) {
    ctx.broadcastIntents(proj)
    return
  }
  // The session path broadcasts on its own (both on success and on unwind), so
  // the blank path above owns the only extra broadcast.
  await bindAndLaunchIntentSession(ctx, conn, {
    proj,
    intent,
    title: intent.title,
    // `content` is already the intent's own content, so the builder's preamble
    // carries it — the user-input block only points back at it.
    prompt: buildIntentSessionFirstPrompt(intent, CREATE_INTENT_REFINE_INSTRUCTION),
  })
}

export const startIntentSession: Handler<'start_intent_session'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  const intent = getIntent(msg.intentId)
  if (!proj || !intent || resolveWorkspaceRoot(intent.workspaceName) !== proj) {
    conn.send({ type: 'error', error: { code: intent ? 'workspace.unknown' : 'intent.notFound' } })
    return
  }
  if (!msg.text.trim() && (!msg.images || msg.images.length === 0)) return
  if (intent.intentSessionId) {
    conn.send({ type: 'error', error: { code: 'intent.sessionAlreadyBound' } })
    return
  }
  await bindAndLaunchIntentSession(ctx, conn, {
    proj,
    intent,
    title: intent.title,
    prompt: buildIntentSessionFirstPrompt(intent, msg.text),
    images: msg.images,
  })
}

export const openIntentSession: Handler<'open_intent_session'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj || !hasWorkspace(proj)) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!hasWorkspace(proj)) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  // The intent role's target, resolved once up front: an OPEN that has to create
  // (or first-bind) a session needs it, a plain resume of an already-bound session
  // does not — so a broken group config never blocks reopening existing work.
  const target = intentAgentTarget(proj)

  // If a specific sessionId was requested, verify it exists for this project.
  // Otherwise, fall back to is_current (same as before).
  let chatId: string
  if (msg.sessionId) {
    const sessions = listChatSessions(proj)
    if (!sessions.some((s) => s.sessionId === msg.sessionId)) {
      conn.send({
        type: 'error',
        error: { code: 'intent.chatSessionNotFound', params: { sessionId: msg.sessionId } },
      })
      return
    }
    chatId = msg.sessionId
    // Make this session the default for future no-sessionId opens.
    setChatSession(proj, chatId)
    if (!getRuntime(chatId)) {
      const isPending = chatId.startsWith(PENDING_SESSION_PREFIX)
      const baseline = isPending ? [] : await loadHistory(proj, chatId).catch(() => [])
      ensureRuntime(chatId, proj, 'default', baseline, 'intent')
    }
  } else {
    // Resume the project's persisted comm session (is_current), or open a new one.
    const existing = getChatSession(proj)
    if (existing) {
      chatId = existing
      if (!getRuntime(chatId)) {
        const isPending = chatId.startsWith(PENDING_SESSION_PREFIX)
        const baseline = isPending ? [] : await loadHistory(proj, chatId).catch(() => [])
        ensureRuntime(chatId, proj, 'default', baseline, 'intent')
      }
    } else {
      // A brand-new session is a creation: refuse it whole rather than create one
      // that cannot be bound to the configured (empty) group.
      if (!target.ok) {
        conn.send({ type: 'error', error: groupUnavailableError(target.groupRef) })
        return
      }
      chatId = `${PENDING_SESSION_PREFIX}${randomUUID()}`
      ensureRuntime(chatId, proj, 'default', [], 'intent')
      setChatSession(proj, chatId)
    }
  }
  // One binding step for all three branches, BEFORE the projection write, the
  // `session_selected` reply and any run: a session created here (or one that
  // never got a binding) adopts the current intent agent; a session that already
  // carries one resumes on it. Whether the runtime had to be restored is
  // irrelevant to the binding — an in-memory runtime is not a binding fact.
  const bound = ensureIntentAgentBinding(chatId, target)
  if (!bound.ok) {
    conn.send({ type: 'error', error: groupUnavailableError(bound.groupRef) })
    return
  }
  // Stop viewing whatever this connection had open — after every refusal above, so
  // a rejected open never leaves the connection watching nothing.
  if (conn.viewing) removeViewer(conn.viewing, conn.deliver)
  const rt = getRuntime(chatId)
  if (!rt) {
    conn.send({ type: 'error', error: { code: 'intent.chatOpenFailed' } })
    return
  }
  // Reopen the comm session in its intent's directory when it has one. A comm
  // session that owns no intent yet (a brand-new "New Intent" conversation) has
  // no worktree to bind and stays in the workspace — there is no intent id to
  // compute a path from, and creating one before the intent exists would leave
  // an orphan directory behind.
  const ownerIntentId = findIntentIdByAnySessionId(chatId)
  if (ownerIntentId) rt.effectiveCwd = existingIntentSessionCwd(proj, ownerIntentId)
  conn.viewing = chatId
  touchWorkspace(proj, Date.now())
  // Resolve the session title from the store; fall back to 'New Intent' for
  // brand-new sessions whose title is still null.
  const dbSessions = listChatSessions(proj)
  const dbSession = dbSessions.find((s) => s.sessionId === chatId)
  const realTitle = dbSession?.title ?? 'New Intent'
  syncIntentSessionProjection({ workspacePath: proj, sessionId: chatId, title: realTitle })
  conn.send({
    type: 'session_selected',
    workspaceName: pathToName(proj)!,
    sessionId: chatId,
    title: realTitle,
    mode: 'default',
    history: rt.baseline,
    status: rt.status,
    vendor: resolveSessionVendor(chatId),
    agentSwitch: agentSwitchFor(chatId),
  })
  for (const e of rt.buffer) conn.send(e)
  addViewer(chatId, conn.deliver)

  // (A) Send the intent list IMMEDIATELY so the panel renders without
  // waiting on reconciliation. runStatus comes from the live registry / cache
  // (enrichRunStatus); the expensive part — judging dead work sessions — runs in
  // the background below and re-broadcasts the refreshed list once it settles.
  conn.send({
    type: 'intents',
    workspaceName: pathToName(proj)!,
    items: enrichRunStatus(listIntents(proj)),
    sddEnabled: getSddEnabled(proj),
    specReviewRequired: getSpecReviewRequired(proj),
  })
  conn.send({ type: 'workflow_status', status: getWorkflowStatus(proj) })

  // Reconcile in_progress intents in the background: for each, check
  // liveness and auto-complete if the process is dead but the judge confirms
  // done. Never blocks the list send above.
  const inProgReqs = listIntents(proj).filter((r) => r.status === 'in_progress')
  // (B) Skip a intent whose CURRENT dead session was already judged (same
  // verdict, saved LLM call). Live processes and brand-new session ids fall
  // through and still get (re)judged.
  const toReconcile = inProgReqs.filter((r) => {
    const dead = !(r.lastWorkSessionId && isRunning(r.lastWorkSessionId))
    if (!dead) return true
    return !r.lastWorkSessionId || getJudgedSession(r.id) !== r.lastWorkSessionId
  })
  if (toReconcile.length > 0) {
    const signal = new AbortController()
    const sessionById = new Map(inProgReqs.map((r) => [r.id, r.lastWorkSessionId]))
    void reconcileInProgress(
      toReconcile,
      proj,
      {
        isRunning,
        getGitBranchMode,
        getWorktreePath,
        loadTranscriptMessages: (p, sid, count) => loadLastAssistantMessages(p, sid, count),
        judgeCompletion,
        commitAndPush,
        updateStatus,
      },
      signal.signal,
    )
      .then((reconciled) => {
        if (reconciled.length === 0) return
        for (const r of reconciled) {
          // Cache the derived runStatus for enrichRunStatus. Auto-completed items
          // left in_progress, so their entry won't be read again.
          cacheRunStatus(r.intentId, r.runStatus)
          // Record the dead session we judged so (B) can skip it next time; a
          // still-running process keeps being re-derived instead.
          const sid = sessionById.get(r.intentId)
          if (sid && r.runStatus !== 'running') setJudgedSession(r.intentId, sid)
        }
        // Push the refreshed list (updated runStatus + any auto-completes).
        ctx.broadcastIntents(proj)
      })
      .catch((err) => {
        console.warn(`[c3:reconcile] 对账异常: ${err instanceof Error ? err.message : String(err)}`)
      })
  }
}

/**
 * Open an intent's spec-authoring session (`spec_session_id`) for read-only
 * viewing in the detail's `spec session` tab. Mirrors {@link openIntentSession}'s
 * runtime-restore path but for the `'spec'` kind: if the runtime was dropped
 * (process restart / GC), reload its transcript, re-confine writes to the spec
 * directory, and re-pin the spec agent. No intents list / reconcile side-effects.
 */
export const openSpecSession: Handler<'open_spec_session'> = async (_ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const intent = getIntent(msg.intentId)
  if (!intent) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  const chatId = intent.specSessionId
  if (!chatId) {
    conn.send({
      type: 'error',
      error: { code: 'intent.chatSessionNotFound', params: { sessionId: '' } },
    })
    return
  }
  // Stop viewing whatever this connection had open.
  if (conn.viewing) removeViewer(conn.viewing, conn.deliver)
  if (!getRuntime(chatId)) {
    const isPending = chatId.startsWith(PENDING_SESSION_PREFIX)
    const baseline = isPending ? [] : await loadHistory(proj, chatId).catch(() => [])
    const restored = ensureRuntime(chatId, proj, getDefaultMode(proj), baseline, 'spec')
    // Restore the write-confinement gate (writes limited to the spec directory)
    // and re-pin the spec agent so a reopened spec session keeps its identity.
    // The stored spec path is absolute (centralized root, outside the workspace).
    if (intent.specPath) restored.specDir = dirname(resolveSpecFileAbs(proj, intent.specPath))
    // Reopen the session in the directory it was authored in. Reuse only — a
    // reopen creates no worktree, fetches nothing and blocks nothing; the
    // admission a new turn needs runs in `launchSpecSession`.
    restored.effectiveCwd = existingIntentSessionCwd(proj, intent.id)
    // Re-pin the spec agent (a group re-pins as its group ref). An unusable spec
    // group changes nothing here: reopening is a READ of an existing session, so it
    // keeps whatever binding it already carries and the configuration error is
    // reported where it matters — the next launch.
    const specTarget = sessionAgentTargetForRole('spec', proj)
    if (specTarget.ok) setSessionAgent(chatId, specTarget.target.ref)
  }
  const rt = getRuntime(chatId)
  if (!rt) {
    conn.send({ type: 'error', error: { code: 'intent.chatOpenFailed' } })
    return
  }
  conn.viewing = chatId
  touchWorkspace(proj, Date.now())
  conn.send({
    type: 'session_selected',
    workspaceName: pathToName(proj)!,
    sessionId: chatId,
    title: intent.title,
    mode: rt.mode,
    history: rt.baseline,
    status: rt.status,
    vendor: resolveSessionVendor(chatId),
    agentSwitch: agentSwitchFor(chatId),
  })
  for (const e of rt.buffer) conn.send(e)
  addViewer(chatId, conn.deliver)
}

/**
 * Open an intent's spec-REVIEW session (`spec_review_session_id`) for read-only
 * viewing. Mirrors {@link openSpecSession}, with two deliberate differences: the
 * restored runtime is `'spec_review'` (so it can never inherit the author's
 * directory write grant), and it carries the review binding facts — the reviewed
 * intent plus the fingerprint the conclusion was produced against, re-derived
 * from the stored conclusion — so a follow-up turn on a reopened review session
 * still submits against the version it judged, never silently against a newer one.
 */
export const openSpecReviewSession: Handler<'open_spec_review_session'> = async (
  _ctx,
  conn,
  msg,
) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const intent = getIntent(msg.intentId)
  if (!intent) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  const chatId = intent.specReviewSessionId
  if (!chatId) {
    conn.send({
      type: 'error',
      error: { code: 'intent.chatSessionNotFound', params: { sessionId: '' } },
    })
    return
  }
  if (conn.viewing) removeViewer(conn.viewing, conn.deliver)
  if (!getRuntime(chatId)) {
    const isPending = chatId.startsWith(PENDING_SESSION_PREFIX)
    const baseline = isPending ? [] : await loadHistory(proj, chatId).catch(() => [])
    const restored = ensureRuntime(chatId, proj, getDefaultMode(proj), baseline, 'spec_review')
    // Same reuse-only rule as the author's reopen.
    restored.effectiveCwd = existingIntentSessionCwd(proj, intent.id)
    restored.specReviewIntentId = intent.id
    // Prefer the fingerprint the stored conclusion is bound to; with no
    // conclusion yet, the spec's current content is what this session was
    // launched against. A null here leaves the runtime unlaunchable by design —
    // `launchRun` throws rather than binding an unbounded submit tool.
    const fingerprint =
      intent.specReviewFingerprint ?? readSpecFingerprint(proj, intent.specPath) ?? undefined
    restored.specReviewFingerprint = fingerprint
    // Same re-pin rule as the spec author's reopen: a group re-pins as its ref, and
    // an unusable group leaves the existing binding untouched.
    const reviewTarget = sessionAgentTargetForRole('spec_review', proj)
    if (reviewTarget.ok) setSessionAgent(chatId, reviewTarget.target.ref)
  }
  const rt = getRuntime(chatId)
  if (!rt) {
    conn.send({ type: 'error', error: { code: 'intent.chatOpenFailed' } })
    return
  }
  conn.viewing = chatId
  touchWorkspace(proj, Date.now())
  conn.send({
    type: 'session_selected',
    workspaceName: pathToName(proj)!,
    sessionId: chatId,
    title: intent.title,
    mode: rt.mode,
    history: rt.baseline,
    status: rt.status,
    vendor: resolveSessionVendor(chatId),
    agentSwitch: agentSwitchFor(chatId),
    // State the kind and owner explicitly: this reply can arrive without a list
    // row to read them from (the intent detail's review tab), and the client's
    // read-only gate plus jump-to-source both key on the session's REAL kind.
    sessionKind: 'spec_review',
    ownerKind: 'intent',
    ownerId: intent.id,
  })
  for (const e of rt.buffer) conn.send(e)
  addViewer(chatId, conn.deliver)
}

export const newIntentSession: Handler<'new_intent_session'> = (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const target = intentAgentTarget(proj)
  if (!target.ok) {
    conn.send({ type: 'error', error: groupUnavailableError(target.groupRef) })
    return
  }
  // Open a brand-new comm session: setChatSession resets the prior is_current
  // row to 0 and marks this one current, so a refresh / reconnect via
  // open_intent_session resumes THIS session.
  if (conn.viewing) removeViewer(conn.viewing, conn.deliver)
  const chatId = `${PENDING_SESSION_PREFIX}${randomUUID()}`
  const rt = ensureRuntime(
    chatId,
    proj,
    'default',
    [],
    'intent',
    undefined,
    'interactive',
    resolveRunInitiatedBySubject(conn.subject),
  )
  bindIntentAgent(chatId, target.target.ref)
  setChatSession(proj, chatId)
  syncIntentSessionProjection({ workspacePath: proj, sessionId: chatId, title: 'New Intent' })
  conn.viewing = chatId
  touchWorkspace(proj, Date.now())
  addViewer(chatId, conn.deliver)
  conn.send({
    type: 'session_selected',
    workspaceName: pathToName(proj)!,
    sessionId: chatId,
    title: 'New Intent',
    mode: 'default',
    history: [],
    status: rt.status,
    vendor: resolveSessionVendor(chatId),
    agentSwitch: agentSwitchFor(chatId),
  })
  conn.send({
    type: 'intents',
    workspaceName: pathToName(proj)!,
    items: enrichRunStatus(listIntents(proj)),
    sddEnabled: getSddEnabled(proj),
    specReviewRequired: getSpecReviewRequired(proj),
  })
  conn.send({ type: 'workflow_status', status: getWorkflowStatus(proj) })
}

export const refineIntent: Handler<'refine_intent'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  const target = intentAgentTarget(proj)
  if (!target.ok) {
    conn.send({ type: 'error', error: groupUnavailableError(target.groupRef) })
    return
  }
  // Same intent directory the comm / spec / review / work sessions share.
  const cwd = prepareIntentSessionWorktree(proj, req)
  if (!cwd.ok) {
    conn.send({ type: 'error', error: intentWorktreeError(cwd.failure) })
    return
  }
  // Restart the comm session as a fresh one seeded with this intent.
  if (conn.viewing) removeViewer(conn.viewing, conn.deliver)
  const chatId = `${PENDING_SESSION_PREFIX}${randomUUID()}`
  const rt = ensureRuntime(
    chatId,
    proj,
    'default',
    [],
    'intent',
    undefined,
    'interactive',
    resolveRunInitiatedBySubject(conn.subject),
  )
  rt.effectiveCwd = cwd.prepared.cwd
  bindIntentAgent(chatId, target.target.ref)
  setChatSession(proj, chatId, req.title)
  syncIntentSessionProjection({
    workspacePath: proj,
    sessionId: chatId,
    title: req.title,
    ownerId: req.id,
  })
  conn.viewing = chatId
  addViewer(chatId, conn.deliver)
  conn.send({
    type: 'session_selected',
    workspaceName: pathToName(proj)!,
    sessionId: chatId,
    title: req.title,
    mode: 'default',
    history: [],
    status: 'idle',
    vendor: resolveSessionVendor(chatId),
    agentSwitch: agentSwitchFor(chatId),
  })
  conn.send({
    type: 'intents',
    workspaceName: pathToName(proj)!,
    items: enrichRunStatus(listIntents(proj)),
    sddEnabled: getSddEnabled(proj),
    specReviewRequired: getSpecReviewRequired(proj),
  })
  // Link the pending refine session to this intent so the resident `run:bound`
  // subscription backfills `intent_session_id` onto the intent on first bind,
  // making the comm/refine conversation reopenable from the intent detail.
  registerPendingIntentLink(chatId, req.id)
  sendBaselineNotice(conn, req.id, cwd.prepared.baselineDrift)
  const firstPrompt = `开始完善已存在意图 ${req.id}(当前状态:${req.status})。标题:${req.title}。当前内容:${req.content}。请阅读相关项目资料后,与我确认拆解/补充,定稿后调用 save_intents 并在该条目上回填 id="${req.id}" 以原地更新原意图(切勿新建重复项)。若该意图已处于 in_progress、reviewing 或 done 则无法修改,请告知我。`
  try {
    await ctx.launchRun(rt, firstPrompt)
  } catch (err) {
    clearPendingIntentLink(chatId)
    throw err
  }
}

/**
 * `reset_intent_session` handler — start a FRESH comm/refine session seeded with
 * the user's new input + the intent's current content, replacing the prior
 * `intent_session_id` (re-linked on first bind via the resident `run:bound`
 * subscription). The escape hatch for a context-rotted refine conversation after
 * the intent changed. Mirrors {@link refineIntent} but injects the user's steering
 * input ahead of the intent content.
 */
export const resetIntentSession: Handler<'reset_intent_session'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  const target = intentAgentTarget(proj)
  if (!target.ok) {
    conn.send({ type: 'error', error: groupUnavailableError(target.groupRef) })
    return
  }
  const cwd = prepareIntentSessionWorktree(proj, req)
  if (!cwd.ok) {
    conn.send({ type: 'error', error: intentWorktreeError(cwd.failure) })
    return
  }
  // Restart the comm session as a fresh one seeded with this intent + new input.
  if (conn.viewing) removeViewer(conn.viewing, conn.deliver)
  const chatId = `${PENDING_SESSION_PREFIX}${randomUUID()}`
  const rt = ensureRuntime(
    chatId,
    proj,
    'default',
    [],
    'intent',
    undefined,
    'interactive',
    resolveRunInitiatedBySubject(conn.subject),
  )
  rt.effectiveCwd = cwd.prepared.cwd
  bindIntentAgent(chatId, target.target.ref)
  setChatSession(proj, chatId, req.title)
  syncIntentSessionProjection({
    workspacePath: proj,
    sessionId: chatId,
    title: req.title,
    ownerId: req.id,
  })
  conn.viewing = chatId
  touchWorkspace(proj, Date.now())
  addViewer(chatId, conn.deliver)
  conn.send({
    type: 'session_selected',
    workspaceName: pathToName(proj)!,
    sessionId: chatId,
    title: req.title,
    mode: 'default',
    history: [],
    status: 'idle',
    vendor: resolveSessionVendor(chatId),
    agentSwitch: agentSwitchFor(chatId),
  })
  conn.send({
    type: 'intents',
    workspaceName: pathToName(proj)!,
    items: enrichRunStatus(listIntents(proj)),
    sddEnabled: getSddEnabled(proj),
    specReviewRequired: getSpecReviewRequired(proj),
  })
  // Link the pending refine session to this intent so the resident `run:bound`
  // subscription replaces `intent_session_id` with the real comm session id on
  // first bind, making the new conversation reopenable from the intent detail.
  registerPendingIntentLink(chatId, req.id)
  sendBaselineNotice(conn, req.id, cwd.prepared.baselineDrift)
  try {
    await ctx.launchRun(rt, buildResetIntentPrompt(req, msg.userInput))
  } catch (err) {
    clearPendingIntentLink(chatId)
    throw err
  }
}

/**
 * `discussion_to_intent` handler — bridge a concluded discussion into the intent
 * ledger with the SAME two steps as the "add intent" path: first persist an empty
 * `draft` intent ({@link createEmptyIntent}, so the conversion is visible in the
 * list before the agent saves anything), then start an intent-communication
 * session **owned by that intent** whose first turn carries the discussion title
 * + conclusion ({@link bindAndLaunchIntentSession}). The created intent is echoed
 * as `create_intent_result` so the console selects it and lands on its
 * intent-session tab, exactly as after a manual creation.
 *
 * Rejections (missing / non-`completed` / conclusion-less discussion, unknown
 * workspace, unavailable store) all happen BEFORE the intent is created, so a
 * refused conversion leaves nothing behind. A failed launch keeps the intent
 * (the session is unwound) — the user cancels or deletes it by hand.
 */
export const discussionToIntent: Handler<'discussion_to_intent'> = async (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const discussion = getDiscussion(msg.discussionId)
  if (!discussion) {
    conn.send({ type: 'error', error: { code: 'discussion.notFound' } })
    return
  }
  if (discussion.status !== 'completed' || !discussion.conclusion) {
    conn.send({ type: 'error', error: { code: 'discussion.notConcludable' } })
    return
  }
  const proj = resolveWorkspaceRoot(discussion.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: discussion.workspaceName } },
    })
    return
  }
  // Step 1 — the placeholder intent, created exactly like `create_intent` does
  // (title `new intent`, P2, draft, empty content) so both paths share one
  // creation primitive and the ledger shows the conversion straight away.
  let intent: Intent
  try {
    intent = createEmptyIntent(proj, conn.subject ?? 'system')
  } catch (err) {
    conn.send({
      type: 'error',
      error: { code: 'intent.createFailed', params: { detail: String(err) } },
    })
    return
  }
  conn.send({ type: 'create_intent_result', workspaceName: pathToName(proj)!, intent })
  // Step 2 — bind an intent-owned comm session to it, seeded with the conclusion.
  // The session keeps the discussion title so it stays recognizable in the list.
  const userInput = `基于以下讨论结论拆分出可验证的需求条目。\n讨论:${discussion.title}\n结论:${discussion.conclusion}`
  await bindAndLaunchIntentSession(ctx, conn, {
    proj,
    intent,
    title: discussion.title,
    prompt: buildIntentSessionFirstPrompt(intent, userInput),
  })
}

// ── Intent-communication-session CRUD (session-collection upgrade) ──

export const listIntentSessions: Handler<'list_intent_sessions'> = (_ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const items = listChatSessions(proj)
  const runStates: Record<string, 'running'> = {}
  let found = false
  for (const it of items) {
    if (isRunning(it.sessionId)) {
      runStates[it.sessionId] = 'running'
      found = true
    }
  }
  conn.send({
    type: 'intent_sessions',
    workspaceName: pathToName(proj)!,
    items,
    runStates: found ? runStates : undefined,
  })
}

export const renameIntentSession: Handler<'rename_intent_session'> = (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  try {
    renameChatSession(msg.sessionId, msg.title)
    updateRealRowTitle(msg.sessionId, resolveSessionVendor(msg.sessionId), msg.title)
    ctx.broadcastIntentSessions(proj)
  } catch (err) {
    conn.send({
      type: 'error',
      error: { code: 'intent.renameChatSessionFailed', params: { detail: String(err) } },
    })
  }
}

export const deleteIntentSession: Handler<'delete_intent_session'> = (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  try {
    // Remove runtime (abort + drop) BEFORE the db row so no stale runtime lingers.
    removeRuntime(msg.sessionId)
    deleteChatSession(proj, msg.sessionId)
    deleteByVendorId(resolveSessionVendor(msg.sessionId), msg.sessionId)
    if (conn.viewing === msg.sessionId) conn.viewing = null
    ctx.broadcastIntentSessions(proj)
    ctx.broadcastStatuses()
  } catch (err) {
    conn.send({
      type: 'error',
      error: { code: 'intent.deleteChatSessionFailed', params: { detail: String(err) } },
    })
  }
}

/**
 * Delete one session's native transcript, dispatched on the session's REAL
 * vendor. Only a vendor whose session store reports a delete ability owns a
 * transcript c3 may remove; Codex reports `none`, so its JSONL under
 * `~/.codex/sessions/` stays on disk and c3 drops just its own references.
 * Handing a Codex session id to the Claude SDK is what raised
 * "Session not found" and aborted the whole intent delete.
 *
 * Failures are swallowed (logged): a transcript that is already gone — or any
 * other vendor-store hiccup — must not stop c3 from dropping the session's own
 * records.
 */
async function removeSessionTranscript(
  vendor: VendorId,
  workspacePath: string,
  sessionId: string,
): Promise<void> {
  if (!canDeleteSession(vendor)) return
  try {
    // Claude is the only delete-capable vendor today; `removeSession` is its
    // store's implementation. A future delete-capable vendor dispatches here.
    if (vendor === 'claude') await removeSession(workspacePath, sessionId)
  } catch (err) {
    warnSessionCleanup(sessionId, 'transcript 删除', err)
  }
}

/** One line per swallowed cleanup failure, naming the step that gave up. */
function warnSessionCleanup(sessionId: string, step: string, err: unknown): void {
  console.warn(
    `[c3:intent] 会话清理步骤失败，继续后续清理: ${step} ${sessionId} — ${err instanceof Error ? err.message : String(err)}`,
  )
}

/**
 * Run one step of a session's teardown behind its own fence. Each step is
 * independent because the intent's own records are deleted unconditionally
 * afterwards: a step that throws must not skip the steps behind it, or c3 keeps
 * session rows pointing at an intent that no longer exists — orphans the user
 * can neither see nor clean up.
 */
function fenceSessionCleanup(sessionId: string, step: string, run: () => void): void {
  try {
    run()
  } catch (err) {
    warnSessionCleanup(sessionId, step, err)
  }
}

export const deleteIntent: Handler<'delete_intent'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const intent = getIntent(msg.intentId)
  if (!intent || resolveWorkspaceRoot(intent.workspaceName) !== proj) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }

  const sessionIds = new Set<string>()
  if (intent.intentSessionId) sessionIds.add(intent.intentSessionId)
  if (intent.specSessionId) sessionIds.add(intent.specSessionId)
  if (intent.specReviewSessionId) sessionIds.add(intent.specReviewSessionId)
  for (const session of listIntentWorkSessions(intent.id)) sessionIds.add(session.sessionId)

  for (const sessionId of sessionIds) {
    // Cleanup is best-effort and fenced step by step, not per session: one step
    // that refuses to run must strand neither the session's own c3 rows nor the
    // intent's db records and git resources (the human would be stuck retrying a
    // delete that always fails, or left with rows pointing at a deleted intent).
    let vendor: VendorId | null = null
    try {
      vendor = resolveSessionVendor(sessionId)
    } catch (err) {
      warnSessionCleanup(sessionId, '供应商解析', err)
    }
    // Remove runtime (abort + drop) BEFORE the db row so no stale runtime lingers.
    fenceSessionCleanup(sessionId, '运行时移除', () => removeRuntime(sessionId))
    if (vendor) await removeSessionTranscript(vendor, proj, sessionId)
    fenceSessionCleanup(sessionId, '沟通会话行删除', () => deleteChatSession(proj, sessionId))
    // Vendor unresolved: sweep every vendor's projection key, since the row is
    // keyed by (vendor, sessionId) and must not outlive the intent either way.
    for (const v of vendor ? [vendor] : VENDOR_IDS)
      fenceSessionCleanup(sessionId, '会话投影删除', () => deleteByVendorId(v, sessionId))
    if (conn.viewing === sessionId) conn.viewing = null
  }

  try {
    removeIntentGitResources(proj, intent.id, intent.branchName)
    deleteIntentRecords(intent.id)
    ctx.broadcastIntents(proj)
    ctx.broadcastIntentSessions(proj)
    ctx.broadcastStatuses()
  } catch (err) {
    conn.send({
      type: 'error',
      error: { code: 'intent.deleteFailed', params: { detail: String(err) } },
    })
  }
}

export const startDevelopment: Handler<'start_development'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  const result = await launchWorkSession(
    proj,
    msg.intentId,
    { launchRun: ctx.launchRun, broadcastIntents: ctx.broadcastIntents },
    (stage) =>
      conn.send({
        type: 'dev_launch_progress',
        intentId: msg.intentId,
        stage: stage as DevLaunchStage,
      }),
    conn.subject,
    // The delivery context and the one-shot dependency-gate override travel
    // together: both are decisions this request makes, and neither is persisted
    // as a standing permission.
    { deliveryId: msg.deliveryId, forceDependencyGate: msg.forceDependencyGate },
  )
  if (!result.success) {
    conn.send({
      type: 'error',
      error: {
        code: result.code as UiErrorCode,
        ...(result.params ? { params: result.params } : {}),
        // Only the worktree-create failure carries one; gate rejections keep
        // their own precise copy and send no guidance at all.
        ...(result.guidance ? { guidance: result.guidance } : {}),
      },
    })
    return
  }
  // The session started; the worktree it started in just is not on the newest
  // baseline. Said, not enforced — the repairs stay the user's to trigger.
  if (result.baselineNotice) conn.send(result.baselineNotice)
}

/**
 * How long a restart waits for the live session it is replacing to actually
 * settle (fire `run:settled`) after `stopRun`. The abort only SIGNALS the run;
 * teardown completes the settle, and the new session must not be created while
 * the old one is still tearing down (that would momentarily leave two live work
 * sessions). Bounded so a stuck teardown refuses the restart rather than
 * hanging the connection.
 */
const RESTART_SETTLE_TIMEOUT_MS = 30_000

/**
 * `restart_work_session` handler — hand a spent work session off to a NEW one.
 *
 * The prompt is required and seeded as the new session's first turn (replacing
 * the intent body; the dependency and spec-path notes are still appended).
 * The old session is stopped first only when it is actually LIVE:
 *
 *   - idle  → no stop, no wait: an idle session has no in-flight run, so no
 *             `run:settled` will ever fire and waiting would always time out.
 *   - live  → mark it as restarting (so its settle skips the delivery-side
 *             cleanup), abort it, and wait for its `run:settled` before creating
 *             the new run. The marker is cleared on a timeout so a restart that
 *             was refused leaves the old run to settle normally.
 *
 * The rebind is the existing pending→intent link: `lastWorkSessionId` changes
 * only on a successful first bind, so a launch that fails before binding leaves
 * the intent on the old session — never a half-bound state.
 */
export const restartWorkSession: Handler<'restart_work_session'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  // Terminal intents have no forward edge; the entry is not offered for them and
  // the server refuses a direct request the same way Start Work would.
  if (req.status === 'done' || req.status === 'cancelled') {
    conn.send({
      type: 'error',
      error: { code: 'intent.cannotStartDev', params: { status: req.status } },
    })
    return
  }
  if (msg.prompt.trim() === '') {
    conn.send({ type: 'error', error: { code: 'intent.restartPromptRequired' } })
    return
  }
  const oldSessionId = req.lastWorkSessionId
  if (!oldSessionId) {
    conn.send({ type: 'error', error: { code: 'intent.restartNoWorkSession' } })
    return
  }

  // Only a LIVE old session is stopped. An idle one has no in-flight run, so
  // stopping would be a no-op and waiting for its settle would always time out.
  if (isRunning(oldSessionId)) {
    markSessionRestarting(oldSessionId)
    stopRun(oldSessionId)
    const settled = await waitForSessionSettled(
      ctx.eventBus,
      oldSessionId,
      RESTART_SETTLE_TIMEOUT_MS,
    )
    if (!settled) {
      // The old run is still tearing down; do NOT create a second live session
      // against it. Release the marker so the eventual settle runs its normal
      // cleanup (this restart never happened).
      clearSessionRestarting(oldSessionId)
      conn.send({ type: 'error', error: { code: 'intent.restartSettleTimeout' } })
      return
    }
  }

  const result = await launchWorkSession(
    proj,
    msg.intentId,
    { launchRun: ctx.launchRun, broadcastIntents: ctx.broadcastIntents },
    (stage) =>
      conn.send({
        type: 'dev_launch_progress',
        intentId: msg.intentId,
        stage: stage as DevLaunchStage,
      }),
    conn.subject,
    { restart: { prompt: msg.prompt, previousSessionId: oldSessionId } },
  )
  if (!result.success) {
    conn.send({
      type: 'error',
      error: {
        code: result.code as UiErrorCode,
        ...(result.params ? { params: result.params } : {}),
        ...(result.guidance ? { guidance: result.guidance } : {}),
      },
    })
    return
  }
  // Same notice as a normal start: the launch happened, the worktree just is
  // not on the newest baseline.
  if (result.baselineNotice) conn.send(result.baselineNotice)
}

export const updateIntentStatus: Handler<'update_intent_status'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(getIntent(msg.intentId)?.workspaceName ?? '')
  if (!isStoreAvailable() || !proj) {
    conn.send({
      type: 'error',
      error: { code: isStoreAvailable() ? 'intent.notFound' : 'intent.dbUnavailable' },
    })
    return
  }
  const result = await applyIntentStatusChange(proj, msg.intentId, msg.status, {
    broadcastIntents: ctx.broadcastIntents,
    publishStatusChanged: (input) => ctx.eventBus.publish('intent:status_changed', input),
    actor: conn.subject,
  })
  if (!result.success) {
    conn.send({
      type: 'error',
      error: {
        code: result.code as UiErrorCode,
        ...(result.params ? { params: result.params } : {}),
      },
    })
  }
}

/**
 * `update_intent_content` handler — the human inline-edit entry for an intent's
 * markdown body. Only `draft` / `todo` intents may be edited; every other status
 * (in_progress / done / cancelled / blocked / failed …) is rejected here so the
 * client-side button hiding is never the only gate. On success it updates only
 * `content` (+ `updated_at`), appends one `intent_updated` log (simple summary,
 * no before/after diff), re-broadcasts the intents list so the detail refills,
 * and re-sends this intent's `intent_logs_list` so an already-open changelog tab
 * picks up the new row.
 */
export const updateIntentContent: Handler<'update_intent_content'> = (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  if (req.status !== 'draft' && req.status !== 'todo') {
    conn.send({
      type: 'error',
      error: { code: 'intent.contentEditForbidden', params: { status: req.status } },
    })
    return
  }
  updateIntent(msg.intentId, { content: msg.content })
  safeInsertIntentLog(msg.intentId, 'intent_updated', '更新意图正文', conn.subject ?? 'system')
  const proj = resolveWorkspaceRoot(req.workspaceName)!
  ctx.broadcastIntents(proj)
  // Refresh the per-intent changelog cache for a changelog tab that was already
  // opened before this edit (it would otherwise keep stale logs until reselected).
  conn.send({
    type: 'intent_logs_list',
    intentId: msg.intentId,
    items: listIntentLogs(msg.intentId),
  })
}

export const setIntentAutomate: Handler<'set_intent_automate'> = (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  setAutomate(msg.intentId, msg.automate)
  const proj = resolveWorkspaceRoot(req.workspaceName)!
  ctx.broadcastIntents(proj)
  void markQueueDirty(proj)
}

/**
 * `start_intent_relay` handler — a human asking for ONE PR review / fix round.
 *
 * The relay's execution core (`runRelayPhase`) has always existed; what did not
 * was a way to ask for it. The queue's eligibility (`automate` + `status ===
 * 'reviewing'` + `needsReview` + cooldown + a concurrency slot) gates UNATTENDED
 * dispatch — nobody chose to spend the token, so the scheduler is conservative.
 * A click IS the choice, so none of those gates apply: a manually filed PR on an
 * `in_progress`, automation-off intent can be reviewed exactly like a queue-filed
 * one. That is the whole point of this entry point, and the reason `automate` and
 * `status` are deliberately absent from the checks below.
 *
 * The shape is "answer synchronously, then run for minutes":
 *
 *  1. admit — workspace, intent, branch mode, live PR, phase criterion. Each
 *     refusal leaves the ledger untouched and travels back on THIS connection as
 *     a localized `error` frame, because a click that did nothing must say why.
 *  2. preflight + claim, still synchronous. The claim is the SAME conditional
 *     occupancy write the queue uses, so "a round is already in flight" needs no
 *     second lock: the CAS refuses, and a racing tick and this handler can never
 *     both spend the same round.
 *  3. broadcast — the intent now reads as `pending` with a live placeholder.
 *     There is no dedicated response frame: not receiving `error` IS acceptance.
 *  4. run the rest asynchronously. A failure from here on is normally the session's
 *     own outcome, observed from the intent and the session UI. The single
 *     exception is a launch that bound NO session at all (`intent.relay.launchFailed`):
 *     with no session and no conclusion there is nothing anywhere to read, and the
 *     released placeholder would leave the click looking like it did nothing.
 *
 * The phase criterion is read from `@ccc/shared` and nowhere else, so the button
 * the user saw and the verdict here can never disagree. Its in-flight inputs are
 * recomputed from the CURRENT ledger (`deriveRelayPhaseInFlight`, the same rule
 * the queue kernel consumes) rather than trusted from whatever the client had
 * cached.
 *
 * Nothing the manual path can do grants merge authority: the round records no
 * queue provenance, so an `approved` conclusion writes its status and leaves the
 * PR a human's to merge.
 */
export const startIntentRelay: Handler<'start_intent_relay'> = async (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      // `path` is the placeholder the code declares and every locale renders;
      // passing the name under any other key leaves `{path}` literal on screen.
      error: { code: 'workspace.unknown', params: { path: msg.workspaceName } },
    })
    return
  }
  const req = getIntent(msg.intentId)
  // An id that belongs to another workspace reads as "not found" here, exactly as
  // it does at the MCP surface: the refusal never confirms what exists elsewhere.
  if (!req || resolveWorkspaceRoot(req.workspaceName) !== proj) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  // The relay reads, and a fix edits and pushes, the PR's head branch, which only
  // exists as a checked-out directory under an intent-level worktree.
  if (getGitBranchMode(proj) !== 'worktree') {
    conn.send({ type: 'error', error: { code: 'intent.relay.notWorktree' } })
    return
  }
  const hasActivePr = activeIntentPrs(req.prs).length > 0
  if (!hasActivePr) {
    conn.send({ type: 'error', error: { code: 'intent.relay.noActivePr' } })
    return
  }
  const trigger = resolveIntentRelayManualTrigger({
    gitBranchMode: 'worktree',
    hasActivePr,
    reviewStatus: req.reviewStatus,
    fixStatus: req.fixStatus,
    reviewFixRounds: req.reviewFixRounds,
    reviewInFlight: deriveRelayPhaseInFlight(req.reviewSessionId),
    fixInFlight: deriveRelayPhaseInFlight(req.fixSessionId),
  })
  const allowed = msg.phase === 'review' ? trigger.canStartReview : trigger.canStartFix
  if (!allowed) {
    conn.send({
      type: 'error',
      error: {
        // "Wait, something is running" and "there is nothing to start" are
        // different answers: the first is fixed by time, the second is not.
        code:
          trigger.blockedReason === 'inFlight'
            ? 'intent.relay.phaseInFlight'
            : 'intent.relay.phaseNotAllowed',
      },
    })
    return
  }

  // The environment a relay phase needs from whoever started it. A manual round
  // has no controller, so there is nothing to be disposed of and no queue state
  // to touch — the execution core only ever reads the workspace and broadcasts.
  const env: RelayPhaseEnv = {
    workspacePath: proj,
    hooks: { broadcastIntents: ctx.broadcastIntents },
    isDisposed: () => false,
  }

  // Everything up to and including the claim is synchronous, so by the time this
  // handler returns the user either has an `error` frame or an occupied phase.
  const admission = admitRelayPhase(env, msg.phase, manualRelayRound(msg.phase, req), req)
  if (!admission.ok) {
    conn.send({ type: 'error', error: relayAdmissionError(admission.failure) })
    return
  }

  // Accepted: the broadcast inside `admitRelayPhase` is the ack. The phase itself
  // runs for up to half an hour behind it.
  void runManualRelayPhase(env, req, admission.claimed)
    .then((settlement) => {
      // The ONE post-claim failure with nothing on screen to read it from: no
      // session ever bound, so no session page and no ledger row says what happened
      // and the button has already come back looking like the click did nothing.
      // A bound session's failure is visible where it happened, and a turn that
      // merely ended is not a failure at all — neither is reported.
      if (!settlement.launchFailed) return
      conn.send({
        type: 'error',
        error: {
          code: 'intent.relay.launchFailed',
          params: { detail: settlement.reason ?? 'unknown' },
        },
      })
    })
    .catch((err) => {
      // The executor settles its own failures; a throw that escapes it would leave
      // the placeholder held with nothing running, so it is logged loudly here
      // rather than swallowed. Deliberately no `error` frame: this connection was
      // answered long ago and the user is watching the session, not the toast.
      console.error(`[c3:manual-relay]「${req.title}」${msg.phase} 阶段异常:`, err)
    })
}

/**
 * The round a manual phase runs under — the same derivation the queue's kernel
 * makes, so the claim's compare-and-set and the prompt agree with the ledger.
 *
 * A review never moves the counter (it re-enters whatever round it is judging);
 * a fix either RESUMES the round a dead `pending` already claimed or takes the
 * next one. Hard-coding `0` or re-reading the counter after the claim would put
 * this path and the queue on two different round sequences.
 */
function manualRelayRound(phase: RelayPhase, req: Intent): number {
  if (phase === 'review') return req.reviewFixRounds
  return req.fixStatus === 'pending' ? req.reviewFixRounds : req.reviewFixRounds + 1
}

/** One admission refusal as the `UiError` the caller localizes. */
function relayAdmissionError(failure: RelayAdmissionFailure): UiError {
  switch (failure.reason) {
    case 'agentUnavailable':
      return { code: 'intent.relay.agentUnavailable', params: { group: failure.groupRef } }
    case 'worktreeUnavailable':
      return { code: 'intent.relay.worktreeUnavailable' }
    case 'noActivePr':
      return { code: 'intent.relay.noActivePr' }
    case 'projectionWriteFailed':
      return { code: 'intent.relay.claimFailed' }
    case 'stale':
      return { code: 'intent.relay.phaseInFlight' }
  }
}

/**
 * `set_intent_spec_mode` handler — the per-intent spec-mode override write,
 * admitted only while the decision still means something.
 *
 * `specMode` orders the work (spec first, or code first and back-fill later), so
 * it is writable only until spec or development has started —
 * `canEditIntentSpecMode` is the single criterion, shared verbatim with the web
 * console that hides the control. This guard is the BACKSTOP, not the main path:
 * it covers direct WS calls, tabs stale on an older state, and any future
 * automated writer.
 *
 * Admitted, it persists `spec_mode` (`null` clearing the override back to
 * workspace inheritance) and re-broadcasts, which is where the resolved
 * `effectiveSpecMode` is recomputed. Nothing else moves — `spec_status` /
 * `spec_approved` stay put, no admission gate is relaxed, and queue eligibility
 * is unaffected. Refused, nothing is written and nothing is broadcast.
 */
export const setIntentSpecMode: Handler<'set_intent_spec_mode'> = (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  if (!canEditIntentSpecMode(req)) {
    conn.send({ type: 'error', error: { code: 'intent.specModeLocked' } })
    return
  }
  setSpecMode(msg.intentId, msg.mode)
  ctx.broadcastIntents(resolveWorkspaceRoot(req.workspaceName)!)
}

/**
 * `set_intent_impact_level` handler — the manual blast-radius grade write.
 *
 * The grade is a judgement about work not yet done, so it is writable while the
 * intent itself is still modifiable and locked once development is under way or
 * finished (`canEditIntentImpactLevel`, shared verbatim with the web console
 * that hides the control). This guard is the BACKSTOP, not the main path: it
 * covers direct WS calls, tabs stale on an older state, and future automated
 * writers.
 *
 * Admitted, it persists `impact_level` (`null` = ungraded) and re-broadcasts,
 * which is the only ack. Nothing else moves — spec approval, gates and queue
 * eligibility are untouched. Refused, nothing is written and nothing is
 * broadcast.
 */
export const setIntentImpactLevel: Handler<'set_intent_impact_level'> = (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  if (!canEditIntentImpactLevel(req)) {
    conn.send({ type: 'error', error: { code: 'intent.impactLevelLocked' } })
    return
  }
  setImpactLevel(msg.intentId, msg.level)
  ctx.broadcastIntents(resolveWorkspaceRoot(req.workspaceName)!)
}

export const setIntentGitInfo: Handler<'set_intent_git_info'> = (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  // Branch + commit only. This message no longer carries PR fields: it was the one
  // entry point that could mint a PR row with no forge, no repo and no URL — the
  // exact shape `intent_prs`' identity key exists to keep out. PRs are created by
  // the three create paths, which know where the PR actually lives.
  if (msg.branchName !== undefined) setBranchName(msg.intentId, msg.branchName)
  if (msg.latestCommitHash !== undefined) setLatestCommitHash(msg.intentId, msg.latestCommitHash)
  ctx.broadcastIntents(resolveWorkspaceRoot(req.workspaceName)!)
}

export const updateIntentDepsHandler: Handler<'update_intent_deps'> = (ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  updateIntentDeps(msg.intentId, msg.deps)
  ctx.broadcastIntents(resolveWorkspaceRoot(req.workspaceName)!)
}

export const startWorkflowHandler: Handler<'start_workflow'> = (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const status = startWorkflow(proj, getWorkflowHooks(), Date.now())
  if (!status) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  ctx.broadcastWorkflow(status)
}

export const stopWorkflowHandler: Handler<'stop_workflow'> = (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  const status = stopWorkflow(proj)
  if (!status) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  ctx.broadcastWorkflow(status)
}

/** Build the wire projection of a workspace queue's per-intent detail. */
function queueDetailFrame(workspacePath: string, workspaceName: string): ServerToClient {
  return { type: 'queue_detail', detail: { workspaceName, ...getQueueDetail(workspacePath) } }
}

export const getSchedulerTranscriptHandler: Handler<'get_scheduler_transcript'> = async (
  _ctx,
  conn,
  msg,
) => {
  const ws = resolveWorkspaceRoot(msg.workspaceName)
  if (!ws) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  const sessionId = getQueueDetail(ws).schedulingSessionId
  const row = sessionId ? getByC3Id(sessionId) : null
  const items =
    row?.bound && row.sessionKind === 'tool' && row.workspacePath === ws && row.vendorSessionId
      ? await loadHistoryForVendor(row.vendor, ws, row.vendorSessionId).catch(() => [])
      : []
  conn.send({ type: 'scheduler_transcript', workspaceName: msg.workspaceName, sessionId, items })
}

export const getQueueDetailHandler: Handler<'get_queue_detail'> = (_ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  conn.send(queueDetailFrame(proj, msg.workspaceName))
}

/**
 * Manual queue control. Every action maps onto exactly one kernel action; the
 * server validates the workspace, the intent and the transition, and refuses
 * anything that would need a hard gate to be bypassed. A refusal is always
 * reported — a control that silently did nothing would read as success.
 */
export const queueControlHandler: Handler<'queue_control'> = (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }

  const perIntent =
    msg.action === 'force_skip' ||
    msg.action === 'unskip' ||
    msg.action === 'unpark' ||
    msg.action === 'override_continue' ||
    msg.action === 'override_block'
  if (perIntent) {
    if (!msg.intentId) {
      conn.send({ type: 'error', error: { code: 'queue.intentRequired' } })
      return
    }
    const req = getIntent(msg.intentId)
    if (!req || resolveWorkspaceRoot(req.workspaceName) !== proj) {
      conn.send({ type: 'error', error: { code: 'intent.notFound' } })
      return
    }
  }

  switch (msg.action) {
    case 'check_now':
    case 'rebuild_scheduler':
      if (!requestQueueCheck(proj, msg.action === 'rebuild_scheduler')) {
        conn.send({ type: 'error', error: { code: 'queue.checkUnavailable' } })
        return
      }
      break
    case 'pause':
    case 'resume': {
      const status = msg.action === 'pause' ? pauseWorkflow(proj) : resumeWorkflow(proj)
      if (!status) {
        conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
        return
      }
      ctx.broadcastWorkflow(status)
      break
    }
    case 'force_skip':
    case 'unskip':
      if (!forceSkipIntent(proj, msg.intentId!, msg.action === 'force_skip')) {
        conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
        return
      }
      break
    case 'unpark':
      if (!unparkIntent(proj, msg.intentId!)) {
        conn.send({ type: 'error', error: { code: 'queue.notParked' } })
        return
      }
      break
    case 'override_continue':
    case 'override_block': {
      const decision = msg.action === 'override_continue' ? 'continue' : 'block'
      const actor = conn.subject ?? 'user'
      if (!overrideIntentDecision(proj, msg.intentId!, decision, actor)) {
        conn.send({ type: 'error', error: { code: 'queue.overrideNotApplicable' } })
        return
      }
      break
    }
  }
  conn.send(queueDetailFrame(proj, msg.workspaceName))
}

export const createPrHandler: Handler<'create_pr'> = async (ctx, conn, msg) => {
  // Echo the client's correlation token on every frame this run emits — progress,
  // success and failure alike — so the caller can bind them to the run it started
  // and ignore frames belonging to an unrelated request or a superseded retry.
  const correlate = msg.requestId ? { requestId: msg.requestId } : {}
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
      ...correlate,
    })
    return
  }
  const result = await createPrForIntent(
    proj,
    msg.intentId,
    {
      broadcastIntents: ctx.broadcastIntents,
      normalizeEvent: ctx.normalizeEvent,
      publishEvent: (workspacePath, sessionId, event) =>
        ctx.eventBus.publish('event', { workspacePath, sessionId, event }),
      actor: conn.subject,
      // Coarse progress for the requesting connection's overlay only. The terminals
      // stay the response / `error` frames below, so a dropped stage never changes
      // whether the PR was created.
      onStage: (stage) =>
        conn.send({ type: 'create_pr_progress', intentId: msg.intentId, stage, ...correlate }),
    },
    // Passed through verbatim: the client only ever names a delivery the intent
    // is linked to, and the core re-checks that — the frame is a request, not a
    // verdict.
    msg.deliveryId,
  )
  if (!result.success) {
    conn.send({
      type: 'error',
      error: {
        code: result.code as UiErrorCode,
        ...(result.params ? { params: result.params } : {}),
        // Present only for a real commit / push / forge failure — the gate
        // rejections and the `prId` idempotency guard carry none. The requestId
        // still correlates the failure terminal to this run's overlay.
        ...(result.guidance ? { guidance: result.guidance } : {}),
      },
      ...correlate,
    })
    return
  }
  conn.send({
    type: 'create_pr_response',
    intentId: msg.intentId,
    prId: result.prId,
    prUrl: result.prUrl,
    ...correlate,
  })
}

export const linkIntentPrHandler: Handler<'link_intent_pr'> = async (ctx, conn, msg) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    console.warn(`[c3:intents] link_intent_pr refused: unknown workspace ${msg.workspaceName}`)
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  const intent = getIntent(msg.intentId)
  console.log(
    `[c3:intents] link_intent_pr intent=${msg.intentId}` +
      (intent ? `「${intent.title}」` : '') +
      ` ref=${msg.prReference}` +
      (msg.deliveryId ? ` delivery=${msg.deliveryId}` : ''),
  )
  const result = await linkIntentPrForIntent(
    proj,
    msg.intentId,
    msg.prReference,
    {
      broadcastIntents: ctx.broadcastIntents,
      normalizeEvent: ctx.normalizeEvent,
      publishEvent: (workspacePath, sessionId, event) =>
        ctx.eventBus.publish('event', { workspacePath, sessionId, event }),
      actor: conn.subject,
    },
    msg.deliveryId,
  )
  if (!result.success) {
    const detail =
      result.params && 'detail' in result.params ? String(result.params.detail) : undefined
    console.warn(
      `[c3:intents] link_intent_pr failed intent=${msg.intentId}` +
        (intent ? `「${intent.title}」` : '') +
        `: ${result.code}${detail ? ` — ${detail}` : ''}`,
    )
    conn.send({
      type: 'error',
      error: {
        code: result.code as UiErrorCode,
        ...(result.params ? { params: result.params } : {}),
      },
    })
    return
  }
  console.log(`[c3:intents] link_intent_pr ok intent=${msg.intentId} PR #${result.prId}`)
  conn.send({
    type: 'link_intent_pr_response',
    workspaceName: msg.workspaceName,
    intentId: msg.intentId,
    prId: result.prId,
    prUrl: result.prUrl,
  })
}

/**
 * `list_intent_logs` handler — one intent's lifecycle-log entries for the
 * detail's changelog tab. Newest-first full fetch (no pagination); the intent
 * must exist (mirrors `update_intent_status`'s intent-scoped validation).
 */
export const listIntentLogsHandler: Handler<'list_intent_logs'> = (_ctx, conn, msg) => {
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const req = getIntent(msg.intentId)
  if (!req) {
    conn.send({ type: 'error', error: { code: 'intent.notFound' } })
    return
  }
  conn.send({
    type: 'intent_logs_list',
    intentId: msg.intentId,
    items: listIntentLogs(msg.intentId),
  })
}

export const syncIntentPrStatusHandler: Handler<'sync_intent_pr_status'> = async (
  ctx,
  conn,
  msg,
) => {
  const proj = resolveWorkspaceRoot(msg.workspaceName)
  if (!proj) {
    conn.send({
      type: 'error',
      error: { code: 'workspace.unknown', params: { workspaceName: msg.workspaceName } },
    })
    return
  }
  if (!isStoreAvailable()) {
    conn.send({ type: 'error', error: { code: 'intent.dbUnavailable' } })
    return
  }
  const result = await syncIntentPrStatus({
    workspacePath: proj,
    intentId: msg.intentId,
    broadcastIntents: ctx.broadcastIntents,
  })
  conn.send({
    type: 'sync_intent_pr_status_response',
    workspaceName: msg.workspaceName,
    intentId: msg.intentId,
    ok: result.ok,
    prStatus: result.prStatus,
    changed: result.changed,
    message: result.message,
    error: result.error,
  })
}
