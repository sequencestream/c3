/**
 * Queue action family: the spec phase.
 *
 * Executes `launch_spec` (authoring, first pass or rework), `launch_spec_review`
 * (a read-only review of one fingerprinted spec) and `machine_approve_spec`.
 * Both session actions go through the SAME shared launchers a human button uses,
 * so a queue-started spec session is byte-for-byte a manual one — including the
 * read-only / write-confined profile locks.
 *
 * Two guards live here and nowhere else:
 * - a refused launch is one failed attempt for THAT intent, so a spec that can
 *   never be authored backs off and parks instead of spinning at tick speed;
 * - a machine approval re-reads the live spec file and the workspace opt-in at
 *   write time, so a spec edited or an approval revoked since the kernel's
 *   snapshot approves nothing. A rejected write is the guard working, not a
 *   failure, and never counts against the intent.
 *
 * Deliberately not here: spec in-flight bookkeeping and the cooldown pre-write
 * (the controller owns both), and any decision about WHETHER a spec may be
 * authored, reviewed or approved (the kernel owns that).
 */
import type { Intent } from '@ccc/shared/protocol'
import { MACHINE_SPEC_APPROVER } from '@ccc/shared/protocol'
import { machineApprovalEligible, type GenericEvent } from '@ccc/shared'
import type { QueueAction } from '../../kernel/queue/index.js'
import { getSpecMachineApprovalEnabled, getSpecReviewRequired } from '../../kernel/config/index.js'
import {
  UNKNOWN_AGENT_IDENTITY,
  agentLogIdentity,
  tryResolveRoleAgentTarget,
} from '../../kernel/agent-config/index.js'
import { QUEUE_ACTOR, type QueueActionContext } from './queue-action-context.js'
import { recordFailure, recordSuccess } from './queue-outcome-actions.js'
import { getIntent, machineApproveSpec } from './store.js'
import { launchSpecReviewSession, launchSpecSession } from './session-launcher.js'
import { readSpecFingerprint } from './spec-review.js'
import { applySpecApproval } from './spec.js'

/**
 * The identity of the agent the spec family launches on, resolved the same way the
 * launch itself resolves it. Total: an unusable group or an unreadable settings store
 * degrades to the placeholder rather than escaping into the failure path.
 */
function specPhaseAgentIdentity(
  workspacePath: string,
  kind: 'launch_spec' | 'launch_spec_review',
): string {
  const role = kind === 'launch_spec' ? 'spec' : 'spec_review'
  try {
    const target = tryResolveRoleAgentTarget(role, workspacePath)
    return agentLogIdentity(target.ok ? target.target : null)
  } catch {
    return UNKNOWN_AGENT_IDENTITY
  }
}

/**
 * Render a refused launch's parameters into the failure detail.
 *
 * The error code alone says a launch was refused, not why: the raw text of the
 * Git command that actually failed travels in `params.message`, and dropping it
 * forces an operator to reproduce the failure by hand to tell a path conflict
 * from a full disk. So every entry is appended verbatim — no truncation, no
 * per-code copy — and a failure with no parameters keeps the code-only wording
 * byte-for-byte.
 */
function formatLaunchParams(params: Record<string, string> | undefined): string {
  const entries = Object.entries(params ?? {})
  if (entries.length === 0) return ''
  return ` — ${entries.map(([key, value]) => `${key}=${value}`).join(', ')}`
}

/**
 * Run ONE spec-phase session (authoring or review) to its launch verdict.
 *
 * The cooldown IS shared with development — it is a per-intent self-excitation
 * guard, and an intent in its spec phase is blocked from development anyway.
 * The in-flight tracking is NOT shared: a spec session must never enter the work
 * liveness set, or it would read as development to the concurrency gate.
 */
export async function runSpecPhase(
  ctx: QueueActionContext,
  action: Extract<QueueAction, { kind: 'launch_spec' | 'launch_spec_review' }>,
  req: Intent,
): Promise<void> {
  if (
    (action.kind === 'launch_spec_review' || action.rework) &&
    !getSpecReviewRequired(ctx.workspacePath)
  ) {
    ctx.requestPass()
    return
  }
  const deps = {
    launchRun: ctx.hooks.launchSpecRun,
    broadcastIntents: ctx.hooks.broadcastIntents,
  }
  const result =
    action.kind === 'launch_spec'
      ? await launchSpecSession(ctx.workspacePath, req.id, deps, undefined, QUEUE_ACTOR, {
          ...(action.rework
            ? {
                reworkReason: req.specReviewReason ?? '(审核未给出理由)',
                reworkRound: action.reworkRound,
              }
            : {}),
        })
      : await launchSpecReviewSession(ctx.workspacePath, req.id, deps, undefined, QUEUE_ACTOR)

  if (
    result.success &&
    ((action.kind === 'launch_spec' && (result.mode === 'fresh' || result.mode === 'resume')) ||
      (action.kind === 'launch_spec_review' && result.mode === 'fresh'))
  ) {
    ctx.noteQueueSpecAwaitingSettle(req.id)
  }

  if (!result.success) {
    // A refused launch is a failed attempt for THIS intent only: it backs off
    // and eventually parks, exactly like a failed dev turn, so a permanently
    // un-authorable spec can never spin the queue.
    recordFailure(
      ctx,
      req.id,
      'launch_failed',
      `${action.kind === 'launch_spec' ? 'spec 撰写' : 'spec 审核'}会话启动被拒绝(${result.code})` +
        formatLaunchParams(result.params),
      // The spec family's own agent — the one whose launcher just refused. Same role
      // the launch resolves, so the line names the agent a reader must go configure,
      // and never the development agent that had nothing to do with this refusal.
      specPhaseAgentIdentity(ctx.workspacePath, action.kind),
    )
    return
  }
  recordSuccess(ctx, req.id)
  ctx.hooks.broadcastIntents(ctx.workspacePath)
}

/**
 * Execute a machine approval. The kernel decided on a snapshot; this re-checks
 * every fact transactionally at write time (`machineApproveSpec`), including a
 * fresh read of the spec file itself — the snapshot fingerprint alone would
 * agree with the equally old stored conclusion and approve a document edited
 * since. So a spec edited or an approval revoked in the meantime approves
 * nothing and the next reconcile simply re-derives. A rejected write is NOT a
 * failure — it is the guard doing its job — so it never counts against the
 * intent.
 */
export function executeMachineApproveSpec(
  ctx: QueueActionContext,
  action: Extract<QueueAction, { kind: 'machine_approve_spec' }>,
): void {
  const req = getIntent(action.intentId)
  if (!req) return
  // The execution boundary re-reads the workspace opt-in AND the grade, applying
  // the SAME final mapping the kernel used: a switch flipped off, or an intent
  // upgraded to L1/L2, since the snapshot revokes eligibility here. The store
  // guard below re-reads the grade again inside the transaction, so this is belt-
  // and-braces, not the last word.
  if (
    !getSpecReviewRequired(ctx.workspacePath) ||
    !machineApprovalEligible(req.impactLevel, getSpecMachineApprovalEnabled(ctx.workspacePath))
  ) {
    console.log(`[c3:queue]「${req.title}」机器批准资格已不满足,本轮不批准`)
    ctx.requestPass()
    return
  }
  const readLive = (specPath: string): string | null =>
    readSpecFingerprint(ctx.workspacePath, specPath)
  if (!machineApproveSpec(action.intentId, action.fingerprint, MACHINE_SPEC_APPROVER, readLive)) {
    console.log(`[c3:queue]「${req.title}」机器批准的前置事实已变化,本轮不批准`)
    ctx.requestPass()
    return
  }
  applySpecApproval({
    workspacePath: ctx.workspacePath,
    intent: req,
    approver: MACHINE_SPEC_APPROVER,
    broadcastIntents: ctx.hooks.broadcastIntents,
    publishEvent: (payload) =>
      ctx.hooks.publishEvent({
        workspacePath: payload.workspacePath,
        sessionId: payload.sessionId,
        event: payload.event as GenericEvent,
      }),
    // The approval flag itself was already written by the transactional guard
    // above; this pass only lands the audit log, the event and the broadcast.
    alreadyPersisted: true,
  })
  console.log(`[c3:queue]「${req.title}」审核通过且机器批准已开启 → spec 自动批准`)
}
