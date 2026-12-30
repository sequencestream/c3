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
