/** In-process scheduling round metadata (not durable across restart). */

export interface SchedulingRoundDecision {
  continueScheduling: boolean
  reason: string
  sessionId: string
  decidedAt: number
}

const lastRoundByWorkspace = new Map<string, SchedulingRoundDecision>()
/** tickId → workspacePath for fallback detection after an agent round. */
const openRoundTickByWorkspace = new Map<string, string>()

export function markSchedulingRoundOpen(tickId: string, workspacePath: string): void {
  openRoundTickByWorkspace.set(workspacePath, tickId)
}

export function markSchedulingRoundSettled(tickId: string, workspacePath: string): void {
  if (openRoundTickByWorkspace.get(workspacePath) === tickId) {
    openRoundTickByWorkspace.delete(workspacePath)
  }
}

export function schedulingRoundNeedsFallback(tickId: string, workspacePath: string): boolean {
  return openRoundTickByWorkspace.get(workspacePath) === tickId
}
const nextRoundAtByWorkspace = new Map<string, number>()
const schedulingSessionByWorkspace = new Map<string, string>()

export function recordRoundDecision(
  workspacePath: string,
  decision: Omit<SchedulingRoundDecision, 'decidedAt'>,
): void {
  lastRoundByWorkspace.set(workspacePath, { ...decision, decidedAt: Date.now() })
}

export function getLastSchedulingRoundDecision(
  workspacePath: string,
): SchedulingRoundDecision | null {
  return lastRoundByWorkspace.get(workspacePath) ?? null
}

export function setSchedulerNextRoundAt(workspacePath: string, at: number | null): void {
  if (at === null) nextRoundAtByWorkspace.delete(workspacePath)
  else nextRoundAtByWorkspace.set(workspacePath, at)
}

export function getSchedulerNextRoundAt(workspacePath: string): number | null {
  return nextRoundAtByWorkspace.get(workspacePath) ?? null
}

export function setSchedulingSessionId(workspacePath: string, sessionId: string | null): void {
  if (!sessionId) schedulingSessionByWorkspace.delete(workspacePath)
  else schedulingSessionByWorkspace.set(workspacePath, sessionId)
}

export function getSchedulingSessionId(workspacePath: string): string | null {
  return schedulingSessionByWorkspace.get(workspacePath) ?? null
}

export function resetQueueSchedulerStateForTests(): void {
  lastRoundByWorkspace.clear()
  nextRoundAtByWorkspace.clear()
  schedulingSessionByWorkspace.clear()
  openRoundTickByWorkspace.clear()
}
