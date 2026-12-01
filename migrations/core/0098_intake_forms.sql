CREATE TABLE crank_intake_forms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workflow_id TEXT NOT NULL REFERENCES crank_workflows(id),
  version_id TEXT NOT NULL REFERENCES crank_workflow_versions(id),
  owner_id TEXT NOT NULL,
  owner_version INTEGER NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  created_at TEXT NOT NULL
);

-- Local receiving authority is deliberately excluded from portable archives.
CREATE TABLE crank_intake_members (
  form_id TEXT NOT NULL REFERENCES crank_intake_forms(id),
  operator_id TEXT NOT NULL,
  PRIMARY KEY(form_id,operator_id)
);

-- There is only one payload copy, under the ordinary run retention and erasure rules.
CREATE TABLE crank_intake_submissions (
  run_id TEXT PRIMARY KEY REFERENCES crank_wf_runs(id),
  form_id TEXT NOT NULL REFERENCES crank_intake_forms(id),
  key_digest TEXT NOT NULL,
  UNIQUE(form_id,key_digest)
);
