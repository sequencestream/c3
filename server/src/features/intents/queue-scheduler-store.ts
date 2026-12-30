import { randomUUID } from 'node:crypto'
import type { QueueSchedulerRound, QueueSchedulerTrigger } from '@ccc/shared/protocol'
import { workspaceNameFor } from '../../state.js'
import { queueSchedulerDb } from './queue-store.js'

const columns = `round_no AS roundNo, agent_session_id AS agentSessionId, trigger,
  started_at AS startedAt, finished_at AS finishedAt, outcome, summary,
  next_check_at AS nextCheckAt, wake_reason AS wakeReason`

/** A scheduler conversation can be replayed but must not accept interactive turns. */
export function isSchedulerConversation(id: string): boolean {
  return !!queueSchedulerDb().get(
    'SELECT 1 FROM queue_scheduler_round WHERE agent_session_id=? LIMIT 1',
    id,
  )
}

export function schedulingHistory(id: string, limit = 30): QueueSchedulerRound[] {
  return queueSchedulerDb().all<QueueSchedulerRound>(
    `SELECT ${columns} FROM queue_scheduler_round WHERE scheduler_id=? ORDER BY round_no DESC LIMIT ?`,
    id,
    limit,
  )
}

// Only one controller owns a workspace. On cold start invalidate any abandoned
// attempt before accepting a new plan. Its effects are reconciled, never replayed.
export function restoreScheduler(workspace: string): string {
  const d = queueSchedulerDb()
  const key = workspaceNameFor(workspace)
  d.run(
    "UPDATE queue_workspace_state SET scheduler_id=? WHERE workspace_name=? AND scheduler_id IS NULL AND state IN ('running','paused')",
    randomUUID(),
    key,
  )
  const id = d.get<{ scheduler_id: string }>(
    "SELECT scheduler_id FROM queue_workspace_state WHERE workspace_name=? AND state IN ('running','paused')",
    key,
  )?.scheduler_id
  if (!id) throw new Error('inactive scheduling session')
  d.run(
    "UPDATE queue_scheduler_round SET finished_at=?, outcome='interrupted' WHERE workspace_name=? AND finished_at IS NULL",
    Date.now(),
    key,
  )
  return id
}

export function openSchedulingRound(
  workspace: string,
  id: string,
  no: number,
  trigger: QueueSchedulerTrigger,
  agentId: string | null,
): QueueSchedulerRound {
  const d = queueSchedulerDb()
  const key = workspaceNameFor(workspace)
  const round = d.get<QueueSchedulerRound>(
    `INSERT INTO queue_scheduler_round
    (scheduler_id,round_no,workspace_name,trigger,started_at,agent_session_id)
    SELECT scheduler_id,?,workspace_name,?,?,? FROM queue_workspace_state
    WHERE workspace_name=? AND state='running' AND scheduler_id=? RETURNING ${columns}`,
    no,
    trigger,
    Date.now(),
    agentId,
    key,
    id,
  )
  if (!round) throw new Error('inactive scheduling session')
  d.run(
    `DELETE FROM queue_scheduler_round WHERE rowid IN (
    SELECT rowid FROM queue_scheduler_round WHERE workspace_name=? AND finished_at IS NOT NULL
    ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET 1999)`,
    key,
  )
  return round
}

export function updateSchedulingBinding(
  id: string,
  no: number,
  agentSessionId: string | null,
): void {
  const updated = queueSchedulerDb().get<{ round_no: number }>(
    'UPDATE queue_scheduler_round SET agent_session_id=? WHERE scheduler_id=? AND round_no=? AND finished_at IS NULL RETURNING round_no',
    agentSessionId,
    id,
    no,
  )
  if (!updated) throw new Error('inactive scheduling round')
}

export function claimSchedulingRound(id: string, no: number): boolean {
  return !!queueSchedulerDb().get<{ round_no: number }>(
    `UPDATE queue_scheduler_round SET claimed_at=?
    WHERE scheduler_id=? AND round_no=? AND claimed_at IS NULL AND finished_at IS NULL
    AND EXISTS (SELECT 1 FROM queue_workspace_state w WHERE w.workspace_name=queue_scheduler_round.workspace_name
      AND w.scheduler_id=queue_scheduler_round.scheduler_id AND w.state='running') RETURNING round_no`,
    Date.now(),
    id,
    no,
  )
}

export function finishSchedulingRound(id: string, round: QueueSchedulerRound): void {
  const updated = queueSchedulerDb().get<{ round_no: number }>(
    `UPDATE queue_scheduler_round
    SET finished_at=?, outcome=?, summary=?, next_check_at=?, wake_reason=?,agent_session_id=?
    WHERE scheduler_id=? AND round_no=? AND finished_at IS NULL RETURNING round_no`,
    round.finishedAt,
    round.outcome,
    round.summary,
    round.nextCheckAt,
    round.wakeReason,
    round.agentSessionId,
    id,
    round.roundNo,
  )
  if (!updated) throw new Error('inactive scheduling round')
}

export function setSchedulingDeadline(
  id: string,
  no: number,
  at: number | null,
  reason: QueueSchedulerRound['wakeReason'],
): void {
  const updated = queueSchedulerDb().get<{ round_no: number }>(
    `UPDATE queue_scheduler_round SET next_check_at=?,wake_reason=?
    WHERE scheduler_id=? AND round_no=? AND finished_at IS NOT NULL RETURNING round_no`,
    at,
    reason,
    id,
    no,
  )
  if (!updated) throw new Error('missing scheduling round')
}
