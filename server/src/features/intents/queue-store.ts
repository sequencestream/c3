/**
 * Queue scheduling persistence over the shared {@link Db} (c3.db).
 *
 * Owns the queue tables:
 *  - `queue_workspace_state` — whether a workspace's queue is running/paused and
 *    which intents the user force-skipped, so a restart resumes what the user
 *    actually asked for instead of silently going idle.
 *  - `queue_scheduler_round` — durable session binding, claim, result and wake-up.
 *  - `queue_intent_state` — the ONLY per-intent scheduling state that survives a
 *    restart: consecutive failures, backoff deadline, park flag + reason, and the
 *    self-excitation cooldown. Everything else (run phase, current session, gate
 *    results) is re-derived from the ledger and run liveness on every pass.
 *  - `queue_decision_log` — per tick/intent audit of what the kernel chose and
 *    why. Deliberately NOT the automation `automation_execution_logs` table: that
 *    one is metered per automation execution, a different granularity.
 *
 * Workspace control changes take effect only after a successful write.
 * Per-intent gates keep an in-memory mirror when a metadata write fails.
 */
import { randomUUID } from 'node:crypto'
import { workspaceNameFor } from '../../state.js'

const workspaceKey = workspaceNameFor
import type {
  QueueIntentMeta,
  QueueMergeGrant,
  QueueMergePhase,
  QueueReasonCode,
  QueueReviewClaim,
  QueueRunState,
} from '../../kernel/queue/index.js'
import { QUEUE_MERGE_PHASES, emptyQueueIntentMeta } from '../../kernel/queue/index.js'
import { getDb, isDbAvailable, type Db } from '../../kernel/infra/db.js'

/** Keep the decision log bounded; older rows are pruned per workspace. */
const DECISION_LOG_RETENTION = 2000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS queue_workspace_state (
  workspace_name TEXT PRIMARY KEY,
  state          TEXT NOT NULL,
  started_at     INTEGER,
  force_skipped  TEXT NOT NULL DEFAULT '[]',
  updated_at     INTEGER NOT NULL,
  scheduler_id   TEXT
);
-- 调度会话连续回合的执行认领、会话绑定与下次唤醒计划。时间单位为 epoch ms。
CREATE TABLE IF NOT EXISTS queue_scheduler_round (
  scheduler_id     TEXT NOT NULL,
  round_no         INTEGER NOT NULL,
  workspace_name   TEXT NOT NULL,
  agent_session_id TEXT,
  trigger          TEXT NOT NULL,
  started_at       INTEGER NOT NULL,
  claimed_at       INTEGER,
  finished_at      INTEGER,
  outcome          TEXT,
  summary          TEXT,
  next_check_at    INTEGER,
  wake_reason      TEXT,
  PRIMARY KEY (scheduler_id, round_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_scheduler_open
  ON queue_scheduler_round(workspace_name) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_queue_scheduler_recent
  ON queue_scheduler_round(workspace_name, started_at DESC);

CREATE TABLE IF NOT EXISTS queue_intent_state (
  intent_id      TEXT PRIMARY KEY,
  workspace_name TEXT NOT NULL,
  failure_count  INTEGER NOT NULL DEFAULT 0,
  backoff_count  INTEGER NOT NULL DEFAULT 0,
  backoff_until  INTEGER,
  parked         INTEGER NOT NULL DEFAULT 0,
  park_reason    TEXT,
  park_detail    TEXT,
  cooldown_until INTEGER,
  review_claim     TEXT,
  merge_grant      TEXT,
  merge_phase      TEXT NOT NULL DEFAULT 'none',
  merge_detail     TEXT,
  merge_started_at INTEGER,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_intent_workspace ON queue_intent_state(workspace_name);
CREATE TABLE IF NOT EXISTS queue_decision_log (
  id             TEXT PRIMARY KEY,
  tick_id        TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  intent_id      TEXT NOT NULL,
  decided_at     INTEGER NOT NULL,
  action         TEXT NOT NULL,
  blocked_gate   TEXT,
  reject_reason  TEXT,
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  backoff_count  INTEGER NOT NULL DEFAULT 0,
  next_wakeup_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_queue_decision_workspace ON queue_decision_log(workspace_name, decided_at DESC);
CREATE INDEX IF NOT EXISTS idx_queue_decision_intent ON queue_decision_log(intent_id, decided_at DESC);
`

let schemaReady = false

/**
 * The auto-merge columns, added to an EXISTING `queue_intent_state`.
 *
 * Guarded on `PRAGMA table_info` rather than a version counter, so it is
 * idempotent and re-entrant; a db interrupted halfway simply re-adds the missing
 * column next time. Nothing is back-filled: a historic row reads as "no review
 * claim, no credential, phase `none`", which is exactly "this intent is merged by
 * a human" — the one safe default, since no stored fact could prove otherwise.
 */
const MERGE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['review_claim', 'TEXT'],
  ['merge_grant', 'TEXT'],
  ['merge_phase', "TEXT NOT NULL DEFAULT 'none'"],
  ['merge_detail', 'TEXT'],
  ['merge_started_at', 'INTEGER'],
]

function ensureMergeColumns(d: Db): void {
  const cols = new Set(
    d.all<{ name: string }>('PRAGMA table_info(queue_intent_state)').map((c) => c.name),
  )
  for (const [col, decl] of MERGE_COLUMNS) {
    if (cols.has(col)) continue
    d.exec(`ALTER TABLE queue_intent_state ADD COLUMN ${col} ${decl}`)
  }
}

function db(): Db | null {
  if (!isDbAvailable()) return null
  const d = getDb()
  if (!d) return null
  if (!schemaReady) {
    d.exec(SCHEMA)
    if (
      !d
        .all<{ name: string }>('PRAGMA table_info(queue_workspace_state)')
        .some((c) => c.name === 'scheduler_id')
    ) {
      d.exec('ALTER TABLE queue_workspace_state ADD COLUMN scheduler_id TEXT')
    }
    ensureMergeColumns(d)
    schemaReady = true
  }
  return d
}

export function queueSchedulerDb(): Db {
  const d = db()
  if (!d) throw new Error('queue store unavailable')
  return d
}

/** Test hook: forget the lazily-created schema flag and the in-memory mirror. */
export function resetQueueStoreForTests(): void {
  schemaReady = false
  metaMirror.clear()
  controlMirror.clear()
}

export function isQueueStoreAvailable(): boolean {
  return db() !== null
}

// ---------------------------------------------------------------------------
// In-memory mirror
// ---------------------------------------------------------------------------

/** Scoped mirror entry: which workspace an intent's metadata belongs to. */
interface MirroredMeta {
  workspacePath: string
  meta: QueueIntentMeta
}

const metaMirror = new Map<string, MirroredMeta>()
const controlMirror = new Map<string, QueueControlRow>()

export interface QueueControlRow {
  state: QueueRunState
  startedAt: number | null
  forceSkipped: string[]
}

const IDLE_CONTROL: QueueControlRow = { state: 'idle', startedAt: null, forceSkipped: [] }

// ---------------------------------------------------------------------------
// Workspace control state
// ---------------------------------------------------------------------------

interface ControlDbRow {
  state: string
  started_at: number | null
  force_skipped: string
}

/** Read a workspace's queue control state (idle when never started). */
export function getQueueControl(workspacePath: string): QueueControlRow {
  const key = workspaceKey(workspacePath)
  const cached = controlMirror.get(key)
  if (cached) return { ...cached, forceSkipped: [...cached.forceSkipped] }
  const d = db()
  if (!d) return { ...IDLE_CONTROL }
  const row = d.get<ControlDbRow>(
    'SELECT state, started_at, force_skipped FROM queue_workspace_state WHERE workspace_name=?',
    key,
  )
  if (!row) return { ...IDLE_CONTROL }
  const control: QueueControlRow = {
    state: normalizeRunState(row.state),
    startedAt: row.started_at,
    forceSkipped: parseIdList(row.force_skipped),
  }
  controlMirror.set(key, control)
  return { ...control, forceSkipped: [...control.forceSkipped] }
}

/** Persist a workspace's queue control state. Returns false when the db refused. */
export function setQueueControl(workspacePath: string, next: QueueControlRow): boolean {
  const key = workspaceKey(workspacePath)
  const d = db()
  if (!d) return false
  try {
    d.run(
      `INSERT INTO queue_workspace_state (workspace_name, state, started_at, force_skipped, updated_at, scheduler_id)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(workspace_name) DO UPDATE SET
         state=excluded.state,
         started_at=excluded.started_at,
         force_skipped=excluded.force_skipped,
         updated_at=excluded.updated_at,
         scheduler_id=CASE WHEN excluded.state='idle' THEN NULL
           ELSE COALESCE(queue_workspace_state.scheduler_id,excluded.scheduler_id) END`,
      key,
      next.state,
      next.startedAt,
      JSON.stringify(next.forceSkipped),
      Date.now(),
      next.state === 'idle' ? null : randomUUID(),
    )
    controlMirror.set(key, { ...next, forceSkipped: [...next.forceSkipped] })
    return true
  } catch (err) {
    console.error('[c3:queue] 队列控制状态写入失败:', err)
    return false
  }
}

/** Every workspace whose queue was left running/paused — the startup reconcile set. */
export function listActiveQueueWorkspaces(): string[] {
  const d = db()
  if (!d) return []
  try {
    const rows = d.all<{ workspace_name: string }>(
      "SELECT workspace_name FROM queue_workspace_state WHERE state IN ('running','paused')",
    )
    return rows.map((r) => r.workspace_name)
  } catch (err) {
    console.error('[c3:queue] 读取活跃队列工作区失败:', err)
    return []
  }
}

// ---------------------------------------------------------------------------
// Per-intent scheduling metadata
// ---------------------------------------------------------------------------

interface MetaDbRow {
  intent_id: string
  failure_count: number
  backoff_count: number
  backoff_until: number | null
  parked: number
  park_reason: string | null
  park_detail: string | null
  cooldown_until: number | null
  review_claim: string | null
  merge_grant: string | null
  merge_phase: string | null
  merge_detail: string | null
  merge_started_at: number | null
  updated_at: number
}

/**
 * Parse one JSON credential column. An unreadable or structurally wrong value
 * reads as ABSENT, never as a partially trusted credential: the whole point of
 * the grant is that it proves something, and half a proof authorizes nothing.
 */
function parseJsonColumn<T>(raw: string | null, guard: (v: unknown) => v is T): T | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return guard(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isReviewClaim(v: unknown): v is QueueReviewClaim {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return typeof r.sessionId === 'string' && Array.isArray(r.prs) && typeof r.claimedAt === 'number'
}

function isMergeGrant(v: unknown): v is QueueMergeGrant {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return (
    typeof r.reviewSessionId === 'string' && Array.isArray(r.prs) && typeof r.grantedAt === 'number'
  )
}

/** Narrow a stored phase string onto the closed set; anything else is `none`. */
function normalizeMergePhase(raw: string | null): QueueMergePhase {
  return (QUEUE_MERGE_PHASES as readonly string[]).includes(raw ?? '')
    ? (raw as QueueMergePhase)
    : 'none'
}

function toMeta(row: MetaDbRow): QueueIntentMeta {
  return {
    intentId: row.intent_id,
    failureCount: row.failure_count,
    backoffCount: row.backoff_count,
    backoffUntil: row.backoff_until,
    parked: row.parked === 1,
    parkReason: (row.park_reason as QueueReasonCode | null) ?? null,
    parkDetail: row.park_detail,
    cooldownUntil: row.cooldown_until,
    reviewClaim: parseJsonColumn(row.review_claim, isReviewClaim),
    mergeGrant: parseJsonColumn(row.merge_grant, isMergeGrant),
    mergePhase: normalizeMergePhase(row.merge_phase),
    mergeDetail: row.merge_detail,
    mergeStartedAt: row.merge_started_at,
    updatedAt: row.updated_at,
  }
}

/**
 * All scheduling metadata for a workspace, keyed by intent id. Intents with no
 * row are simply absent — callers read them as zero failures, not parked, no
 * backoff and no cooldown, which is exactly how historic intents behave.
 */
export function getQueueIntentMeta(workspacePath: string): Record<string, QueueIntentMeta> {
  const key = workspaceKey(workspacePath)
  const out: Record<string, QueueIntentMeta> = {}
  const d = db()
  if (d) {
    try {
      for (const row of d.all<MetaDbRow>(
        'SELECT * FROM queue_intent_state WHERE workspace_name=?',
        key,
      )) {
        out[row.intent_id] = toMeta(row)
      }
    } catch (err) {
      console.error('[c3:queue] 读取调度元数据失败:', err)
    }
  }
  // The mirror wins: it holds writes this process made, including ones the db
  // rejected. Without it a failed write would silently reset a failure counter.
  for (const [id, meta] of metaMirror) {
    if (meta.workspacePath === key) out[id] = meta.meta
  }
  return out
}

/** One intent's scheduling metadata (zero-valued when never scheduled). */
export function getQueueIntentMetaById(intentId: string): QueueIntentMeta {
  const mirrored = metaMirror.get(intentId)
  if (mirrored) return mirrored.meta
  const d = db()
  if (!d) return emptyQueueIntentMeta(intentId)
  try {
    const row = d.get<MetaDbRow>('SELECT * FROM queue_intent_state WHERE intent_id=?', intentId)
    return row ? toMeta(row) : emptyQueueIntentMeta(intentId)
  } catch (err) {
    console.error('[c3:queue] 读取调度元数据失败:', err)
    return emptyQueueIntentMeta(intentId)
  }
}

/** Upsert one intent's scheduling metadata. Returns false when the db refused. */
export function putQueueIntentMeta(workspacePath: string, meta: QueueIntentMeta): boolean {
  const key = workspaceKey(workspacePath)
  metaMirror.set(meta.intentId, { workspacePath: key, meta })
  const d = db()
  if (!d) return false
  try {
    d.run(
      `INSERT INTO queue_intent_state
         (intent_id, workspace_name, failure_count, backoff_count, backoff_until,
          parked, park_reason, park_detail, cooldown_until,
          review_claim, merge_grant, merge_phase, merge_detail, merge_started_at,
          updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(intent_id) DO UPDATE SET
         workspace_name=excluded.workspace_name,
         failure_count=excluded.failure_count,
         backoff_count=excluded.backoff_count,
         backoff_until=excluded.backoff_until,
         parked=excluded.parked,
         park_reason=excluded.park_reason,
         park_detail=excluded.park_detail,
         cooldown_until=excluded.cooldown_until,
         review_claim=excluded.review_claim,
         merge_grant=excluded.merge_grant,
         merge_phase=excluded.merge_phase,
         merge_detail=excluded.merge_detail,
         merge_started_at=excluded.merge_started_at,
         updated_at=excluded.updated_at`,
      meta.intentId,
      key,
      meta.failureCount,
      meta.backoffCount,
      meta.backoffUntil,
      meta.parked ? 1 : 0,
      meta.parkReason,
      meta.parkDetail,
      meta.cooldownUntil,
      meta.reviewClaim ? JSON.stringify(meta.reviewClaim) : null,
      meta.mergeGrant ? JSON.stringify(meta.mergeGrant) : null,
      meta.mergePhase,
      meta.mergeDetail,
      meta.mergeStartedAt,
      meta.updatedAt,
    )
    return true
  } catch (err) {
    console.error('[c3:queue] 调度元数据写入失败:', err)
    return false
  }
}

/**
 * A compare-and-set over the auto-merge fields, and the ONLY way the merge phase
 * moves to a value that authorizes an external call.
 *
 * Why not {@link putQueueIntentMeta}: that is a blind upsert, so two passes — or a
 * pass and a restart — could each read `pending` and each write `running`, and
 * both would then send the merge. Here the write is guarded on the phase AND the
 * serialized credential the caller believed it held, and it is CONFIRMED by a
 * read-back, because the db driver reports no row count. A guard that cannot be
 * confirmed fails closed: the caller must not call the forge.
 *
 * Returns `false` when the db is unavailable, when the expectation no longer
 * holds, or when the write could not be confirmed.
 */
export function claimQueueMergePhase(
  workspacePath: string,
  intentId: string,
  expect: { phase: QueueMergePhase; grant: QueueMergeGrant | null },
  next: { phase: QueueMergePhase; detail: string | null; startedAt: number | null },
): boolean {
  const d = db()
  // No durable store ⇒ no claim. An in-memory-only claim would be forgotten by a
  // restart, and the merge would be sent a second time.
  if (!d) return false
  const key = workspaceKey(workspacePath)
  const expectGrant = expect.grant ? JSON.stringify(expect.grant) : null
  const now = Date.now()
  try {
    // Read FIRST, so a phase that has already moved is refused outright. The
    // conditional UPDATE alone cannot refuse it: when its WHERE stops matching,
    // the row is left at `next.phase` (a prior claim's target), which the
    // read-back below would otherwise misread as "this claim succeeded".
    const before = d.get<{ merge_phase: string; merge_grant: string | null }>(
      'SELECT merge_phase, merge_grant FROM queue_intent_state WHERE intent_id=?',
      intentId,
    )
    if (!before) return false
    if (normalizeMergePhase(before.merge_phase) !== expect.phase) return false
    if (before.merge_grant !== expectGrant) return false

    d.run(
      `UPDATE queue_intent_state
          SET merge_phase=?, merge_detail=?, merge_started_at=?, updated_at=?
        WHERE intent_id=?
          AND workspace_name=?
          AND merge_phase=?
          AND merge_grant IS ?`,
      next.phase,
      next.detail,
      next.startedAt,
      now,
      intentId,
      key,
      expect.phase,
      expectGrant,
    )
    const row = d.get<MetaDbRow>('SELECT * FROM queue_intent_state WHERE intent_id=?', intentId)
    if (!row) return false
    const confirmed =
      normalizeMergePhase(row.merge_phase) === next.phase && row.merge_grant === expectGrant
    if (!confirmed) return false
    // Keep the mirror consistent with what actually landed, so the same process
    // cannot re-read a stale phase and claim twice.
    const mirrored = metaMirror.get(intentId)
    if (mirrored) metaMirror.set(intentId, { workspacePath: key, meta: toMeta(row) })
    return true
  } catch (err) {
    console.error('[c3:queue] 合并阶段条件认领失败:', err)
    return false
  }
}

/** Drop an intent's scheduling metadata (intent deleted). */
export function deleteQueueIntentMeta(intentId: string): void {
  metaMirror.delete(intentId)
  const d = db()
  if (!d) return
  try {
    d.run('DELETE FROM queue_intent_state WHERE intent_id=?', intentId)
    d.run('DELETE FROM queue_decision_log WHERE intent_id=?', intentId)
  } catch (err) {
    console.error('[c3:queue] 删除调度元数据失败:', err)
  }
}

// ---------------------------------------------------------------------------
// Decision log
// ---------------------------------------------------------------------------

export interface QueueDecisionRow {
  id: string
  tickId: string
  workspaceName: string
  intentId: string
  decidedAt: number
  action: string
  blockedGate: string | null
  rejectReason: string | null
  attemptCount: number
  backoffCount: number
  nextWakeupAt: number | null
}

export interface AppendDecisionInput {
  tickId: string
  workspacePath: string
  intentId: string
  decidedAt: number
  action: string
  blockedGate: string | null
  rejectReason: string | null
  attemptCount: number
  backoffCount: number
  nextWakeupAt: number | null
}

/**
 * Append decision rows for one pass. A write failure is reported and swallowed:
 * the log is an audit trail, so losing a row must never relax a gate or cause a
 * second launch — the next tick simply reconciles again.
 */
export function appendQueueDecisions(rows: readonly AppendDecisionInput[]): boolean {
  if (rows.length === 0) return true
  const d = db()
  if (!d) return false
  try {
    for (const r of rows) {
      d.run(
        `INSERT INTO queue_decision_log
           (id, tick_id, workspace_name, intent_id, decided_at, action, blocked_gate,
            reject_reason, attempt_count, backoff_count, next_wakeup_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        randomUUID(),
        r.tickId,
        workspaceKey(r.workspacePath),
        r.intentId,
        r.decidedAt,
        r.action,
        r.blockedGate,
        r.rejectReason,
        r.attemptCount,
        r.backoffCount,
        r.nextWakeupAt,
      )
    }
    pruneDecisionLog(d, workspaceKey(rows[0]!.workspacePath))
    return true
  } catch (err) {
    console.error('[c3:queue] 决策日志写入失败(不放宽任何闸门,下轮 tick 继续对账):', err)
    return false
  }
}

function pruneDecisionLog(d: Db, workspacePath: string): void {
  d.run(
    `DELETE FROM queue_decision_log
      WHERE workspace_name=? AND id NOT IN (
        SELECT id FROM queue_decision_log WHERE workspace_name=?
        ORDER BY decided_at DESC LIMIT ?
      )`,
    workspacePath,
    workspacePath,
    DECISION_LOG_RETENTION,
  )
}

function rowToDecision(r: {
  id: string
  tick_id: string
  workspace_name: string
  intent_id: string
  decided_at: number
  action: string
  blocked_gate: string | null
  reject_reason: string | null
  attempt_count: number
  backoff_count: number
  next_wakeup_at: number | null
}): QueueDecisionRow {
  return {
    id: r.id,
    tickId: r.tick_id,
    workspaceName: r.workspace_name,
    intentId: r.intent_id,
    decidedAt: r.decided_at,
    action: r.action,
    blockedGate: r.blocked_gate,
    rejectReason: r.reject_reason,
    attemptCount: r.attempt_count,
    backoffCount: r.backoff_count,
    nextWakeupAt: r.next_wakeup_at,
  }
}

/** Most recent decisions for a workspace, newest first. */
export function listQueueDecisions(workspacePath: string, limit = 200): QueueDecisionRow[] {
  const d = db()
  if (!d) return []
  try {
    return d
      .all<Parameters<typeof rowToDecision>[0]>(
        `SELECT * FROM queue_decision_log WHERE workspace_name=?
          ORDER BY decided_at DESC, rowid DESC LIMIT ?`,
        workspaceKey(workspacePath),
        limit,
      )
      .map(rowToDecision)
  } catch (err) {
    console.error('[c3:queue] 读取决策日志失败:', err)
    return []
  }
}

/** The latest decision for each of a workspace's intents. */
export function latestQueueDecisionByIntent(
  workspacePath: string,
): Record<string, QueueDecisionRow> {
  const out: Record<string, QueueDecisionRow> = {}
  // Newest-first scan; the first row seen per intent is its latest decision.
  for (const row of listQueueDecisions(workspacePath, DECISION_LOG_RETENTION)) {
    if (!out[row.intentId]) out[row.intentId] = row
  }
  return out
}

/** Most recent decisions for one intent, newest first. */
export function listQueueDecisionsForIntent(intentId: string, limit = 50): QueueDecisionRow[] {
  const d = db()
  if (!d) return []
  try {
    return d
      .all<Parameters<typeof rowToDecision>[0]>(
        `SELECT * FROM queue_decision_log WHERE intent_id=?
          ORDER BY decided_at DESC, rowid DESC LIMIT ?`,
        intentId,
        limit,
      )
      .map(rowToDecision)
  } catch (err) {
    console.error('[c3:queue] 读取意图决策日志失败:', err)
    return []
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function normalizeRunState(raw: string): QueueRunState {
  return raw === 'running' || raw === 'paused' ? raw : 'idle'
}

function parseIdList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}
