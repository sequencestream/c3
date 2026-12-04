/**
 * Per-round queue scheduling MCP tools — workspace-scoped closure, server-side
 * re-validation on every write (mirror of the advisor pattern).
 */
import { z } from 'zod'
import type { ZodRawShape } from 'zod'
import { getQueueAutoMergeEnabled, getQueueSchedulerRoundMs } from '../../kernel/config/index.js'
import { appendQueueDecisions } from './queue-store.js'
import { mergeAuthorized, mergeRecoveryPending } from './merge-authority.js'
import { getQueueIntentMetaById } from './queue-store.js'
import { resolveWorkspaceRoot } from '../../state.js'
import { getIntent, listIntents } from './store.js'
import { markSchedulingRoundSettled, recordRoundDecision } from './queue-scheduler-state.js'

export interface QueueSchedulerScope {
  workspacePath: string
  /** The scheduling agent session for this round — attribution only. */
  sessionId: string
  tickId: string
}

export interface QueueSchedulerToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export interface QueueSchedulerTool {
  name: string
  description: string
  inputSchema: ZodRawShape
  handler: (args: unknown) => Promise<QueueSchedulerToolResult>
}

const text = (s: string): QueueSchedulerToolResult['content'] => [
  { type: 'text' as const, text: s },
]

function ok(payload: unknown): QueueSchedulerToolResult {
  return { content: text(JSON.stringify(payload)) }
}

function err(detail: string): QueueSchedulerToolResult {
  return { content: text(JSON.stringify({ accepted: false, detail })), isError: true }
}

/** Tools exposed on the scheduling MCP route for one round. */
export function buildQueueSchedulerTools(scope: QueueSchedulerScope): QueueSchedulerTool[] {
  const ws = scope.workspacePath

  const getQueueState: QueueSchedulerTool = {
    name: 'get_queue_state',
    description: 'Read the queue detail projection and merge-eligible intents for this workspace.',
    inputSchema: {},
    handler: async () => {
      const { getQueueDetail } = await import('./workflow.js')
      const detail = getQueueDetail(ws)
      const mergeCandidates: { intentId: string; title: string; mergeAuthorized: boolean }[] = []
      for (const row of listIntents(ws)) {
        if (!row.automate) continue
        const meta = getQueueIntentMetaById(row.id)
        mergeCandidates.push({
          intentId: row.id,
          title: row.title,
          mergeAuthorized:
            row.reviewStatus === 'approved' &&
            mergeAuthorized(row, meta) &&
            !mergeRecoveryPending(meta),
        })
      }
      return ok({ detail, mergeCandidates, autoMergeEnabled: getQueueAutoMergeEnabled(ws) })
    },
  }

  const runDispatchPass: QueueSchedulerTool = {
    name: 'run_dispatch_pass',
    description:
      'Run one kernel dispatch pass for this workspace (launch/resume/spec/relay — not merge).',
    inputSchema: {},
    handler: async () => {
      const { runQueueSchedulingDispatchPass } = await import('./workflow.js')
      const actions = await runQueueSchedulingDispatchPass(ws)
      return ok({
        accepted: true,
        dispatched: actions.map((a) => ({
          kind: a.kind,
          intentId: 'intentId' in a ? a.intentId : null,
        })),
      })
    },
  }

  const mergeIntent: QueueSchedulerTool = {
    name: 'merge_intent_prs',
    description: 'Merge queue-reviewed PRs for one intent when workspace auto-merge is enabled.',
    inputSchema: { intentId: z.string().min(1) },
    handler: async (args) => {
      const parsed = z.object({ intentId: z.string().min(1) }).safeParse(args)
      if (!parsed.success) return err('invalid_intent_id')
      const { intentId } = parsed.data
      if (!getQueueAutoMergeEnabled(ws)) {
        return err('queue_auto_merge_disabled')
      }
      const intent = getIntent(intentId)
      if (!intent) return err('intent_not_found')
      const wsRoot = resolveWorkspaceRoot(ws) ?? ws
      const intentRoot = resolveWorkspaceRoot(intent.workspaceName) ?? intent.workspaceName
      if (intentRoot !== wsRoot) return err('intent_workspace_mismatch')
      if (!intent.automate) return err('intent_not_in_queue')
      const meta = getQueueIntentMetaById(intentId)
      if (!mergeAuthorized(intent, meta)) {
        return err('merge_not_authorized')
      }
      const { runQueueSchedulingMerge } = await import('./workflow.js')
      const result = await runQueueSchedulingMerge(ws, intentId)
      if (result.ok) {
        return ok({ accepted: true, intentId, outcome: result.outcome ?? 'merged' })
      }
      return {
        content: text(
          JSON.stringify({
            accepted: false,
            detail: result.detail,
            outcome: result.outcome ?? 'failed',
          }),
        ),
        isError: true,
      }
    },
  }

  const completeRound: QueueSchedulerTool = {
    name: 'complete_scheduling_round',
    description: 'Record whether to schedule another round after the configured cooldown.',
    inputSchema: {
      continueScheduling: z.boolean(),
      reason: z.string().min(1),
    },
    handler: async (args) => {
      const parsed = z
        .object({ continueScheduling: z.boolean(), reason: z.string().min(1) })
        .safeParse(args)
      if (!parsed.success) return err('invalid_round_decision')
      const { continueScheduling, reason } = parsed.data
      const now = Date.now()
      appendQueueDecisions([
        {
          tickId: scope.tickId,
          workspacePath: ws,
          intentId: '',
          decidedAt: now,
          action: continueScheduling ? 'wait' : 'block',
          blockedGate: continueScheduling ? 'scheduling_continue' : 'scheduling_stop',
          rejectReason: reason,
          attemptCount: 0,
          backoffCount: 0,
          nextWakeupAt: continueScheduling ? now + getQueueSchedulerRoundMs(ws) : null,
        },
      ])
      recordRoundDecision(ws, { continueScheduling, reason, sessionId: scope.sessionId })
      markSchedulingRoundSettled(scope.tickId, ws)
      return ok({ accepted: true, continueScheduling })
    },
  }

  return [getQueueState, runDispatchPass, mergeIntent, completeRound]
}

/** Whether the queue still has automate intents that are not terminal for scheduling. */
export function hasTrackedQueueIntents(workspacePath: string): boolean {
  for (const row of listIntents(workspacePath)) {
    if (!row.automate) continue
    if (row.status === 'done' || row.status === 'cancelled' || row.status === 'failed') continue
    return true
  }
  return false
}
