import type {
  QueueSchedulerPhase,
  QueueSchedulerTrigger,
  QueueSchedulerView,
} from '@ccc/shared/protocol'
import { getQueueSchedulerRoundMs } from '../../kernel/config/index.js'
import { getQueueControl } from './queue-store.js'
import { runSchedulingAgentRound } from './queue-scheduler-session.js'
import type { SchedulingPlan, SchedulingSnapshot } from './queue-scheduler-tools.js'
import {
  claimSchedulingRound,
  finishSchedulingRound,
  openSchedulingRound,
  restoreScheduler,
  schedulingHistory,
  setSchedulingDeadline,
  updateSchedulingBinding,
} from './queue-scheduler-store.js'

interface SchedulerHost {
  inspect(): SchedulingSnapshot
  dispatch(mergeIntentId: string | null): string[]
  publish(): void
}

export class QueueSchedulerSession {
  private current: QueueSchedulerView | null = null
  private alarm: ReturnType<typeof setTimeout> | null = null
  private active: AbortController | null = null
  private draining: Promise<void> = Promise.resolve()
  private tracked = false

  constructor(
    private readonly workspace: string,
    private readonly host: SchedulerHost,
    private readonly runAgent = runSchedulingAgentRound,
  ) {}

  get view(): QueueSchedulerView | null {
    return this.current
  }

  // Maintenance can discover new work or a drained queue. It never restarts
  // a live turn or changes an existing deadline.
  sync(state: 'paused' | 'running', tracked: boolean): void {
    this.tracked = tracked
    try {
      const cold = !this.current
      if (!this.current) {
        const id = restoreScheduler(this.workspace)
        this.current = { id, phase: 'starting', rounds: schedulingHistory(id) }
      }
      const view = this.current
      if (state === 'paused') {
        this.halt('paused')
        return
      }
      if (this.active) return
      if (!tracked) {
        this.halt('standby')
        return
      }
      if (this.alarm) return
      const last = view.rounds[0]
      if (cold && last?.nextCheckAt != null) {
        this.arm(last.nextCheckAt, last.wakeReason ?? 'deadline')
        return
      }
      const trigger =
        view.phase === 'paused'
          ? 'resume'
          : view.phase === 'standby'
            ? 'queued'
            : last
              ? 'recovery'
              : 'start'
      this.arm(Date.now(), trigger)
    } catch (err) {
      this.failed(err)
    }
  }

  private clearAlarm(): void {
    if (this.alarm) clearTimeout(this.alarm)
    this.alarm = null
  }

  private halt(phase: QueueSchedulerPhase): void {
    this.clearAlarm()
    this.active?.abort()
    this.active = null
    const view = this.current
    if (!view) return
    view.phase = phase
    const last = view.rounds[0]
    if (!last) return
    if (last.finishedAt === null) {
      last.finishedAt = Date.now()
      last.outcome = 'interrupted'
      finishSchedulingRound(view.id, last)
    } else if (last.nextCheckAt !== null) {
      setSchedulingDeadline(view.id, last.roundNo, null, null)
      last.nextCheckAt = null
      last.wakeReason = null
    }
  }

  pause(): void {
    try {
      this.halt('paused')
    } catch (err) {
      this.failed(err)
    }
  }

  stop(): void {
    try {
      this.halt('stopped')
    } catch (err) {
      this.failed(err)
    }
    this.current = null
  }

  // Shutdown preserves a sleeping deadline. An open round is recovered as
  // interrupted when the workspace is next loaded.
  dispose(): void {
    this.clearAlarm()
    this.active?.abort()
    this.active = null
    this.current = null
  }

  checkNow(rebuild = false): boolean {
    if (
      !this.current ||
      (this.current.phase !== 'sleeping' && this.current.phase !== 'recovering') ||
      this.active ||
      !this.tracked ||
      getQueueControl(this.workspace).state !== 'running'
    )
      return false
    this.arm(Date.now(), rebuild ? 'rebuild' : 'manual')
    this.host.publish()
    return true
  }

  noteQualifiedStop(): void {
    const view = this.current
    const last = view?.rounds[0]
    if (!view || view.phase !== 'sleeping' || !last?.nextCheckAt || last.wakeReason !== 'deadline')
      return
    const at = Date.now() + 30_000
    if (at >= last.nextCheckAt) return
    try {
      setSchedulingDeadline(view.id, last.roundNo, at, 'early')
      last.nextCheckAt = at
      last.wakeReason = 'early'
      this.arm(at, 'early')
      this.host.publish()
    } catch (err) {
      this.failed(err)
    }
  }

  private arm(at: number, trigger: QueueSchedulerTrigger): void {
    this.clearAlarm()
    const view = this.current
    if (!view) return
    view.phase = at <= Date.now() ? 'starting' : trigger === 'recovery' ? 'recovering' : 'sleeping'
    this.alarm = setTimeout(
      () => {
        this.alarm = null
        if (view !== this.current || this.active) return
        const token = new AbortController()
        this.active = token
        // An aborted driver may still be restoring its MCP configuration.
        this.draining = this.draining
          .then(() => this.turn(view, trigger, token))
          .catch((err) => {
            if (!token.signal.aborted) this.failed(err)
          })
      },
      Math.max(0, at - Date.now()),
    )
    this.alarm.unref?.()
  }

  private failed(err: unknown): void {
    console.error('[c3:queue] scheduler unavailable', this.workspace, err)
    this.clearAlarm()
    this.active?.abort()
    this.active = null
    this.current = null
    this.host.publish()
  }

  private async turn(
    view: QueueSchedulerView,
    trigger: QueueSchedulerTrigger,
    token: AbortController,
  ): Promise<void> {
    const signal = token.signal
    if (signal.aborted) return
    if (getQueueControl(this.workspace).state !== 'running') {
      this.halt('paused')
      return
    }
    const prior = view.rounds[0]
    const round = openSchedulingRound(
      this.workspace,
      view.id,
      (prior?.roundNo ?? 0) + 1,
      trigger,
      trigger === 'rebuild' ? null : (prior?.agentSessionId ?? null),
    )
    view.rounds = [round, ...view.rounds.slice(0, 29)]
    view.phase = 'checking'
    this.host.publish()
    let plan: SchedulingPlan | null = null
    try {
      const snapshot = this.host.inspect()
      this.tracked = snapshot.tracked
      const needsAgent = snapshot.actions.length > 0 || snapshot.mergeIntentId !== null
      if (needsAgent) {
        let bindingFailed = false
        plan = await this.runAgent({
          workspacePath: this.workspace,
          schedulerId: view.id,
          round,
          snapshot,
          signal,
          history: view.rounds.slice(1, 6),
          bind: (sessionId) => {
            if (signal.aborted) return
            try {
              updateSchedulingBinding(view.id, round.roundNo, sessionId)
            } catch (err) {
              // The relay converts thrown callbacks to driver failures. A lost
              // binding must also prevent its otherwise safe local fallback.
              bindingFailed = true
              throw err
            }
            round.agentSessionId = sessionId
            this.host.publish()
          },
        })
        if (bindingFailed) throw new Error('scheduler binding not persisted')
      }
      if (signal.aborted) return
      if (
        getQueueControl(this.workspace).state !== 'running' ||
        !claimSchedulingRound(view.id, round.roundNo)
      ) {
        throw new Error('scheduling claim refused')
      }
      round.outcome = needsAgent ? (plan ? 'agent' : 'fallback') : 'local'
      if (needsAgent || snapshot.recoverMerge) {
        view.phase = 'dispatching'
        this.host.publish()
        // Only a sealed Agent plan can authorize a NEW merge. A local pass may
        // reconcile an earlier, uncertain forge result without resending it.
        const actions = this.host.dispatch(plan?.mergeIntentId ?? null)
        round.summary = actions.length ? actions.join(' · ') : null
      } else {
        round.summary = null
      }
      if (plan?.reason) round.summary = [round.summary, plan.reason].filter(Boolean).join(' · ')
      if (round.summary) round.summary = round.summary.slice(0, 512)
    } catch (err) {
      if (signal.aborted) return
      console.error('[c3:queue] scheduling check failed', this.workspace, err)
      round.outcome = 'failed'
    }
    if (signal.aborted) return
    const now = Date.now()
    round.finishedAt = now
    if (this.tracked) {
      const interval = getQueueSchedulerRoundMs(this.workspace)
      round.nextCheckAt = now + Math.min(interval, plan?.waitMs ?? interval)
      round.wakeReason = round.outcome === 'failed' ? 'recovery' : 'deadline'
    }
    finishSchedulingRound(view.id, round)
    this.active = null
    if (round.nextCheckAt !== null) this.arm(round.nextCheckAt, round.wakeReason ?? 'deadline')
    else view.phase = 'standby'
    this.host.publish()
  }
}
