import { z, type ZodRawShape } from 'zod'
import type { QueueSchedulerRound } from '@ccc/shared/protocol'

export interface SchedulingSnapshot {
  tracked: boolean
  intervalSeconds: number
  nextRetryInSeconds: number | null
  recoverMerge: boolean
  actions: { kind: string; intentId: string; title: string }[]
  mergeIntentId: string | null
  blocked: { intentId: string; reason: string }[]
}

export interface SchedulingPlan {
  mergeIntentId: string | null
  waitMs: number | null
  reason: string
}

export interface QueueSchedulerScope {
  snapshot: SchedulingSnapshot
  history: QueueSchedulerRound[]
  signal: AbortSignal
  submit: (plan: SchedulingPlan) => void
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

function ok(payload: unknown): QueueSchedulerToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

function err(detail: string): QueueSchedulerToolResult {
  return { ...ok({ accepted: false, detail }), isError: true }
}

// Only the current server-created closure can submit one plan. No tool can
// launch work while the scheduling driver still owns workspace resources.
export function buildQueueSchedulerTools(scope: QueueSchedulerScope): QueueSchedulerTool[] {
  let read = false
  let submitted = false
  let sealed = false
  let mergeIntentId: string | null = null
  const plan = z.object({ mergeIntentId: z.string().min(1).nullish() }).strict()
  const sleep = z
    .object({
      reason: z.string().trim().min(1).max(240),
      maxWaitSeconds: z.number().int().min(30).max(3600).optional(),
    })
    .strict()
  return [
    {
      name: 'get_queue_state',
      description: 'Read this wake-up’s current work, authorized merge candidate and gate reasons.',
      inputSchema: {},
      handler: async () => {
        if (scope.signal.aborted || sealed) return err('round_closed')
        read = true
        return ok(scope.snapshot)
      },
    },
    {
      name: 'get_scheduling_history',
      description: 'Read recent scheduling results, newest first.',
      inputSchema: {},
      handler: async () =>
        scope.signal.aborted || sealed ? err('round_closed') : ok(scope.history),
    },
    {
      name: 'submit_scheduling_plan',
      description:
        'Request one server-validated dispatch pass, optionally including the authorized merge.',
      inputSchema: plan.shape,
      handler: async (args) => {
        if (scope.signal.aborted || submitted) return err('round_closed')
        if (!read) return err('read_state_first')
        const p = plan.safeParse(args)
        if (!p.success) return err('invalid_plan')
        const id = p.data.mergeIntentId ?? null
        if (id !== null && id !== scope.snapshot.mergeIntentId) return err('merge_not_authorized')
        mergeIntentId = id
        submitted = true
        return ok({ accepted: true })
      },
    },
    {
      name: 'sleep_until_next_check',
      description:
        'Seal the plan and yield this turn. The host wakes this session by deadline or earlier signal.',
      inputSchema: sleep.shape,
      handler: async (args) => {
        if (scope.signal.aborted || sealed) return err('round_closed')
        if (!submitted) return err('submit_plan_first')
        const p = sleep.safeParse(args)
        if (!p.success) return err('invalid_wait')
        sealed = true
        scope.submit({
          mergeIntentId,
          waitMs: p.data.maxWaitSeconds ? 1000 * p.data.maxWaitSeconds : null,
          reason: p.data.reason,
        })
        return ok({ accepted: true })
      },
    },
  ]
}
