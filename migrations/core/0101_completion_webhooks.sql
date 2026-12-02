CREATE TABLE crank_completion_subscriptions (
 id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES crank_workflows(id) ON DELETE CASCADE,
 endpoint TEXT NOT NULL, secret_iv TEXT, secret_ciphertext TEXT, secret_version INTEGER NOT NULL DEFAULT 1,
 created_at TEXT NOT NULL, rotated_at TEXT, revoked_at TEXT
);
CREATE INDEX crank_completion_subscriptions_workflow ON crank_completion_subscriptions(workflow_id, id);
CREATE UNIQUE INDEX crank_completion_subscriptions_active_endpoint ON crank_completion_subscriptions(workflow_id, endpoint) WHERE revoked_at IS NULL;

CREATE TABLE crank_completion_deliveries (
 subscription_id TEXT NOT NULL REFERENCES crank_completion_subscriptions(id) ON DELETE CASCADE,
 event_seq INTEGER NOT NULL, run_id TEXT NOT NULL REFERENCES crank_wf_runs(id) ON DELETE CASCADE,
 outcome TEXT NOT NULL, occurred_at TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','delivered','failed','cancelled')),
 attempt_count INTEGER NOT NULL DEFAULT 0, due_at TEXT, lease_id TEXT, lease_until TEXT,
 PRIMARY KEY(subscription_id, event_seq)
);
CREATE INDEX crank_completion_deliveries_run ON crank_completion_deliveries(run_id);
CREATE INDEX crank_completion_deliveries_due ON crank_completion_deliveries(due_at) WHERE state='queued';
CREATE INDEX crank_completion_deliveries_lease ON crank_completion_deliveries(lease_until) WHERE state='sending';

CREATE TABLE crank_completion_attempts (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 subscription_id TEXT NOT NULL, event_seq INTEGER NOT NULL, number INTEGER NOT NULL,
 secret_version INTEGER NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
 outcome TEXT NOT NULL DEFAULT 'sending', http_status INTEGER,
 FOREIGN KEY(subscription_id, event_seq) REFERENCES crank_completion_deliveries(subscription_id, event_seq) ON DELETE CASCADE,
 UNIQUE(subscription_id, event_seq, number)
);
CREATE INDEX crank_completion_attempts_history ON crank_completion_attempts(subscription_id, seq);

-- Fan out only newly emitted production status events, in the same transaction.
CREATE TRIGGER crank_completion_enqueue AFTER INSERT ON crank_ops_events
WHEN NEW.event='run.status' AND NEW.status IN ('succeeded','failed','stopped_by_filter','stopped_by_search','cancelled','rejected')
BEGIN
 INSERT INTO crank_completion_deliveries(subscription_id,event_seq,run_id,outcome,occurred_at,due_at)
 SELECT id,NEW.seq,NEW.run_id,NEW.status,NEW.at,NEW.at FROM crank_completion_subscriptions
 WHERE workflow_id=NEW.workflow_id AND revoked_at IS NULL;
END;
