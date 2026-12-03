/**
 * Launches one tool-agent scheduling round with the workspace-scoped scheduler MCP.
 */
import { randomUUID } from 'node:crypto'
import type { ServedQueueSchedulerMcp } from '../../transport/queue-scheduler-mcp/index.js'
import { sessionAgentTargetForRole } from '../sessions/agent-target.js'
import { mintC3SessionId } from '../../kernel/agent/session/accessor.js'
import { runRelaySession } from '../automations/relay-session.js'
import {
  buildQueueSchedulerPrompt,
  QUEUE_SCHEDULER_MAX_WALL_CLOCK_MS,
  QUEUE_SCHEDULER_TOOL_ALLOWLIST,
} from './queue-scheduler-prompt.js'
import { buildQueueSchedulerTools, hasTrackedQueueIntents } from './queue-scheduler-tools.js'
import {
  markSchedulingRoundOpen,
  markSchedulingRoundSettled,
  schedulingRoundNeedsFallback,
  setSchedulingSessionId,
} from './queue-scheduler-state.js'

let schedulerMcp: ServedQueueSchedulerMcp | null = null

export function wireQueueSchedulerMcp(served: ServedQueueSchedulerMcp): void {
  schedulerMcp = served
}

export function getQueueSchedulerMcpForTests(): ServedQueueSchedulerMcp | null {
  return schedulerMcp
}

/** Production scheduling round via tool agent + scheduler MCP. */
export async function runSchedulingAgentRound(workspacePath: string): Promise<void> {
  if (!schedulerMcp) {
    const { runDeterministicSchedulingRound } = await import('./queue-scheduler.js')
    await runDeterministicSchedulingRound(workspacePath)
    return
  }

  const target = sessionAgentTargetForRole('tool', workspacePath)
  if (!target.ok) {
    console.error(`[c3:queue] 调度 Agent 不可用 (${workspacePath})`)
    await fallbackRound(workspacePath)
    return
  }

  const tickId = randomUUID()
  const executionId = randomUUID()
  const pendingId = `queue-scheduler-pending-${executionId}`
  setSchedulingSessionId(workspacePath, pendingId)

  const scope = { workspacePath, sessionId: pendingId, tickId }
  markSchedulingRoundOpen(tickId, workspacePath)
  const binding = schedulerMcp.bind(scope)
  const prompt = buildQueueSchedulerPrompt({
    workspacePath,
    tickId,
    vendor: target.target.agent.vendor,
    executionId,
  })

  try {
    const outcome = await runRelaySession({
      workspaceName: workspacePath,
      vendor: target.target.agent.vendor,
      agentId: target.target.agent.id,
      prompt,
      toolAllowlist: QUEUE_SCHEDULER_TOOL_ALLOWLIST,
      cwd: workspacePath,
      maxWallClockMs: QUEUE_SCHEDULER_MAX_WALL_CLOCK_MS,
      title: '队列调度',
      executionId,
      projection: {
        title: '队列调度',
        sessionKind: 'tool',
      },
      c3McpBinding: binding,
      onSessionBound: (vendorSessionId) => {
        const c3Id = mintC3SessionId({
          vendor: target.target.agent.vendor,
          vendorSessionId,
        })
        setSchedulingSessionId(workspacePath, c3Id)
      },
    })
    if (!outcome.ok) {
      console.error(
        `[c3:queue] 调度 Agent 回合失败 (${workspacePath}): ${outcome.error ?? 'unknown'}`,
      )
    }
  } finally {
    if (schedulingRoundNeedsFallback(tickId, workspacePath)) {
      await fallbackRound(workspacePath)
    }
    // Release this round's token on every exit path (including pre-driver relay
    // failures). Driver `finally` may have disposed already; this call is idempotent.
    binding.dispose()
  }
}

async function fallbackRound(workspacePath: string): Promise<void> {
  const tickId = randomUUID()
  const sessionId = `queue-scheduler-fallback-${tickId}`
  const tools = buildQueueSchedulerTools({ workspacePath, sessionId, tickId })
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
  await byName.get_queue_state!.handler({})
  await byName.run_dispatch_pass!.handler({})
  const cont = hasTrackedQueueIntents(workspacePath)
  await byName.complete_scheduling_round!.handler({
    continueScheduling: cont,
    reason: cont ? 'fallback:仍有待跟踪意图' : 'fallback:队列已清空',
  })
  markSchedulingRoundSettled(tickId, workspacePath)
}
