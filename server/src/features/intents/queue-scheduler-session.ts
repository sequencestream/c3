import { randomUUID } from 'node:crypto'
import type { QueueSchedulerRound } from '@ccc/shared/protocol'
import type { ServedQueueSchedulerMcp } from '../../transport/queue-scheduler-mcp/index.js'
import { sessionAgentTargetForRole } from '../sessions/agent-target.js'
import { getByC3Id } from '../sessions/session-metadata-store.js'
import { mintC3SessionId } from '../../kernel/agent/session/accessor.js'
import { runRelaySession } from '../automations/relay-session.js'
import {
  buildQueueSchedulerPrompt,
  QUEUE_SCHEDULER_MAX_WALL_CLOCK_MS,
  QUEUE_SCHEDULER_TOOL_ALLOWLIST,
} from './queue-scheduler-prompt.js'
import type { SchedulingPlan, SchedulingSnapshot } from './queue-scheduler-tools.js'

let schedulerMcp: ServedQueueSchedulerMcp | null = null

export function wireQueueSchedulerMcp(served: ServedQueueSchedulerMcp | null): void {
  schedulerMcp = served
}

export interface SchedulingTurn {
  workspacePath: string
  schedulerId: string
  round: QueueSchedulerRound
  history: QueueSchedulerRound[]
  snapshot: SchedulingSnapshot
  signal: AbortSignal
  bind: (sessionId: string | null) => void
}

export async function runSchedulingAgentRound(
  turn: SchedulingTurn,
): Promise<SchedulingPlan | null> {
  const { workspacePath, round, snapshot, history, signal } = turn
  const target = sessionAgentTargetForRole('tool', workspacePath)
  if (!schedulerMcp || !target.ok || signal.aborted) return null
  const { vendor, id: agentId } = target.target.agent
  const row = round.agentSessionId ? getByC3Id(round.agentSessionId) : null
  const resumeSessionId =
    row?.bound &&
    row.sessionKind === 'tool' &&
    row.workspacePath === workspacePath &&
    row.agentId === agentId &&
    row.vendor === vendor &&
    row.state !== 'orphaned' &&
    row.state !== 'ghost'
      ? (row.vendorSessionId ?? undefined)
      : undefined
  if (round.agentSessionId && !resumeSessionId) turn.bind(null)
  const executionId = randomUUID()
  const tickId = `${turn.schedulerId}/${round.roundNo}`
  let plan: SchedulingPlan | null = null
  const binding = schedulerMcp.bind({
    snapshot,
    history,
    signal,
    submit: (p) => {
      plan = p
    },
  })
  const dispose = () => binding.dispose()
  signal.addEventListener('abort', dispose, { once: true })
  try {
    const outcome = await runRelaySession({
      workspaceName: workspacePath,
      vendor,
      agentId,
      prompt: buildQueueSchedulerPrompt({ workspacePath, tickId, vendor, executionId }),
      toolAllowlist: QUEUE_SCHEDULER_TOOL_ALLOWLIST,
      cwd: workspacePath,
      maxWallClockMs: QUEUE_SCHEDULER_MAX_WALL_CLOCK_MS,
      title: '队列调度',
      executionId,
      projection: { title: '队列调度', sessionKind: 'tool' },
      c3McpBinding: binding,
      resumeSessionId,
      signal,
      onSessionBound: (vendorSessionId) => {
        if (!signal.aborted) turn.bind(mintC3SessionId({ vendor, vendorSessionId }))
      },
    })
    if (signal.aborted) return null
    if (!outcome.ok) {
      console.error('[c3:queue] scheduling turn failed', workspacePath, outcome.error)
      if (
        resumeSessionId &&
        /session.*(not found|does not exist)|no conversation found|thread.*not found|unknown session/i.test(
          outcome.error ?? '',
        )
      )
        turn.bind(null)
      return null
    }
    return plan
  } finally {
    signal.removeEventListener('abort', dispose)
    dispose()
  }
}
