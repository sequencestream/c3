/**
 * Intent engineering: intents, specs, dev sessions, logs, workflow and queue.
 *
 * Part of the `@ccc/shared/protocol` contract; re-exported by `../protocol.ts`.
 */

import type { CheckpointConsensusOutcome } from './consensus.js'
import type { VendorId } from './vendor.js'

// ---- Intent management ----

/** Intent priority. `P0` highest … `P3` lowest. */
export type IntentPriority = 'P0' | 'P1' | 'P2' | 'P3'

/**
 * How far an intent's blast radius reaches. `L1` widest (core flow, money,
 * data integrity) … `L5` narrowest (wording, cosmetic UI). Orthogonal to
 * {@link IntentPriority}: priority orders WHEN the work happens, impact level
 * says HOW MUCH is at stake if it goes wrong. Neither substitutes for the other.
 */
export type IntentImpactLevel = 'L1' | 'L2' | 'L3' | 'L4' | 'L5'

/** All {@link IntentImpactLevel} values, high impact first, for runtime validation + UI order. */
export const INTENT_IMPACT_LEVELS = [
  'L1',
  'L2',
  'L3',
  'L4',
  'L5',
] as const satisfies readonly IntentImpactLevel[]

/**
 * The conclusion of an intent PR's AI review. `pending` is the transient state
 * while a review session is running but has not yet produced a terminal
 * conclusion; `approved` / `rejected` are the terminals, the latter also being
 * what decides a fix round is needed. `null` (not a member of this type) means
 * the PR was never reviewed. Only the terminal values are accepted by the
 * `sync_intent_review_status` MCP tool; `pending` is set by the relay
 * orchestration that drives the review turn.
 */
export type IntentReviewStatus = 'pending' | 'approved' | 'rejected'

/** All {@link IntentReviewStatus} values, for runtime validation + UI order. */
export const INTENT_REVIEW_STATUSES = [
  'pending',
  'approved',
  'rejected',
] as const satisfies readonly IntentReviewStatus[]

/**
 * Whether the fix round following a rejected PR review has concluded. `pending`
 * is the transient state while a fix session is running; `fixed` is the only
 * terminal and the only value accepted by the `sync_intent_fix_status` MCP tool.
 * `null` (not a member of this type) means no fix was started.
 */
export type IntentFixStatus = 'pending' | 'fixed'

/** All {@link IntentFixStatus} values, for runtime validation + UI order. */
export const INTENT_FIX_STATUSES = [
  'pending',
  'fixed',
] as const satisfies readonly IntentFixStatus[]

/**
 * Intent lifecycle status.
 * - `draft` — captured but not yet finalized (optional).
 * - `todo` — finalized, not started (the state save-to-db produces).
 * - `in_progress` — work launched (work session running).
 * - `reviewing` — work is committed and (in `worktree` mode) its PR is filed;
 *   the review / fix / merge loop is not yet settled. It is the only state the
 *   PR review/fix relay lives in, and the only state the convergence check can
 *   move to `done`. An automatic path enters it only for a `worktree` workspace
 *   and an `automate` intent; every other completion writes `done` directly.
 * - `done` / `cancelled` — terminal. `cancelled` is only ever set by the user;
 *   `done` means the FULL loop is closed — review settled (exempt or `approved`)
 *   AND the PR aggregate `merged` — and is normally the user's call too. Three
 *   documented server paths derive it: the automation queue after a verified
 *   completion judgement in a no-PR-stage mode, the on-enter reconcile of a dead
 *   work session in a no-PR-stage mode, and the convergence check on a
 *   `reviewing` intent whose review settled and whose PRs all merged.
 * - `blocked` — interrupted by a dependency rollback, rebase conflict, etc.
 *   May re-enter `todo` once unblocked.
 * - `failed` — CI / build / test failure hit while `in_progress`.
 *   May re-enter `todo` for a retry.
 */
export type IntentStatus =
  'draft' | 'todo' | 'in_progress' | 'reviewing' | 'done' | 'cancelled' | 'blocked' | 'failed'

/**
 * Coarse-grained phase of a manual `start_development` launch, carried by the
 * connection-directed {@link dev_launch_progress} event so the client can drive
 * a startup-progress overlay. Deliberately minimal — only the user-meaningful
 * phases, never paths / commands / error detail (so no internal information
 * leaks). The success terminal is NOT a stage: it is derived from the intent
 * flipping to `in_progress` in the regular `intents` broadcast.
 * - `fetching-base-branch` — before the worktree base fetch.
 * - `preparing-worktree` — before worktree create / branch pull.
 * - `launching` — before the dev agent process is spawned.
 * - `failed` — asynchronous launch failure (after the handler returned).
 */
export const DEV_LAUNCH_STAGES = [
  'fetching-base-branch',
  'preparing-worktree',
  'launching',
  'failed',
] as const
export type DevLaunchStage = (typeof DEV_LAUNCH_STAGES)[number]

/**
 * Coarse-grained phase of a manual `create_pr` run, carried by the
 * connection-directed {@link create_pr_progress} event so the client can drive a
 * PR-creation progress overlay. Like {@link DevLaunchStage} it is deliberately
 * minimal — only the user-meaningful phases, never paths / commands / error
 * detail. Stages advance one-way and are never re-sent for the same run; the
 * terminals are NOT stages: success is the existing `create_pr_response`, and
 * failure is the existing intent-action `error` frame.
 * - `analyzing-changes` — before the worktree-vs-local-`main` diff check.
 * - `committing` — before staging + committing in the intent worktree.
 * - `pushing` — before pushing the branch to the remote.
 * - `creating-pr` — before the forge PR-create call.
 */
export const CREATE_PR_STAGES = [
  'analyzing-changes',
  'committing',
  'pushing',
  'creating-pr',
] as const
export type CreatePrStage = (typeof CREATE_PR_STAGES)[number]

/** Coarse startup phases for a manual spec-authoring session. */
export const SPEC_LAUNCH_STAGES = [
  'checking-dependencies',
  'pulling-code',
  'launching',
  'failed',
] as const
export type SpecLaunchStage = (typeof SPEC_LAUNCH_STAGES)[number]

/**
 * Derived run-state of an in_progress intent, computed by reconciling the
 * intent's lastWorkSessionId liveness against the process table.
 * - `running` — the work session's process is still alive (tracking in-flight).
 * - `dangling` — the dev process is dead but the intent is still in_progress
 *   (service restart / crash); a completion judge found the intent not done.
 * - `idle` — not in_progress, or the dev process ended and the judge confirmed done
 *   (just done, or never started).
 */
export type IntentRunStatus = 'running' | 'dangling' | 'idle'

/**
 * PR (Pull Request) lifecycle status for an intent.
 * - `reviewing` — PR created, awaiting review.
 * - `rejected` — review rejected (changes requested).
 * - `failed` — CI / merge check failed.
 * - `merged` — PR merged into target branch.
 * - `closed` — PR closed without merging.
 * - `null` — no PR has been created yet (or PR status is unknown).
 * A PR has its own lifecycle and never follows the intent's status; the single
 * edge in the other direction is the all-merged derivation, which completes an
 * `in_progress` intent once no PR of its is still open.
 */
export type IntentPrStatus = 'reviewing' | 'rejected' | 'failed' | 'merged' | 'closed'

/** The runtime value domain of {@link IntentPrStatus}, for narrowing untrusted input. */
export const INTENT_PR_STATUSES: readonly IntentPrStatus[] = [
  'reviewing',
  'rejected',
  'failed',
  'merged',
  'closed',
]

/** Hosting forge a PR/MR lives on; `null` when the row's origin is unknown. */
export type IntentPrForge = 'github' | 'gitlab'

/**
 * A delivery this intent is linked to, as the intent read-model carries it —
 * just enough to label and link the association without the intent domain
 * depending on the delivery model (which would close a cycle in the protocol
 * partition: `delivery.ts` already imports this module).
 *
 * The association edge itself (`intent_deliveries`) is owned and written by the
 * delivery domain; this field is a read-only projection of it, so the intent
 * page can render "关联交付" before any PR toward that delivery exists.
 */
export interface IntentDeliveryRef {
  id: string
  title: string
}

/**
 * One PR / Merge Request owned by an intent — a first-class entity, not three
 * flattened columns on the intent. An intent may hold several (one per delivery
 * target), so every consumer reads the list plus its aggregate rather than a
 * single "the PR" field.
 *
 * `forge` + `repo` + `number` is the PR's real-world identity and is unique
 * across the ledger. Both may be `null` on rows backfilled from the legacy
 * columns whose URL was missing or unparseable ("origin unknown"); the next
 * write through the store's single PR write entry point fills them in.
 */
export interface IntentPr {
  /** UUID of this ledger row (NOT the PR number). */
  id: string
  intentId: string
  /** Delivery this PR belongs to; `null` when it has no delivery binding. */
  deliveryId: string | null
  forge: IntentPrForge | null
  /** Repository identifier in `owner/name` form; `null` when the origin is unknown. */
  repo: string | null
  /** In-repo PR / MR number (what the forge CLIs address a change request by). */
  number: string
  /** Clickable link; `null` when unknown. */
  url: string | null
  status: IntentPrStatus
  headBranch: string | null
  baseBranch: string | null
  createdAt: number
  updatedAt: number
}

/**
 * Where a NEW intent's {@link Intent.baseBranch} snapshot comes from — exactly
 * one source, never both.
 *
 * The client never sends a branch it resolved from a delivery itself: the
 * `delivery` arm carries only the id, and the server reads that delivery's
 * `branchName` from its own records, so a stale or forged branch mapping cannot
 * enter the ledger. The `branch` arm carries the name the user typed (or the
 * workspace main branch the create dialog pre-filled), which makes "the default"
 * an explicit, assertable choice rather than an implicit server-side fallback.
 */
export type CreateIntentBase =
  { kind: 'delivery'; deliveryId: string } | { kind: 'branch'; branch: string }

/**
 * Dependency type for an intent_deps edge.
 * - `blocks` — hard dependency: the dependent intent cannot proceed until this dep is done.
 * - `informs` — knowledge dependency: information from the dep informs the dependent, but
 *   does not block it. The dep's content / code provides context or reference.
 * - `soft_after` — soft ordering: the dependent should run after the dep (avoid conflict),
 *   but can proceed without it if needed.
 */
export type DepType = 'blocks' | 'informs' | 'soft_after'

/**
 * The conclusion a read-only `spec_review` session reports through its narrow
 * submit tool. Deliberately a closed enum submitted explicitly — a conclusion is
 * never inferred from free text or from how the review run happened to end.
 * - `pass`              — the spec is good enough to develop against.
 * - `changes_requested` — the spec needs rework before development may start.
 */
export type SpecReviewVerdict = 'pass' | 'changes_requested'

/** All {@link SpecReviewVerdict} values, for runtime validation. */
export const SPEC_REVIEW_VERDICTS = [
  'pass',
  'changes_requested',
] as const satisfies readonly SpecReviewVerdict[]

/**
 * The lifecycle state of an intent's spec document — the SINGLE source of truth
 * for the spec gate and for every "awaiting approval" prompt. Never inferred by
 * combining `specPath` with `specApproved`, and never guessed from the document's
 * text (a real spec may legitimately contain the seed's placeholder wording).
 * - `raw`      — no spec yet, or only the seed the server wrote before launching
 *   the authoring agent. NOT "awaiting approval": it cannot be reviewed, cannot
 *   be approved, and produces no approval prompt or gate.
 * - `pending`  — the document carries real content that has diverged from the
 *   seed and is not approved yet. The only state a review may start from, and
 *   the only one that renders the awaiting-approval prompt / approve entry.
 * - `approved` — the current document passed human (or opt-in machine) approval;
 *   the SDD development gate admits it.
 */
export type SpecStatus = 'raw' | 'pending' | 'approved'

/** All {@link SpecStatus} values, for runtime validation. */
export const SPEC_STATUSES = ['raw', 'pending', 'approved'] as const satisfies readonly SpecStatus[]

/**
 * Per-intent spec mode — how this intent's SDD spec lifecycle is sequenced.
 * - `sdd`  — spec-first: the spec must be authored, reviewed and approved BEFORE
 *   any manual development turn may start (the ordinary flow).
 * - `fast` — spec-later: a MANUAL development turn may start without an approved
 *   spec; when the turn settles, a diff within the workspace thresholds earns a
 *   reverse-authored pending spec, and an over-threshold diff pins the intent
 *   back to `sdd` so the ordinary spec gate takes over.
 */
export type IntentSpecMode = 'sdd' | 'fast'

/** All {@link IntentSpecMode} values, for runtime validation. */
export const INTENT_SPEC_MODES = ['sdd', 'fast'] as const satisfies readonly IntentSpecMode[]

/**
 * The reserved identity written into `Intent.specApproveUser` when the queue
 * approved a spec under the workspace's machine-approval opt-in. It is NOT a
 * login subject and can never collide with one (the `c3:` prefix is reserved), so
 * "who approved this" stays honest and the UI can render machine vs human
 * approval differently.
 */
export const MACHINE_SPEC_APPROVER = 'c3:machine-spec-approver'

/**
 * Hard ceiling on spec rework rounds. After this many `changes_requested`
 * conclusions the queue stops re-launching the author and escalates to a human
 * todo instead — bounding both token spend and the risk of never converging.
 *
 * Why this number — measured on the workspace ledger (audit trail of every
 * `spec_reviewed` conclusion plus the per-intent round counter), 259 conclusions
 * over 162 distinct intents, collected 2026-10-05 (the same single collection
 * the gate document quotes, so the two never drift apart):
 *
 *   - `changes_requested` is 94/259 ≈ 36%: a third of specs miss the gate the
 *     first time, so a rejection is routine rather than exceptional.
 *   - Of 1044 intents, 46 took 1 round, 17 took 2, and 4 reached the ceiling
 *     (2 stopped at 3, 2 at 4). 96.5% never needed a second round, but the tail
 *     is real: the ceiling binds on live traffic, so it is not a slack setting
 *     that can be trimmed.
 *   - The derived floor is therefore 3 — one more than the deepest round anyone
 *     has actually spent. Dropping below it would strand intents that are still
 *     converging with no budget left.
 *   - Raising it buys almost nothing: only 4 intents would ever reach 4, and
 *     letting them run longer trades a real convergence risk (a spec that has
 *     missed three reviews usually misses the fourth for a reason the reviewer
 *     would report again) for 4 extra rounds across the whole history. The tail
 *     is thin enough that the cap is a safety valve, not a budget.
 *
 * So the cap stays at 3: the measured tail sets the floor, and the convergence
 * risk sets the ceiling. Neither side of the range argues for a change.
 */
export const MAX_SPEC_REVIEW_REWORK_ROUNDS = 3

/**
 * Hard ceiling on `Fix → re-review` rounds for a PR's AI review relay. The FIRST
 * review is round 0 and never spends budget; each Fix the queue claims raises the
 * counter by one, and the review that follows the last allowed Fix is still run.
 * A normal closed loop therefore costs at most three fixes and four reviews —
 * only a rejection AFTER the third fix's re-review parks the intent as "not
 * converging". Recovering a crashed phase is not a new round.
 */
export const MAX_REVIEW_FIX_ROUNDS = 3

// ---- Action descriptor (derived next-step projection) ----

/**
 * The stable reason code behind a derived {@link ActionDescriptor}. It is a
 * localization code, not a message: the client owns the wording, the server only
 * says which situation it is. Deliberately closed and narrow — a code is added
 * only when a concrete blocked state needs its own next step.
 * - `vendor_auth_invalid`          — the vendor rejected the agent's credentials
 *   (401 / unauthorized / invalid api key or token).
 * - `vendor_quota_exhausted`       — the vendor reports no usable quota left and
 *   no automatic recovery is scheduled for it.
 * - `spec_awaiting_approval`       — SDD is on, the intent has a written spec, and
 *   it has not been approved yet.
 * - `spec_rework_exhausted`        — automatic spec rework has run out of rounds
 *   and the still-valid conclusion asks for changes: only a human moves it now.
 * - `permission_pending`           — a gated tool call is waiting on Allow/Deny.
 * - `ask_user_question_pending`    — an unanswered `AskUserQuestion` is waiting.
 * - `dependency_blocked`           — the hard dependency gate still holds this
 *   intent back: a predecessor it declares is not finished (or, in worktree mode,
 *   not confirmed on the mainline) yet.
 * - `silent_timeout`               — a running queue has shown no progress on this
 *   intent for the server's silent window, and no known wait (park, backoff,
 *   cooldown, gate, force-skip, human decision, spec phase, paused queue) explains
 *   it. Detection only: nothing is retried, restarted or reset on its behalf.
 */
export const ACTION_LABEL_CODES = [
  'vendor_auth_invalid',
  'vendor_quota_exhausted',
  'spec_awaiting_approval',
  'spec_rework_exhausted',
  'permission_pending',
  'ask_user_question_pending',
  'dependency_blocked',
  'silent_timeout',
] as const

export type ActionLabelCode = (typeof ACTION_LABEL_CODES)[number]

/**
 * Open the system-settings Agent tab at one specific agent row. `vendor` gives
 * the configuration context (and is the fallback anchor when the agent row is
 * gone), `agentId` pins the exact row that failed.
 */
export interface SystemSettingsAgentTarget {
  type: 'system-settings-agent'
  vendor: VendorId
  agentId: string
}

/**
 * Open an intent's detail page on the spec document tab — where a human reads the
 * review facts and either approves the spec or takes the rework over by hand.
 */
export interface IntentSpecTarget {
  type: 'intent-spec'
  intentId: string
}

/**
 * Open an intent's detail page on its default tab — the plain "go look at that
 * one" jump. Carries the target intent's id and nothing else: the title and the
 * status shown next to the jump are read from the same `intents` read model, so
 * the descriptor never carries a business field that could go stale.
 */
export interface IntentDetailTarget {
  type: 'intent-detail'
  intentId: string
}

/**
 * Open WorkCenter notifications and select one wait-user-involve event — the
 * Allow/Deny or AskUserQuestion answer surface for that pending item.
 */
export interface WorkcenterEventTarget {
  type: 'workcenter-event'
  eventId: string
}

/**
 * Open an intent's detail page on its work-session tab — the inspection entry for
 * a stalled intent (the session's transcript, its logs, its workspace state).
 * Inspection only: landing here starts nothing and resumes nothing, and an intent
 * with no work session yet simply falls back to its default tab.
 */
export interface IntentWorkSessionTarget {
  type: 'intent-work-session'
  intentId: string
}

/**
 * Where a next-step action navigates to. A discriminated union on `type` so a
 * later blocked state adds an arm instead of widening this one. Navigation only:
 * a target never carries a URL, a command, or free-text payload, so a client can
 * never be steered anywhere the union does not already name.
 */
export type ActionTarget =
  | SystemSettingsAgentTarget
  | IntentSpecTarget
  | IntentDetailTarget
  | WorkcenterEventTarget
  | IntentWorkSessionTarget

/**
 * One derived "next step" for a blocked state — the minimal pair of what to show
 * ({@link labelCode}) and where it goes ({@link target}).
 *
 * A **runtime display projection**, never a business state: it is re-derived on
 * every send from facts that already exist, is not persisted, and carries no
 * credential, raw vendor error, or provider response body.
 */
export interface ActionDescriptor {
  /** Stable localization code for the prompt + button wording. */
  labelCode: ActionLabelCode
  /** Where the action navigates. */
  target: ActionTarget
}

/**
 * The stable reason behind a FAILED Git / forge action (worktree creation, or
 * the commit → push → forge chain of a PR creation). Same idea as
 * {@link ActionLabelCode} — a localization code, never a sentence — but a
 * separate closed union: this one describes a failure that already happened,
 * while an {@link ActionDescriptor} describes a standing blocked state.
 *
 * Derived ONLY from the failing command's own result (exit code, stderr/stdout,
 * which stage failed). No extra Git / forge command is run to produce it, and a
 * text that merely resembles a category is never forced into it — that is what
 * `unknown` is for.
 *
 * - `worktree_branch_or_path_taken` — the branch is checked out by another
 *   worktree, or a same-named branch / directory is left over.
 * - `repo_conflict_unresolved`      — the repository has unresolved merge
 *   conflicts, so the action cannot proceed.
 * - `filesystem_denied`             — the local filesystem refused the write:
 *   no permission, read-only, or out of space.
 * - `forge_cli_unavailable`         — the forge CLI is not installed, or it is
 *   installed but not logged in.
 * - `remote_permission_denied`      — the remote refused for lack of push /
 *   PR-create rights (401 / 403 / authentication failed).
 * - `push_rejected`                 — the push was rejected: the remote branch
 *   has moved ahead (non-fast-forward).
 * - `network_unreachable`           — DNS, connection or timeout failure while
 *   reaching the remote / forge.
 * - `commit_hook_rejected`          — a commit / push hook or its lint-format
 *   chain rejected the change.
 * - `forge_create_rejected`         — the forge itself refused to create the
 *   change request (validation failed, or one already exists for this branch).
 * - `unknown`                       — nothing matched. The raw error is shown
 *   as-is; no repair steps are guessed.
 */
export const GIT_ACTION_FAILURE_REASONS = [
  'worktree_branch_or_path_taken',
  'repo_conflict_unresolved',
  'filesystem_denied',
  'forge_cli_unavailable',
  'remote_permission_denied',
  'push_rejected',
  'network_unreachable',
  'commit_hook_rejected',
  'forge_create_rejected',
  'unknown',
] as const

export type GitActionFailureReason = (typeof GIT_ACTION_FAILURE_REASONS)[number]

/**
 * The intent actions a failure guidance may offer to run again. Closed and
 * deliberately tiny: a retry re-enters the SAME entry point the user already
 * used, so it passes the same gates. It is never a command, a path or a URL.
 */
export const INTENT_RETRY_ACTIONS = ['start-development', 'create-pr'] as const

export type IntentRetryAction = (typeof INTENT_RETRY_ACTIONS)[number]

/**
 * Where a failure guidance's retry goes: one intent, one enumerated action.
 * Shaped like an {@link ActionTarget} arm (discriminated on `type`) but kept out
 * of that union — `ActionTarget` navigates, this one re-invokes.
 */
export interface IntentActionRetryTarget {
  type: 'intent-action'
  intentId: string
  action: IntentRetryAction
}

/**
 * Targeted repair guidance for a failed Git / forge action, carried on the error
 * payload. A **runtime display projection**: not persisted, not a business
 * state, and it never changes the outcome of the action that failed.
 *
 * `detail` is the raw error text of the failing command, kept for BOTH known and
 * unknown reasons — the localized guidance explains what to do, the raw text is
 * what a user actually debugs with. It is diagnostic data, not UI copy, and is
 * rendered as text (never as markup).
 */
export interface GitActionFailureGuidance {
  /** Which stable failure category this is. */
  reason: GitActionFailureReason
  /** Raw error text of the failing command; may be empty when it returned none. */
  detail: string
  /** The original action, offered for an explicit user-driven retry. */
  retry: IntentActionRetryTarget
}

/** One dependency edge in intent_deps, with type metadata. */
export interface DependencyInfo {
  /** The id of the depended-on intent. */
  dependsOnId: string
  /** The type of this dependency relationship. */
  depType: DepType
  /** When this dependency was created (epoch ms). */
  createdAt: number
}

/** One persisted intent, scoped to a project (workspace path). */
export interface Intent {
  /** Stable uuid. */
  id: string
  /** Owning project — the workspace absolute path (resolved). */
  workspaceName: string
  title: string
  /**
   * Short ASCII English title (≤128 chars persisted), the stable source for
   * deriving the branch / worktree slug. `null` for historic rows created before
   * this field existed (backfilled only when the intent is next refined).
   */
  shortEnTitle: string | null
  content: string
  priority: IntentPriority
  /**
   * Blast radius of this intent, judged by the comm agent at creation and
   * adjustable by hand until development starts. `null` means UNGRADED — the
   * honest reading for every intent created before the field existed and for any
   * persisted value the code cannot interpret; it is never silently rounded to a
   * middle grade.
   */
  impactLevel: IntentImpactLevel | null
  /** Owning module name, inferred by the comm agent from title/content. `''` when historic/unidentified. */
  module: string
  status: IntentStatus
  /** Ids of other intents (same project) this one depends on. */
  dependsOn: string[]
  /** Dep types keyed by depended-on intent id. Absent entries default to 'blocks'. */
  dependsOnTypes?: Record<string, DepType>
  /** The last work session launched for this intent, for the detail back-link. */
  lastWorkSessionId: string | null
  /**
   * Whether the automation orchestrator may pick this intent up. User-toggled
   * (a checkbox per intent); `false` by default. Only `automate` intents
   * are developed by `start_workflow`.
   */
  automate: boolean
  createdAt: number
  updatedAt: number
  /** When the intent entered `done`; `null` until completed, cleared if it leaves `done`. */
  completedAt: number | null
  /**
   * Derived run-state of an `in_progress` intent, computed at list-time by
   * the server's reconcile logic. `'idle'` for other statuses. Clients use this
   * to render a "tracking" badge or a "dangling" warning next to an in_progress item.
   */
  runStatus: IntentRunStatus
  /** Git branch name the work session operates on; `null` when unknown. */
  branchName: string | null
  /**
   * The branch this intent is BUILT ON — one persisted snapshot, taken when the
   * intent is created and re-taken only at the delivery-association lifecycle
   * edges (first link to a delivery with a ready branch, that delivery's branch
   * becoming ready, and losing the last link). It never follows a delivery
   * branch that is later advanced, renamed or rebuilt.
   *
   * The single answer for the PR target, the worktree baseline and the detail's
   * metadata, so those three can never derive a different branch from the same
   * intent.
   */
  baseBranch: string
  /**
   * True when {@link baseBranch} was DERIVED at read time because the persisted
   * snapshot was missing or unusable — the value is the workspace mainline
   * fallback, not a recorded fact. The UI says so rather than presenting the
   * fallback as history.
   */
  baseBranchFallback: boolean
  /** Latest known commit hash on the dev branch; `null` when unknown. */
  latestCommitHash: string | null
  /**
   * Every PR / Merge Request this intent owns, oldest first; empty when it has
   * none. Replaces the former `prId` / `prUrl` / `prStatus` trio — an intent can
   * hold more than one PR, and no single field can carry that. Consumers that
   * need one status derive it with `deriveIntentPrAggregate`, and consumers that
   * need one link pick with `pickPrimaryIntentPr`, so no two readers invent
   * their own reduction.
   */
  prs: IntentPr[]
  /**
   * Deliveries this intent is linked to (the `intent_deliveries` edges), oldest
   * link first; empty when it belongs to no delivery. Read-only here — linking
   * and unlinking are delivery-domain writes. The intent detail groups {@link prs}
   * by delivery through this list, and shows a linked delivery that has no PR yet.
   */
  linkedDeliveries: IntentDeliveryRef[]
  /**
   * Path (relative to the workspace) of this intent's written spec document;
   * `null` until a spec has been authored. The source of truth for the spec
   * quality gate's "spec exists" check.
   */
  specPath: string | null
  /**
   * The spec document's lifecycle state — the authoritative input for the spec
   * gate, the awaiting-approval prompt and the detail's main action. Consumers
   * read THIS, never a `specPath` + `specApproved` combination: a seeded but
   * unwritten spec is `raw`, which is not "awaiting approval".
   */
  specStatus: SpecStatus
  /**
   * Per-intent spec mode override; `null` inherits the workspace: when the
   * workspace's `sddEnabled` is on the effective mode is `sdd`, when it is off
   * `fast`. An explicit `sdd` / `fast` always overrides the derivation and
   * survives workspace-switch changes. Consumers read {@link effectiveSpecMode}
   * (the resolved value) — never this field alone.
   */
  specMode: IntentSpecMode | null
  /**
   * Derived, send-time effective spec mode — the SINGLE resolved value every
   * consumer (admission, settle, UI) reads, computed once from the persisted
   * {@link specMode} plus the workspace `sddEnabled`, so no layer derives a
   * different answer. `sdd` when the workspace has SDD on and the intent does
   * not override it; `fast` when the workspace has SDD off, or the intent
   * explicitly says `fast`. Note: when `sddEnabled` is off there is no spec
   * stage or gate at all, so `fast` merely matches today's spec-off behaviour.
   */
  effectiveSpecMode: IntentSpecMode
  /**
   * Whether the intent's spec has passed the human approval checkpoint. `false`
   * by default (and for historic rows); set `true` only at explicit approval.
   * Persisted so the quality-gate state survives reconnect / refresh.
   *
   * Kept for compatibility and always written together with {@link specStatus}
   * (`true` exactly when the status is `approved`). It is NOT a second admission
   * path: where the two ever disagree, the status wins and the gate fails closed.
   */
  specApproved: boolean
  /**
   * Who approved the spec; `null` until approved. Either the approving user's
   * id/handle, or the reserved {@link MACHINE_SPEC_APPROVER} constant when the
   * queue approved it under the workspace's machine-approval opt-in. The constant
   * never impersonates a login subject, so the UI can always tell the two apart.
   */
  specApproveUser: string | null
  /**
   * The c3SessionId of the session that authored / refined the spec; `null` when
   * none. Distinct from `lastWorkSessionId` (the work session).
   */
  specSessionId: string | null
  /**
   * The c3SessionId of the read-only session that last reviewed the spec; `null`
   * when the spec was never reviewed. Distinct from {@link specSessionId} — the
   * author and the reviewer are separate sessions with separate permissions.
   */
  specReviewSessionId: string | null
  /** The current review conclusion; `null` when no valid conclusion exists. */
  specReviewVerdict: SpecReviewVerdict | null
  /** The reviewer's rationale for {@link specReviewVerdict}; `null` when none. */
  specReviewReason: string | null
  /** When the current conclusion was produced (epoch ms); `null` when none. */
  specReviewAt: number | null
  /**
   * The spec-content fingerprint the current conclusion was produced against. A
   * conclusion is only valid while this equals the spec file's live fingerprint —
   * editing the spec invalidates it and the flow reviews the new content.
   */
  specReviewFingerprint: string | null
  /**
   * How many rework rounds this intent's spec has been through (a
   * `changes_requested` conclusion that sent the author back). `0` for historic
   * rows; capped by {@link MAX_SPEC_REVIEW_REWORK_ROUNDS}.
   */
  specReviewReworkRounds: number
  /**
   * `true` when a human revoked an approval while this exact conclusion stood, so
   * the queue must not machine-approve the SAME conclusion again on the next tick.
   * Only a fresh valid conclusion or a human approval clears it.
   */
  specReviewMachineApprovalBlocked: boolean
  /**
   * The c3SessionId of the session that ran the PR's AI review; `null` until a
   * review session has been bound. Distinct from {@link specReviewSessionId} (the
   * read-only spec review) — this reviews the merged work's PR.
   */
  reviewSessionId: string | null
  /**
   * The PR AI review conclusion. `null` when the PR was never reviewed. `pending`
   * is a transient in-flight state set by the relay orchestration; `approved` /
   * `rejected` are terminals written by the `sync_intent_review_status` MCP tool.
   * A `rejected` conclusion is what decides a fix round is needed — there is no
   * separate "needs fix" field.
   */
  reviewStatus: IntentReviewStatus | null
  /**
   * How many closed-loop re-review rounds this PR has been through (a `rejected`
   * conclusion that sent the work back to a fix session). `0` for unreviewed /
   * first-review rows. Incremented by the relay orchestration, never by the sync
   * MCP tools.
   */
  reviewFixRounds: number
  /**
   * The c3SessionId of the session that ran the fix round following a rejected
   * review; `null` until a fix session has been bound.
   */
  fixSessionId: string | null
  /**
   * Whether the fix round has concluded. `null` when no fix was started. `pending`
   * is a transient in-flight state; `fixed` is the only terminal, written by the
   * `sync_intent_fix_status` MCP tool.
   */
  fixStatus: IntentFixStatus | null
  /**
   * Derived, send-time boolean: whether {@link reviewSessionId} is still held by
   * the relay — a live run, or a `pending:` placeholder whose projection row has
   * not aged past the grace window. `false` also for a STALE `pending:` (the
   * launch died and the row is gone or too old), which is what keeps a dead
   * review round recoverable instead of locking the phase forever.
   *
   * Unlike {@link sessionActive} it is NOT a plain "is the process running" read:
   * the pending placeholder carries no live process between the claim and the
   * vendor's bind, and that whole window must still read as occupied. Derived at
   * send-time from the same rule the queue kernel consumes; never stored, never
   * cached, never inferred by the client from `reviewStatus`.
   */
  reviewInFlight: boolean
  /**
   * The same send-time occupancy signal for {@link fixSessionId} — see
   * {@link reviewInFlight}. Kept as its own field rather than a single "relay is
   * busy" flag because the two phases are held and released independently, and a
   * stale `pending:` on one must never make the other look occupied.
   */
  fixInFlight: boolean
  /**
   * The c3SessionId of the intent's refine / communication session; `null` when
   * none. Distinct from `lastWorkSessionId` (the work session) — this is the
   * conversation that shapes the intent itself.
   */
  intentSessionId: string | null
  /**
   * Human responsible for this intent, frozen at creation. Null for automation,
   * historical rows, or when the creator cannot be determined.
   */
  responsibleSubject: string | null
  /**
   * Derived, send-time boolean: `true` when ANY of `intentSessionId`,
   * `specSessionId`, `specReviewSessionId`, `lastWorkSessionId`,
   * `reviewSessionId`, or `fixSessionId` identifies a live process. A
   * `pending:` placeholder is never active. Covers all six session kinds and is
   * a transient liveness signal independent of the intent's `status`. Distinct
   * from `runStatus`, which describes ONLY the `in_progress` work session's
   * alive/dangling/idle reconcile state: `sessionActive=true` may co-exist with
   * `runStatus='idle'` or `'dangling'`. Distinct from `reviewInFlight` /
   * `fixInFlight`, which include not-yet-bound occupancy. Re-derived from the
   * live registry on every send (list / refresh / broadcast); never stored,
   * never cached, never inferred from a missing field.
   */
  sessionActive: boolean
  /**
   * Derived, send-time next step for a blocked intent; `null` when nothing
   * blocks it. Re-derived from the run layer's existing failure facts on every
   * send (list / refresh / broadcast), so list and detail always agree. Never
   * stored, and it never changes the intent's `status`, the queue's decision, or
   * any gate — it only says what the human can do about it.
   */
  actionDescriptor: ActionDescriptor | null
}

/**
 * One intent communication session, as listed by `list_intent_sessions`.
 * Title is nullable — the client falls back to `'New Intent'` or a first-prompt /
 * timestamp derivation when null. `runStates` on the envelope provides liveness.
 */
export interface IntentSessionInfo {
  /** The SDK session id (may be a `pending:` id before first run binds it). */
  sessionId: string
  /** User-assigned title; null means use client fallback. */
  title: string | null
  /** Last mutation (open, rename, run) timestamp (epoch ms). */
  updatedAt: number
}

/**
 * Exit code for an intent work session execution.
 * - `success` — the work session completed normally.
 * - `failure` — the work session errored / CI failed.
 * - `cancelled` — the work session was aborted by the user.
 */
export type IntentDevSessionExitCode = 'success' | 'failure' | 'cancelled'

/**
 * One intent work session execution record (审计追踪).
 * Each time an intent launches a work session, a new row is appended (never overwritten).
 * The primary key is an auto-increment integer; use `listIntentSessions(intentId)`
 * (ordered by recency) for the per-intent history, and `getIntentSession(id)` for
 * a single record detail.
 */
export interface IntentDevSession {
  /** Auto-increment primary key. */
  id: number
  /** Owning intent id (UUID). */
  intentId: string
  /** The work session's c3SessionId. */
  sessionId: string
  /** Which vendor executed the session. */
  vendor: VendorId
  /** JSON frontmatter + Markdown summary (nullable until the session completes). */
  summary: string | null
  /** Session start timestamp (epoch ms); null until started. */
  startAt: number | null
  /** Session end timestamp (epoch ms); null until finished. */
  endAt: number | null
  /** Exit code; null while the session is in-flight. */
  exitCode: IntentDevSessionExitCode | null
  /** The agent id that executed this session; null when unknown. */
  agentId: string | null
  /**
   * The DELIVERY CONTEXT this session develops against — what decides its
   * worktree baseline and its dependency-gate reading. Resolved once at fresh
   * launch and reused verbatim by resume; `null` when the session has none
   * (the intent is linked to no delivery, or it predates deliveries).
   */
  deliveryId: string | null
  /** Record creation timestamp (epoch ms). */
  createdAt: number
}

/**
 * Intent lifecycle-log operation kinds — the auditable moments of an intent's
 * life. `spec_unapproved` is written when a direct spec edit or an explicit
 * revoke takes back a prior approval; `spec_updated` records a direct spec-source
 * overwrite (no diff); `spec_reviewed` records one read-only review conclusion
 * (pass / changes-requested, with the reviewer's reason in the summary).
 */
export const INTENT_LOG_OPERATIONS = [
  'intent_created',
  'intent_updated',
  'status_changed',
  'spec_created',
  'spec_updated',
  'spec_reviewed',
  'spec_approved',
  'spec_unapproved',
  'pr_created',
  // Retained for historical intent_logs rows. Current automatic paths create a
  // PR against the intent's persisted baseBranch when no delivery is linked, so
  // new writers no longer emit this operation for that case.
  'pr_skipped',
  'pr_merged',
  'pr_closed',
  'pr_updated',
  // A human overrode the DEPENDENCY gate for one launch. The gate stays the
  // authoritative admission fact and the override is never persisted as state —
  // this row is the only trace that it happened, and who made the call.
  'dependency_gate_force_release',
] as const

export type IntentLogOperation = (typeof INTENT_LOG_OPERATIONS)[number]

/**
 * One intent lifecycle-log entry (who did what, when). Append-only audit trail:
 * every lifecycle operation (create / update / status transition / spec authored
 * or approved / PR created or merged or closed / PR updated / dependency gate
 * force-released) appends a row; rows are never
 * edited or deleted. Work-session start/stop is NOT logged here — that audit
 * trail lives in `intent_sessions` ({@link IntentDevSession}).
 */
export interface IntentLog {
  /** Row id (uuid). */
  id: string
  /** Owning intent id (UUID). */
  intentId: string
  /** What happened. */
  operationType: IntentLogOperation
  /** Human-readable one-line summary (e.g. `状态变更: todo → in_progress`). */
  summary: string
  /** Who did it: a login subject, `'system'` (no user context), or `'automation'`. */
  actor: string
  /** When it happened (epoch ms). */
  createdAt: number
}

/**
 * The phase of an intent's life that produced a {@link IntentWorknote} entry.
 * - `work`   — a work session's completion summary.
 * - `review` — a review session's findings.
 * - `fix`    — a fix session's explanation of what was changed.
 */
export const INTENT_WORKNOTE_KINDS = ['work', 'review', 'fix'] as const

export type IntentWorknoteKind = (typeof INTENT_WORKNOTE_KINDS)[number]

/**
 * One append-only content-history entry an intent owns. Distinct from
 * {@link IntentLog} (a short operational audit) and from {@link IntentDevSession}
 * (session metadata): a worknote carries the free-text substance of what a work /
 * review / fix phase produced, so a later agent can read prior context instead of
 * re-inferring it from a PR diff. Rows are never edited or deleted — a correction is
 * a further append — and the only exception is physical intent deletion, which
 * removes them in the same transaction.
 */
export interface IntentWorknote {
  /** Row id (uuid, server-minted). */
  id: string
  /** Owning intent id (uuid). */
  intentId: string
  /** Which phase produced this note. */
  kind: IntentWorknoteKind
  /** Free-text body, stored verbatim (line breaks and surrounding space included). */
  note: string
  /** The session that produced the note; `null` when unknown or omitted. */
  sessionId: string | null
  /** When the note was appended (epoch ms). */
  createdAt: number
}

/**
 * Lifecycle of the per-project automation queue (the deterministic scheduling
 * kernel that develops `automate` intents by priority + dependencies).
 * - `idle` — not running (never started, or stopped by the user).
 * - `running` — started; candidates exist but none is being developed right now
 *   (backing off, parked, or held by a gate). NOT a finished queue.
 * - `paused` — started but deliberately muted by the user; facts and per-intent
 *   scheduling metadata are preserved and nothing is launched.
 * - `awaiting_gate` — the workspace-global concurrency gate is shut.
 * - `developing` / `fixing` — a queue-owned dev turn (or lint-fix turn) is live.
 * - `done` — no pending automation candidate and no blocked chain remains.
 * - `error` — legacy whole-queue stop reason. The kernel isolates failures per
 *   intent instead, so it is no longer produced; kept for wire compatibility.
 */
export type WorkflowState =
  'idle' | 'running' | 'paused' | 'awaiting_gate' | 'developing' | 'fixing' | 'done' | 'error'

/** A project's workflow orchestrator status, broadcast to every connection. */
export interface WorkflowStatus {
  /** Owning project — the workspace absolute path (resolved). */
  workspaceName: string
  state: WorkflowState
  /** The intent currently being developed (null when not running). */
  currentIntentId: string | null
  /** The work session of the current intent, for a back-link (null when none). */
  currentSessionId: string | null
  /**
   * True while the current dev turn is paused on a permission prompt awaiting a
   * human answer (automation mirrors manual: it does NOT abort, it waits for the
   * watching human to answer in the browser). Cleared once the turn settles.
   */
  awaitingPermission: boolean
  /**
   * The most recent park reason, as a short displayable summary; `null` when
   * nothing is parked. Historically this was the whole-queue stop reason — the
   * field and its wire shape are unchanged, but a failure now isolates to one
   * intent rather than stopping the queue.
   */
  error: string | null
  /** Intent ids completed (committed + pushed) in this run. */
  completedIds: string[]
  /** When the orchestrator was started, ms since epoch; null when never started. */
  startedAt: number | null
  /**
   * The result of the latest checkpoint consensus round, if any. Set when the
   * orchestrator ran a vote over whether to continue past a checkpoint, and
   * cleared when the next dev turn is launched. The UI/events use this to render
   * the consensus process and result.
   */
  checkpointConsensus?: CheckpointConsensusOutcome | null
}

/**
 * One automation candidate as the queue currently sees it. This is the queue
 * page's read contract; it is deliberately NOT folded into {@link WorkflowStatus},
 * which stays a compact list/button summary.
 *
 * Reason codes are structured and displayable. They never carry prompts,
 * credentials, permission-request bodies or transcript text.
 */
export interface QueueIntentDetail {
  intentId: string
  title: string
  status: IntentStatus
  priority: IntentPriority
  /** Why this intent is not being developed right now; `''` when nothing blocks it. */
  blockedReason: string
  /** Short human-readable elaboration of `blockedReason` (dependency title, …). */
  blockedDetail: string
  /** When the queue will look at this intent again; `null` = next regular tick. */
  nextWakeupAt: number | null
  /** The action the queue last chose for this intent (`launch`/`block`/`park`/…). */
  lastAction: string
  /** When that decision was recorded; `null` when the queue never decided on it. */
  lastDecidedAt: number | null
  /** Consecutive failed attempts since the last real progress. */
  attemptCount: number
  /** How many backoff waits this intent has served (audit counter). */
  backoffCount: number
  /** No retry before this instant; `null` when not backing off. */
  backoffUntil: number | null
  /** Parked: never auto-launched again until a human unparks it. */
  parked: boolean
  parkReason: string | null
  parkDetail: string | null
  /** The user force-skipped this intent for the queue's selection. */
  forceSkipped: boolean
  /**
   * Where this intent stands in line while the concurrency gate holds it back:
   * a positive integer counting from 1, or `null` whenever the gate is not what
   * blocks it. Derived from the latest reconcile pass and never stored, so it is
   * a relative place — not a promise of a wait time, and not monotonic.
   */
  queuePosition: number | null
}

export type QueueSchedulerTrigger =
  'start' | 'resume' | 'manual' | 'queued' | 'deadline' | 'early' | 'recovery' | 'rebuild'
export type QueueSchedulerPhase =
  | 'starting'
  | 'checking'
  | 'dispatching'
  | 'sleeping'
  | 'standby'
  | 'paused'
  | 'recovering'
  | 'stopped'
export interface QueueSchedulerRound {
  roundNo: number
  trigger: QueueSchedulerTrigger
  agentSessionId: string | null
  startedAt: number
  finishedAt: number | null
  outcome: 'agent' | 'local' | 'fallback' | 'interrupted' | 'failed' | null
  summary: string | null
  nextCheckAt: number | null
  wakeReason: 'deadline' | 'early' | 'recovery' | null
}
export interface QueueSchedulerView {
  id: string
  phase: QueueSchedulerPhase
  rounds: QueueSchedulerRound[]
}

/** A workspace queue's per-intent detail projection. */
export interface QueueDetail {
  workspaceName: string
  state: WorkflowState
  /** Id of the reconcile pass this projection came from; `''` before the first. */
  tickId: string
  nextWakeupAt: number | null
  /** When the scheduler next wakes; `null` when not scheduled. */
  nextSchedulerRoundAt?: number | null
  scheduler?: QueueSchedulerView | null
  /** Latest scheduling agent session id for audit; `null` when idle. */
  schedulingSessionId?: string | null
  items: QueueIntentDetail[]
}

/**
 * One workspace's LOCAL park→recovery observation, derived from the machine's own
 * park state transitions. Read-only: it is never an input to scheduling, is never
 * sent anywhere, and carries no per-event detail — no intent id, no reason code,
 * no text of any kind, only counts over a window.
 *
 * `eligible` counts the parks old enough to have finished the observation window,
 * `recovered` the subset a human brought back inside it, and `pending` the parks
 * still too recent to judge — surfaced so a handful of samples cannot be mistaken
 * for a verdict. `rate` is `recovered / eligible`, or `null` when nothing has
 * matured yet: an empty denominator means "not enough samples", never 0%.
 */
export interface ParkRecoveryStats {
  /** The observation window in ms — how long a park has to be recovered within. */
  windowMs: number
  eligible: number
  recovered: number
  pending: number
  rate: number | null
}

/**
 * A human taking control back from the queue. Every action maps one-to-one onto
 * a kernel action, and none of them can bypass a hard gate: `force_skip` never
 * marks an intent `done` nor satisfies a dependency, and `override_*` only picks
 * among the follow-ups the kernel would already consider.
 */
export type QueueControlAction =
  | 'pause'
  | 'resume'
  | 'check_now'
  | 'rebuild_scheduler'
  | 'force_skip'
  | 'unskip'
  | 'unpark'
  | 'override_continue'
  | 'override_block'

/**
 * One intent proposed by the intent-communication agent via the
 * `save_intents` tool. The agent lists it in full in the conversation and waits
 * for the user's textual confirmation; the confirmed call may also promote it
 * to `todo` and set whether automation may pick it up.
 */
export interface ProposedIntent {
  /**
   * Optional id of an EXISTING intent to update in place (upsert). When set, the
   * save resolves the id within the same project and patches title/content/priority/
   * module/dependsOn instead of inserting a new row — the path the `refine_intent`
   * flow uses so a refined intent updates its original entry rather than duplicating
   * it. The target must be modifiable: `draft`/`todo` keep their status, `cancelled`
   * is reactivated to `todo`, and `in_progress`/`done` are immutable (the whole batch
   * is rejected). Omit to insert a brand-new intent (status `todo`).
   */
  id?: string
  /**
   * Optional save-tool-specific target status. `save_intents` only accepts
   * `todo`: new intents already default to it, while existing `draft` and
   * `cancelled` intents may be promoted/reactivated. Omit to preserve the
   * existing upsert compatibility rules.
   */
  status?: 'todo'
  /**
   * Optional automation eligibility flag. Omit on update to preserve the stored
   * value; omit on create for `false`. An explicit `true` is valid only when the
   * status after this save is `todo`.
   */
  automate?: boolean
  title: string
  /**
   * Required short ASCII English title — the stable source for the derived
   * branch / worktree slug. The agent should produce ≤64 ASCII chars; the store
   * truncates to 128 before persisting. Required on both insert and update.
   */
  shortEnTitle: string
  content: string
  priority: IntentPriority
  /**
   * Blast-radius grade the comm agent judged from title/content. Omit to keep
   * the stored value on update (ungraded on create); an explicit `null` clears a
   * grade back to ungraded. Absence and explicit `null` are deliberately
   * distinct, so a routine edit never drops a grade someone set on purpose.
   */
  impactLevel?: IntentImpactLevel | null
  /** Module name the comm agent inferred from title/content; persisted as `''` when omitted. */
  module?: string
  /** Optional ids of existing intents (same project) it depends on. */
  dependsOn?: string[]
  /**
   * Optional 0-based indexes into THIS batch's `intents` array, naming
   * sibling proposed intents this item depends on. Sibling ids don't exist
   * yet at proposal time, so intra-batch ordering can only be expressed by index;
   * `insertIntents` resolves each index to the sibling's freshly-minted id and
   * merges it into `dependsOn`. Complements (does not replace) `dependsOn`.
   * Validated on save: an out-of-range, self, or cyclic reference rejects the whole
   * batch (nothing is written). See RM-R17.
   */
  dependsOnIndexes?: number[]
  /**
   * Optional back-link to the intent-communication session that produced this
   * intent. ONLY meaningful when the batch saves exactly ONE intent: it lets the
   * detail view jump back to the originating conversation. When more than one
   * intent is saved in a batch the field is ignored — there is no single source
   * session to attribute the batch to. The model fills it with the current
   * session id injected into its prompt; the save handler normalizes that to the
   * bound comm-session id so it resolves against `open_intent_session`. The
   * `save_intent_directly` (automation) path never carries it.
   */
  intentSessionId?: string
  /**
   * Optional per-intent spec-mode override. Omit to keep / inherit the current
   * value (`null` on a new intent ⇒ derives from the workspace `sddEnabled`);
   * pass `null` to explicitly clear an override back to inheritance; pass
   * `'sdd'` / `'fast'` to pin the intent to that mode regardless of the
   * workspace switch. Absence and explicit `null` are deliberately distinct so
   * a routine intent edit never accidentally clears or changes the mode.
   */
  specMode?: IntentSpecMode | null
}
