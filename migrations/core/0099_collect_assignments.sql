-- Installation-local answer authority. The question and answer stay in the wait.
CREATE TABLE crank_collect_assignments (
 id TEXT PRIMARY KEY,
 wait_id TEXT NOT NULL UNIQUE REFERENCES crank_waits(id) ON DELETE CASCADE,
 assignee_id TEXT NOT NULL,
 assignee_version INTEGER NOT NULL,
 owner_id TEXT NOT NULL,
 owner_version INTEGER NOT NULL,
 assigned_at TEXT NOT NULL
);
CREATE INDEX crank_collect_assignments_inbox ON crank_collect_assignments(assignee_id,assigned_at);
