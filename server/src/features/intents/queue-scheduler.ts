/**
 * Per-workspace scheduling loop: one tool-agent round, then a workspace-configured
 * inter-round wait before the next round while the queue is running and still has tracked intents.
 * The wait may end early after a qualified queue-orchestration session stop.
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

/** Earliest next round after the first qualified session stop in a wait period (tests). */
export let queueSchedulerEarlyAfterStopMs = 30_000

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

export function setQueueSchedulerEarlyAfterStopMsForTests(ms: number): void {
  queueSchedulerEarlyAfterStopMs = ms
}

export function resetQueueSchedulerEarlyAfterStopMsForTests(): void {
  queueSchedulerEarlyAfterStopMs = 30_000
}

type Clock = () => number

class QueueSchedulingLoop {
  private timer: ReturnType<typeof setTimeout> | null = null
  private roundInFlight = false
  /** Regular inter-round deadline for the current wait period. */
  private regularAt: number | null = null
  /** First qualified session stop in this wait period; drives early reschedule only. */
  private firstStopAt: number | null = null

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
    this.regularAt = null
    this.firstStopAt = null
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

  /** During inter-round wait only: pull the next round earlier after a qualified session stop. */
  noteQualifiedSessionStop(): void {
    if (this.roundInFlight || this.timer === null || this.regularAt === null) return
    if (this.firstStopAt === null) {
      this.firstStopAt = this.clock()
    }
    const earlyAt = this.firstStopAt + queueSchedulerEarlyAfterStopMs
    this.armTimerAt(Math.min(this.regularAt, earlyAt))
  }

  private scheduleRound(delayMs: number): void {
    this.firstStopAt = null
    if (delayMs <= 0) {
      this.regularAt = null
      setSchedulerNextRoundAt(this.workspacePath, null)
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = setTimeout(() => void this.runRound(), 0)
      this.timer.unref?.()
      return
    }
    const at = this.clock() + delayMs
    this.regularAt = at
    this.armTimerAt(at)
  }

  private armTimerAt(at: number | null): void {
    setSchedulerNextRoundAt(this.workspacePath, at)
    if (this.timer !== null) clearTimeout(this.timer)
    if (at === null) {
      this.timer = null
      return
    }
    const delayMs = Math.max(0, at - this.clock())
    this.timer = setTimeout(() => void this.runRound(), delayMs)
    this.timer.unref?.()
  }

  private async runRound(): Promise<void> {
    if (this.roundInFlight) return
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.regularAt = null
    this.firstStopAt = null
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

export function noteQualifiedQueueSessionStop(workspaceRef: string): void {
  loopFor(workspaceRef).noteQualifiedSessionStop()
}

export function resetQueueSchedulingForTests(): void {
  for (const loop of loops.values()) loop.stop()
  loops.clear()
  resetQueueSchedulerRoundMsForTests()
  resetQueueSchedulerEarlyAfterStopMsForTests()
  resetSchedulingAgentRoundRunnerForTests()
  resetQueueSchedulerStateForTests()
}
