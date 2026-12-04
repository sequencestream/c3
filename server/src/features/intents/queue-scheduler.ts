/**
 * Per-workspace scheduling loop: one tool-agent round, then a workspace-configured
 * cooldown before the next round while the queue is running and still has tracked intents.
 */
import { randomUUID } from 'node:crypto'
import { buildQueueSchedulerTools, hasTrackedQueueIntents } from './queue-scheduler-tools.js'
import {
  getSchedulerNextRoundAt,
  resetQueueSchedulerStateForTests,
  setSchedulerNextRoundAt,
  setSchedulingSessionId,
} from './queue-scheduler-state.js'
import { getQueueControl } from './queue-store.js'
import { listIntents } from './store.js'
import { getQueueAutoMergeEnabled, getQueueSchedulerRoundMs } from '../../kernel/config/index.js'
import { mergeAuthorized } from './merge-authority.js'
import { getQueueIntentMetaById } from './queue-store.js'
import { resolveWorkspaceRoot } from '../../state.js'
import { runSchedulingAgentRound } from './queue-scheduler-session.js'

/** Optional uniform round delay override — unit tests only; production uses per-workspace config. */
let testRoundMsOverride: number | null = null

export function setQueueSchedulerRoundMsForTests(ms: number): void {
  testRoundMsOverride = ms
}

export function resetQueueSchedulerRoundMsForTests(): void {
  testRoundMsOverride = null
}

function roundDelayMs(workspacePath: string): number {
  if (testRoundMsOverride !== null) return testRoundMsOverride
  return getQueueSchedulerRoundMs(workspacePath)
}

type Clock = () => number

class QueueSchedulingLoop {
  private timer: ReturnType<typeof setTimeout> | null = null
  private roundInFlight = false

  constructor(
    readonly workspacePath: string,
    private readonly clock: Clock,
    private readonly runAgentRound: (workspacePath: string) => Promise<void>,
  ) {}

  start(): void {
    void this.scheduleRound(0)
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    setSchedulerNextRoundAt(this.workspacePath, null)
    setSchedulingSessionId(this.workspacePath, null)
  }

  get nextRoundAt(): number | null {
    return getSchedulerNextRoundAt(this.workspacePath)
  }

  /** Whether a round is scheduled or executing (used to avoid duplicate loop starts). */
  get active(): boolean {
    return this.roundInFlight || this.timer !== null
  }

  private scheduleRound(delayMs: number): void {
    const at = this.clock() + delayMs
    setSchedulerNextRoundAt(this.workspacePath, delayMs > 0 ? at : null)
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.runRound(), delayMs)
    this.timer.unref?.()
  }

  private async runRound(): Promise<void> {
    if (this.roundInFlight) return
    let preflight: { running: boolean; tracked: boolean }
    try {
      preflight = {
        running: getQueueControl(this.workspacePath).state === 'running',
        tracked: hasTrackedQueueIntents(this.workspacePath),
      }
    } catch (err) {
      console.error(`[c3:queue] 调度轮预检失败 (${this.workspacePath}):`, err)
      this.scheduleRound(roundDelayMs(this.workspacePath))
      return
    }
    if (!preflight.running) {
      this.stop()
      return
    }
    if (!preflight.tracked) {
      this.stop()
      return
    }
    this.roundInFlight = true
    try {
      await this.runAgentRound(this.workspacePath)
    } catch (err) {
      console.error(`[c3:queue] 调度轮次失败 (${this.workspacePath}):`, err)
    } finally {
      this.roundInFlight = false
    }
    if (
      getQueueControl(this.workspacePath).state === 'running' &&
      hasTrackedQueueIntents(this.workspacePath)
    ) {
      this.scheduleRound(roundDelayMs(this.workspacePath))
    } else {
      this.stop()
    }
  }
}

const loops = new Map<string, QueueSchedulingLoop>()

function loopKey(workspaceRef: string): string {
  return resolveWorkspaceRoot(workspaceRef) ?? workspaceRef
}

/** Deterministic scheduling round: runs MCP tool handlers without a live agent (tests). */
export async function runDeterministicSchedulingRound(workspacePath: string): Promise<void> {
  const tickId = randomUUID()
  const sessionId = `queue-scheduler-${tickId}`
  setSchedulingSessionId(workspacePath, sessionId)
  const scope = { workspacePath, sessionId, tickId }
  const tools = buildQueueSchedulerTools(scope)
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

  await byName.get_queue_state!.handler({})
  await byName.run_dispatch_pass!.handler({})

  if (getQueueAutoMergeEnabled(workspacePath)) {
    for (const row of listIntents(workspacePath)) {
      const meta = getQueueIntentMetaById(row.id)
      if (mergeAuthorized(row, meta)) {
        await byName.merge_intent_prs!.handler({ intentId: row.id })
      }
    }
  }

  const cont = hasTrackedQueueIntents(workspacePath)
  await byName.complete_scheduling_round!.handler({
    continueScheduling: cont,
    reason: cont ? '仍有待跟踪意图' : '队列已清空',
  })
}

let agentRoundRunner: (workspacePath: string) => Promise<void> = runSchedulingAgentRound

export function setSchedulingAgentRoundRunnerForTests(
  fn: (workspacePath: string) => Promise<void>,
): void {
  agentRoundRunner = fn
}

export function resetSchedulingAgentRoundRunnerForTests(): void {
  agentRoundRunner = runDeterministicSchedulingRound
}

function loopFor(workspaceRef: string, clock: Clock = Date.now): QueueSchedulingLoop {
  const key = loopKey(workspaceRef)
  let loop = loops.get(key)
  if (!loop) {
    loop = new QueueSchedulingLoop(key, clock, agentRoundRunner)
    loops.set(key, loop)
  }
  return loop
}

export function startQueueSchedulingLoop(workspaceRef: string): void {
  loopFor(workspaceRef).start()
}

/** Start the scheduling loop when the queue is running and idle, without resetting an active round. */
export function ensureQueueSchedulingLoop(workspaceRef: string): void {
  const key = loopKey(workspaceRef)
  const control = getQueueControl(key)
  if (control.state !== 'running') return
  if (!hasTrackedQueueIntents(key)) return
  const existing = loops.get(key)
  if (existing?.active) return
  loopFor(workspaceRef).start()
}

export function stopQueueSchedulingLoop(workspaceRef: string): void {
  const key = loopKey(workspaceRef)
  loops.get(key)?.stop()
  loops.delete(key)
}

export function resetQueueSchedulingForTests(): void {
  for (const loop of loops.values()) loop.stop()
  loops.clear()
  resetQueueSchedulerRoundMsForTests()
  resetSchedulingAgentRoundRunnerForTests()
  resetQueueSchedulerStateForTests()
}
