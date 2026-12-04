/**
 * Queue scheduling kernel — fact/decision vocabulary.
 *
 * Everything here is data: the facts a reconcile pass reads, the decisions it
 * emits and the actions the assembly layer executes afterwards. No side effects,
 * no feature imports (ADR-0009 R1: kernel never imports features/transport).
 */
import type {
  GitBranchMode,
  IntentFixStatus,
  IntentPrForge,
  IntentImpactLevel,
  IntentPrStatus,
  IntentPriority,
  IntentReviewStatus,
  IntentSpecMode,
  IntentStatus,
  SpecReviewVerdict,
  SpecStatus,
} from '@ccc/shared/protocol'
import { MAX_REVIEW_FIX_ROUNDS, MAX_SPEC_REVIEW_REWORK_ROUNDS } from '@ccc/shared/protocol'
import type { DeliveryGateFact } from '@ccc/shared'

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Fixed reconcile cadence, matching the automation scheduler's tick. */
export const QUEUE_TICK_MS = 10_000

/** Consecutive failures after which an intent is parked instead of retried. */
export const QUEUE_MAX_ATTEMPTS = 3

/** First retry delay; doubles per consecutive failure. */
export const QUEUE_BACKOFF_BASE_MS = 30_000

/** Upper bound on the exponential backoff. */
export const QUEUE_BACKOFF_MAX_MS = 15 * 60_000

/**
 * Per-intent quiet window after the kernel issued a run for it. Prevents a tick
 * and a lifecycle event arriving back-to-back from launching the same intent
 * twice (self-excitation guard).
 */
export const QUEUE_COOLDOWN_MS = 5_000

/**
 * How long the QUEUE waits on a run that is paused on a permission prompt before
 * it stops tracking that intent. The permission DECISION itself never times out
 * and is never auto-answered (C-SEC-3) — only the queue's own waiting does.
 */
export const QUEUE_PERMISSION_WAIT_MS = 30 * 60_000

/** Stable tag stamped on every run the queue kernel itself starts. */
export const QUEUE_RUN_ORIGIN = 'queue-kernel'

/**
 * Hard ceiling on spec rework rounds before the queue stops re-launching the
 * author and escalates to a human todo. Mirrors the protocol constant; the kernel
 * keeps its own name so a reader of `reconcile.ts` sees the bound locally.
 */
export const QUEUE_MAX_SPEC_REWORK = MAX_SPEC_REVIEW_REWORK_ROUNDS

/**
 * Hard ceiling on `Fix → re-review` rounds of the PR review relay. Mirrors the
 * protocol constant for the same reason {@link QUEUE_MAX_SPEC_REWORK} does: a
 * reader of `reconcile.ts` sees the bound locally. The first review is round 0
 * and spends no budget; only a Fix the queue successfully claims raises it.
 */
export const QUEUE_MAX_REVIEW_FIX = MAX_REVIEW_FIX_ROUNDS

/** Exponential backoff for the n-th consecutive failure (n ≥ 1). */
export function backoffDelayMs(failureCount: number): number {
  if (failureCount <= 0) return 0
  const raw = QUEUE_BACKOFF_BASE_MS * 2 ** (failureCount - 1)
  return Math.min(raw, QUEUE_BACKOFF_MAX_MS)
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

/** The ledger projection one reconcile pass reads per intent. */
export interface QueueIntentFact {
  id: string
  title: string
  status: IntentStatus
  priority: IntentPriority
  automate: boolean
  dependsOn: string[]
  /**
   * The spec document's lifecycle state — the authoritative spec-gate input.
   * `raw` means "still being authored" (no spec, or only the server's seed): it
   * is never reviewed and never blocks as "awaiting approval".
   */
  specStatus: SpecStatus
  /**
   * The intent's RESOLVED spec mode, already reduced from the persisted override
   * plus the workspace switch AND the impact level at the assembly boundary.
   * `fast` is the one relaxation of the spec gate below: such an intent may start
   * work without an approved spec, exactly as the manual admission gate allows,
   * so automation and the button cannot disagree. Every other gate stays closed
   * for it.
   */
  effectiveSpecMode: IntentSpecMode
  /**
   * The intent's blast-radius grade. The high-impact gate (L1/L2 must be
   * human-approved, never machine-approved) reads THIS, so the kernel stays pure
   * while still applying the impact-level policy.
   */
  impactLevel: IntentImpactLevel | null
  /**
   * Who approved the spec; `null` until approved. High impact needs a HUMAN
   * identity here (non-null and not the reserved machine approver), so the kernel
   * gates on the identity as well as the status.
   */
  specApproveUser: string | null
  /**
   * The intent's AGGREGATE PR status — one value reduced from every PR it owns
   * (`deriveIntentPrAggregate`), `null` when it owns none. The kernel gates on one
   * status per intent; the reduction happens at the assembly boundary so the
   * kernel stays a pure function and the UI cannot disagree with the gate.
   */
  prStatus: IntentPrStatus | null
  /**
   * The intent's development branch — read only by the delivery-less branch of
   * the dependency criterion ("its branch IS the mainline"). The queue used to
   * lack this fact, which is precisely why it was STRICTER than the manual gate
   * on the same facts; carrying it is what makes the two paths agree.
   */
  branchName: string | null
  /** Deliveries this intent is associated with (`intent_deliveries` edges). */
  deliveryIds: readonly string[]
  /**
   * This intent's PR status PER delivery, keyed by delivery id. The same-delivery
   * dependency criterion reads THIS, not {@link prStatus}: a PR toward another
   * delivery says nothing about whether the output is on my base.
   */
  prStatusByDelivery: Readonly<Record<string, IntentPrStatus | null>>
  lastWorkSessionId: string | null
  createdAt: number
  // ── Spec-phase facts (SDD workspaces only) ──
  /** `null` when no spec has been authored yet. */
  specPath: string | null
  /** The spec-authoring session, when one exists. */
  specSessionId: string | null
  /** The most recent review session, when one exists. */
  specReviewSessionId: string | null
  /**
   * The spec file's fingerprint as the assembly layer just read it. `null` means
   * "no spec, or unreadable right now" — the kernel treats that as "cannot
   * review", never as changed content.
   */
  specFingerprint: string | null
  /** The stored conclusion, and the fingerprint it was produced against. */
  specReviewVerdict: SpecReviewVerdict | null
  specReviewFingerprint: string | null
  /** Rework rounds already spent; compared against {@link QUEUE_MAX_SPEC_REWORK}. */
  specReviewReworkRounds: number
  /** A human revoked an approval while THIS conclusion stood — do not re-approve it. */
  specReviewMachineApprovalBlocked: boolean
  // ── PR review / fix relay facts ──
  /**
   * `true` while this intent still owns at least one PR that is neither `merged`
   * nor `closed` (`activeIntentPrs`), reduced at the assembly boundary. The relay
   * only ever runs against a live PR: with none left there is nothing to review,
   * and an AI pass is never invented for work that already landed or was dropped.
   */
  hasActivePr: boolean
  /** The bound PR-review session, or its `pending:` placeholder; `null` when none. */
  reviewSessionId: string | null
  /**
   * The PR AI review conclusion. `pending` means "a review is expected to be
   * running"; whether one actually IS running is derived from session liveness,
   * never from this field alone.
   */
  reviewStatus: IntentReviewStatus | null
  /** Fix rounds already claimed; compared against {@link QUEUE_MAX_REVIEW_FIX}. */
  reviewFixRounds: number
  /** The bound fix session, or its `pending:` placeholder; `null` when none. */
  fixSessionId: string | null
  /** The current fix round's conclusion; `null` when this round has no fix yet. */
  fixStatus: IntentFixStatus | null
  // ── Post-review auto-merge facts ──
  /**
   * A VALID, unconsumed merge credential exists for this intent's current review
   * round, reduced at the assembly boundary from the persisted grant plus the
   * live PR ledger. `true` is the ONLY thing that turns an `approved` review into
   * a merge instead of a hand-back: `automate`, `reviewing` and `approved` are
   * necessary conditions, never sufficient ones, because a human backfill can
   * produce all three without the queue ever having reviewed anything.
   */
  mergeAuthorized: boolean
  /**
   * A merge attempt is persisted as IN FLIGHT but this process holds no run for
   * it — a restart landed between "claimed" and "settled". Such an intent gets a
   * READ-ONLY forge reconcile, never a re-sent merge command, because the first
   * command may well have succeeded.
   */
  mergeRecovery: boolean
}

/** Liveness of one work session, probed against the run registry. */
export interface QueueRunFact {
  sessionId: string
  /** A turn is executing right now. */
  alive: boolean
  /**
   * Since when this run has been paused on a permission prompt (epoch ms), or
   * `null` when it is not waiting on a human.
   */
  awaitingPermissionSince: number | null
}

/**
 * One PR's identity as the queue pinned it when it claimed a review round.
 *
 * All five fields together are the identity: a number alone is ambiguous across
 * repositories, and a number + repo alone says nothing about WHICH commit was
 * reviewed. `headSha` is what makes the approval specific to the code that was
 * actually read — a commit pushed after the review invalidates it.
 */
export interface QueuePrIdentity {
  forge: IntentPrForge | null
  repo: string | null
  number: string
  headBranch: string | null
  baseBranch: string | null
  /** The head commit at review-claim time; `null` when the forge could not be read. */
  headSha: string | null
}

/**
 * The queue's record that IT claimed this review round — the provenance half of
 * the credential. Written when the review phase is claimed, long before any
 * conclusion exists, so "did the queue review this?" is answered by a fact the
 * queue wrote about itself and never by a session id an MCP argument named.
 */
export interface QueueReviewClaim {
  /** The `pending:` placeholder, replaced by the real session id once bound. */
  sessionId: string
  /** The PR set this round was claimed against, in the order it was pinned. */
  prs: readonly QueuePrIdentity[]
  claimedAt: number
}

/**
 * The credential an auto-merge needs: proof that THIS review round, run by the
 * queue's own session, concluded `approved` over THIS PR set.
 *
 * It is deliberately not a boolean "was once auto-reviewed". A new review claim,
 * a rewritten conclusion, a manual backfill, leaving `reviewing` or switching
 * automation off all drop it, and consuming it (a merge attempt that ran) does
 * too — so no credential can authorize a second, unreviewed merge.
 */
export interface QueueMergeGrant {
  /** The session that produced the `approved` conclusion, as the SERVER bound it. */
  reviewSessionId: string
  prs: readonly QueuePrIdentity[]
  grantedAt: number
}

/**
 * How far this intent's auto-merge has got. Orchestration state only — it is
 * never an `IntentStatus` and never a PR business status.
 *
 *   none          — no credential, or one that was never issued: manual merge.
 *   pending       — a credential exists and no attempt has run yet.
 *   running       — a merge command was claimed and may be in flight externally.
 *   awaiting_sync — the CLI returned; the forge has not confirmed the terminal yet.
 *   handed_back   — a human owns it now (failure, or an unconfirmed result).
 *   completed     — every PR of the credential landed and the sync observed it.
 */
export const QUEUE_MERGE_PHASES = [
  'none',
  'pending',
  'running',
  'awaiting_sync',
  'handed_back',
  'completed',
] as const

export type QueueMergePhase = (typeof QUEUE_MERGE_PHASES)[number]

/**
 * The only scheduling state that is persisted. Everything else (run phase,
 * current session, gate results) is re-derived from the ledger + liveness on
 * every pass, so a lost row costs a retry at worst, never a stuck queue.
 */
export interface QueueIntentMeta {
  intentId: string
  /** Consecutive failures since the last real progress. */
  failureCount: number
  /** Total backoff waits served (audit counter, never reset by unpark). */
  backoffCount: number
  /** No retry before this instant; `null` when not backing off. */
  backoffUntil: number | null
  parked: boolean
  parkReason: QueueReasonCode | null
  parkDetail: string | null
  /** Self-excitation guard: no kernel run for this intent before this instant. */
  cooldownUntil: number | null
  // ── Post-review auto-merge ──
  /** Whose review round the queue currently owns; `null` when it owns none. */
  reviewClaim: QueueReviewClaim | null
  /** The merge credential this round produced; `null` when it produced none. */
  mergeGrant: QueueMergeGrant | null
  mergePhase: QueueMergePhase
  /** Displayable summary of the last merge outcome; never a CLI transcript. */
  mergeDetail: string | null
  /** When the current `running` attempt was claimed; `null` outside one. */
  mergeStartedAt: number | null
  updatedAt: number
}

/** Zero-value metadata for an intent the queue has never touched. */
export function emptyQueueIntentMeta(intentId: string): QueueIntentMeta {
  return {
    intentId,
    failureCount: 0,
    backoffCount: 0,
    backoffUntil: null,
    parked: false,
    parkReason: null,
    parkDetail: null,
    cooldownUntil: null,
    reviewClaim: null,
    mergeGrant: null,
    mergePhase: 'none',
    mergeDetail: null,
    mergeStartedAt: null,
    updatedAt: 0,
  }
}

/** User-controlled queue state for a workspace. */
export type QueueRunState = 'idle' | 'running' | 'paused'

export interface QueueControlFact {
  state: QueueRunState
  startedAt: number | null
  /**
   * Intents the user force-skipped. A skip only changes THIS queue's selection —
   * it never marks the intent `done` and never satisfies a dependency gate.
   */
  forceSkipped: readonly string[]
}

// ---------------------------------------------------------------------------
// Decisions & actions
// ---------------------------------------------------------------------------

/**
 * Every structured, displayable reason code, as a runtime list. The union type
 * is derived from it so the two can never drift, and a persistence boundary that
 * must reject an unknown value (the funnel event store) has a set to check
 * against instead of re-typing the union as data.
 */
export const QUEUE_REASON_CODES = [
  // progress
  'selected',
  'attached_running',
  'resumed',
  'running',
  // Cleared every gate but dispatch is deferred to the scheduling agent (hygiene tick).
  'awaiting_scheduling_dispatch',
  // queue-level
  'queue_idle',
  'queue_paused',
  'snapshot_unavailable',
  // gates
  'blocked_concurrency_gate',
  'blocked_dependency',
  'blocked_dependency_pr_unmerged',
  // The dependency lives in ANOTHER delivery that has not reached mainline yet,
  // so nothing it produced can be on this intent's base. Distinct from
  // `blocked_dependency_pr_unmerged`: no PR status will ever clear it — only the
  // other delivery being delivered will.
  'blocked_dependency_delivery',
  // An associated delivery is closed to new writes (verifying / verified /
  // delivered / cancelled).
  'blocked_delivery_status',
  // The intent is linked to SEVERAL deliveries, so its delivery context (worktree
  // baseline + dependency reading) is not determined. The queue never picks one:
  // an unattended path does not get to make a choice a human has not made.
  'blocked_delivery_ambiguous',
  'blocked_spec_not_approved',
  // spec phase (SDD): the sub-states `blocked_spec_not_approved` decomposes into
  // once the queue drives authoring → review → rework itself.
  'spec_authoring',
  'spec_reviewing',
  'spec_rework',
  'spec_review_running',
  'spec_awaiting_approval',
  'spec_machine_approved',
  'spec_rework_exhausted',
  'spec_unreadable',
  'blocked_backoff',
  'blocked_parked',
  'blocked_cooldown',
  'blocked_force_skipped',
  'blocked_chain_depth',
  // terminal / human
  'launch_failed',
  'needs_human_decision',
  'permission_wait_timeout',
  'max_attempts_reached',
  'budget_exhausted',
  'commit_failed',
  'turn_error',
  'judge_stuck',
  // The completion judge itself could not run (provider/model misconfigured, the
  // one-shot died). Distinct from `judge_stuck`: nothing was judged about the
  // intent, so this never reads as "a human is needed on the work".
  'judge_unavailable',
  // The intent finished and was marked `done`, but its PR target could not be
  // resolved (delivery branch not ready, several deliveries linked, delivery
  // unknown or not linked), so no PR was created. Never a park and never a
  // failure — the work IS done; only the PR is waiting on a human decision.
  'pr_target_unavailable',
  // PR review / fix relay: the sub-states of an intent whose work is done but
  // whose PR has not finished its AI review handover yet.
  'pr_reviewing',
  'pr_fixing',
  'pr_review_waiting',
  // Post-review auto-merge: the queue holds a valid credential and is landing
  // this intent's PRs itself.
  'pr_merging',
  // The merge was refused or errored (conflict, failing check, missing approval,
  // forbidden strategy, CLI missing / not logged in, network, timeout). The intent
  // stays `reviewing` and its review stays `approved` — only the AUTOMATIC merge
  // is over, and a human owns the landing from here.
  'pr_merge_failed',
  // A merge command ran but the forge never confirmed the terminal state (a lost
  // response, a restart mid-attempt). Deliberately distinct from
  // `pr_merge_failed`: nothing is known to have failed, so nothing may be
  // re-sent — a human reads the forge and decides.
  'pr_merge_unconfirmed',
  // Three `Fix → re-review` rounds spent and the PR is STILL rejected. A human
  // owns it from here, so this is deliberately absent from
  // `AUTO_RECOVERABLE_PARK_REASONS` and a plain unpark grants no new budget.
  'review_fix_exhausted',
  // recovery — the decision reason a failure-ladder park is auto-recovered with
  'auto_unpark',
] as const

/**
 * Structured, displayable reason codes. Never carries prompts, credentials,
 * permission bodies or transcript text.
 */
export type QueueReasonCode = (typeof QUEUE_REASON_CODES)[number]

/**
 * The park reasons the failure ladder can land on, kept as an explicit, closed
 * set so "may this park auto-recover once its dependencies are satisfied?" is a
 * membership test against ONE typed source of truth — never a prefix, substring
 * or other string-pattern inference. Every NEW failure reason an intent can be
 * parked under must explicitly decide whether it joins this set; the default is
 * "not auto-recoverable" (a park means a human looked, unless we say otherwise).
 */
export const AUTO_RECOVERABLE_PARK_REASONS: ReadonlySet<QueueReasonCode> = new Set<QueueReasonCode>(
  [
    'launch_failed',
    'budget_exhausted',
    'commit_failed',
    'turn_error',
    'judge_stuck',
    'judge_unavailable',
  ],
)

/** What the kernel chose to do with one intent this pass. */
export type QueueDecisionAction =
  | 'launch'
  | 'resume'
  | 'attach'
  | 'wait'
  | 'park'
  | 'unpark'
  | 'block'
  | 'skip'
  // Spec-phase actions. Kept distinct from `launch`/`resume` (the work-session
  // verbs) so a decision log never conflates "started writing a spec" with
  // "started developing".
  | 'launch_spec'
  | 'launch_spec_review'
  | 'approve_spec'
  // Relay-phase actions. Kept distinct from the work and spec verbs for the same
  // reason those are: a decision log must never read "started developing" when
  // the queue actually started an AI review of an already-finished PR.
  //
  | 'launch_review'
  | 'launch_fix'
  // The post-review merge. A verb of its own because it is the only queue action
  // that changes state on the FORGE, and a decision log must never let it hide
  // inside a review or a fix.
  | 'merge_prs'

export interface QueueDecision {
  intentId: string
  action: QueueDecisionAction
  reason: QueueReasonCode
  /** Short, displayable detail (dependency id, remaining backoff, …). */
  detail: string
  attemptCount: number
  backoffCount: number
  /** When this intent should be re-evaluated; `null` = next regular tick. */
  nextWakeupAt: number | null
  /**
   * 1-based place in the line among the candidates THIS pass left waiting on the
   * concurrency gate; `null` for every other verdict. Purely derived from this
   * pass's ordering and never persisted — the next pass recomputes it from the
   * facts it then sees, so a position may go up as well as down.
   */
  queuePosition: number | null
}

/** A side effect the assembly layer performs after a pass. */
export type QueueAction =
  | { kind: 'launch'; intentId: string; origin: string }
  | { kind: 'resume'; intentId: string; sessionId: string; origin: string }
  | { kind: 'attach'; intentId: string; sessionId: string; origin: string }
  | { kind: 'park'; intentId: string; reason: QueueReasonCode; detail: string }
  /**
   * Clear a failure-ladder park because every dependency is now satisfied. The
   * assembly layer applies the SAME transition as a manual unpark but records a
   * distinct funnel reason, so the two recoveries stay observable separately.
   */
  | { kind: 'unpark'; intentId: string }
  | { kind: 'wait_user_involve'; intentId: string; reason: QueueReasonCode; detail: string }
  | { kind: 'sync_dependency_prs'; intentIds: string[] }
  /**
   * Start or resume the spec-AUTHORING session. `rework` is set after a
   * `changes_requested` conclusion: the assembly layer then hands the author the
   * reviewer's findings instead of a plain "continue".
   */
  | {
      kind: 'launch_spec'
      intentId: string
      origin: string
      rework: boolean
      /** Which rework round this is (1-based); `0` for a first authoring pass. */
      reworkRound: number
    }
  /** Start a read-only review of the spec content identified by `fingerprint`. */
  | { kind: 'launch_spec_review'; intentId: string; origin: string; fingerprint: string }
  /**
   * Approve the spec on the machine's behalf. Only ever emitted when the
   * workspace opt-in is ON and the conclusion is a `pass` bound to `fingerprint`;
   * the assembly layer re-checks every one of those facts transactionally before
   * writing, so a spec edited or an approval revoked in between approves nothing.
   */
  | { kind: 'machine_approve_spec'; intentId: string; fingerprint: string }
  /**
   * Start a PR AI review. `round` is the fix budget already spent (0 on the first
   * review, 1..N on a re-review after that many fixes) and rides along purely so
   * the prompt and the decision log can state where in the loop this pass is —
   * the counter itself is only ever moved by a `launch_fix` claim.
   */
  | { kind: 'launch_review'; intentId: string; origin: string; round: number }
  /**
   * Start the fix round that follows a `rejected` review. `round` is the round
   * this launch CLAIMS (1-based): the executor raises `reviewFixRounds` to it in
   * the same conditional update that registers the session placeholder, so a
   * repeated action can never spend the budget twice.
   */
  | { kind: 'launch_fix'; intentId: string; origin: string; round: number }
  /**
   * Land this intent's active PRs on their own recorded base branches, under the
   * merge credential its queue-driven review produced. The executor re-verifies
   * the credential, the queue control state and the forge's own facts before it
   * sends anything — the kernel decides only that a merge is DUE.
   *
   * `recover` marks the restart path: a previous attempt is persisted as in
   * flight, so this pass may only RE-READ the forge. It never re-sends a merge,
   * because the command it is recovering from may already have landed.
   */
  | { kind: 'merge_prs'; intentId: string; origin: string; recover: boolean }

// ---------------------------------------------------------------------------
// Reconcile I/O
// ---------------------------------------------------------------------------

export interface QueueReconcileInput {
  now: number
  /** Stable id for this pass; stamped on every decision row it writes. */
  tickId: string
  workspacePath: string
  control: QueueControlFact
  /**
   * `false` when the ledger snapshot could not be read. The pass then fails
   * closed: no launches, no failure counting, one workspace-level decision.
   */
  snapshotOk: boolean
  intents: readonly QueueIntentFact[]
  runs: readonly QueueRunFact[]
  meta: Readonly<Record<string, QueueIntentMeta>>
  /** Intents the kernel currently holds an in-flight run for. */
  inFlight: readonly string[]
  gitBranchMode: GitBranchMode
  /**
   * The workspace's effective main branch, reduced at the assembly boundary.
   * Input to the delivery-less branch of the dependency criterion.
   */
  defaultMainBranch: string | null
  /** Every delivery of the workspace, for the delivery gates and their reasons. */
  deliveries: readonly DeliveryGateFact[]
  sddEnabled: boolean
  specReviewRequired?: boolean
  /**
   * The workspace's explicit machine-approval opt-in. `false` by default and for
   * every migrated workspace: with it off, a `pass` conclusion still stops at the
   * human approval checkpoint and no `machine_approve_spec` action is ever
   * produced — the kernel does not merely skip executing one, it never emits one.
   */
  machineApprovalEnabled: boolean
  /**
   * The workspace's automation-queue concurrent-DEV cap. Effective cap is this
   * value under `worktree`, and hard-coded 1 under `current-branch` (shared
   * checkout, RM-A12 file safety). Spec authoring/review is never counted, and
   * lowering the cap never cancels in-flight runs.
   */
  automationConcurrency: number
  /**
   * Liveness of the spec-authoring / spec-review sessions, probed the same way as
   * {@link runs}. An intent with a live spec-phase run is waited on, never
   * re-launched.
   */
  specRuns: readonly QueueSpecRunFact[]
  /** Intents the kernel currently holds an in-flight SPEC-PHASE run for. */
  specInFlight: readonly string[]
  /**
   * Liveness of the PR review / fix sessions, probed the same way as {@link runs}.
   * An intent with a live relay run is waited on, never re-launched, and a result
   * already backfilled while its session still runs is left to settle first.
   */
  relayRuns: readonly QueueRelayRunFact[]
  /** Intents the kernel currently holds an in-flight RELAY run for. */
  relayInFlight: readonly string[]
  /**
   * When `false`, the pass never emits work-starting actions (launch/resume/spec/
   * relay). Hygiene ticks pass `false`; the per-round scheduling agent's dispatch
   * pass passes `true`. Defaults to `true` so pure kernel tests need no change.
   */
  autonomousDispatch?: boolean
  /**
   * When `false`, the pass never emits `merge_prs` — merge is only via scheduling
   * MCP (after the workspace auto-merge opt-in). Defaults to `true` for kernel
   * tests; production ticks pass `false`.
   */
  kernelAutoMerge?: boolean
}

/** Work-starting action kinds suppressed on hygiene-only ticks. */
export const QUEUE_DISPATCH_ACTION_KINDS = [
  'launch',
  'resume',
  'attach',
  'launch_spec',
  'launch_spec_review',
  'machine_approve_spec',
  'launch_review',
  'launch_fix',
  'merge_prs',
] as const

/** Liveness of one spec-phase session (authoring or review). */
export interface QueueSpecRunFact {
  sessionId: string
  alive: boolean
}

/**
 * Liveness of one relay session (PR review or fix). Same shape as
 * {@link QueueSpecRunFact} and deliberately a separate list: a relay session is
 * neither development nor a spec phase, and merging the sets would let one read
 * as the other to the gates that consume them.
 */
export interface QueueRelayRunFact {
  sessionId: string
  alive: boolean
}

/** Coarse queue state projected onto `WorkflowStatus.state`. */
export type QueueProjectedState =
  'idle' | 'paused' | 'running' | 'awaiting_gate' | 'developing' | 'done'

export interface QueueReconcileOutput {
  tickId: string
  state: QueueProjectedState
  actions: QueueAction[]
  decisions: QueueDecision[]
  /** Earliest instant the queue must wake up again. */
  nextWakeupAt: number
  currentIntentId: string | null
  currentSessionId: string | null
  awaitingPermission: boolean
}
