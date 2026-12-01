-- Extend retained sample provenance while preserving stored samples and test-output capture.
DROP TRIGGER crank_test_sample_insert;
DROP TRIGGER crank_test_sample_update;

-- Preserve rowids as well as columns so older archives can bridge this CHECK change.
CREATE TABLE crank_workflow_samples_before_feed AS
  SELECT rowid AS saved_rowid, * FROM crank_workflow_samples;
DROP TABLE crank_workflow_samples;
CREATE TABLE crank_workflow_samples (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES crank_workflows(id),
  step_path TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('manual','webhook','history','schema','feed')),
  source_id TEXT,
  source_time TEXT,
  payload_json TEXT NOT NULL,
  uploads_json TEXT NOT NULL DEFAULT '[]',
  selected INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0,1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  schema_digest TEXT
);
INSERT INTO crank_workflow_samples(rowid,id,workflow_id,step_path,source,source_id,source_time,payload_json,uploads_json,selected,created_by,created_at,schema_digest)
  SELECT saved_rowid,id,workflow_id,step_path,source,source_id,source_time,payload_json,uploads_json,selected,created_by,created_at,schema_digest
  FROM crank_workflow_samples_before_feed;
DROP TABLE crank_workflow_samples_before_feed;
CREATE INDEX crank_workflow_samples_workflow ON crank_workflow_samples(workflow_id,created_at);
CREATE UNIQUE INDEX crank_workflow_samples_selected ON crank_workflow_samples(workflow_id,step_path) WHERE selected=1;

CREATE TRIGGER crank_test_sample_insert AFTER INSERT ON crank_wf_steps
WHEN NEW.status='succeeded' AND NEW.output_json IS NOT NULL AND EXISTS (
  SELECT 1 FROM crank_wf_runs r JOIN crank_workflow_versions v ON v.id=r.version_id
  JOIN crank_workflows w ON w.id=r.workflow_id
  WHERE r.id=NEW.run_id AND r.mode='test' AND r.payload_expired_at IS NULL
    AND json_extract(v.declared_json,'$.sample_capture')=1
    AND (json_extract(v.declared_json,'$.test_step_path') IS NULL OR json_extract(v.declared_json,'$.test_step_path')=NEW.path)
    AND w.draft_json=json_extract(v.declared_json,'$.sample_draft_json')
    AND w.status!='paused' AND w.owner_id!='restore:awaiting-adoption'
)
BEGIN
  UPDATE crank_workflow_samples SET selected=0
    WHERE workflow_id=(SELECT workflow_id FROM crank_wf_runs WHERE id=NEW.run_id) AND step_path=NEW.path;
  INSERT INTO crank_workflow_samples(id,workflow_id,step_path,source,source_id,source_time,payload_json,selected,created_by,created_at,schema_digest)
    SELECT 'test-sample:'||r.id||':'||NEW.path,r.workflow_id,NEW.path,'history',r.id,NEW.finished_at,NEW.output_json,1,r.created_by,NEW.finished_at,
      json_extract(v.declared_json,'$.sample_schemas."'||NEW.path||'"')
    FROM crank_wf_runs r JOIN crank_workflow_versions v ON v.id=r.version_id WHERE r.id=NEW.run_id
    ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json,source_time=excluded.source_time,selected=1;
END;

CREATE TRIGGER crank_test_sample_update AFTER UPDATE OF status,output_json ON crank_wf_steps
WHEN NEW.status='succeeded' AND NEW.output_json IS NOT NULL AND EXISTS (
  SELECT 1 FROM crank_wf_runs r JOIN crank_workflow_versions v ON v.id=r.version_id
  JOIN crank_workflows w ON w.id=r.workflow_id
  WHERE r.id=NEW.run_id AND r.mode='test' AND r.payload_expired_at IS NULL
    AND json_extract(v.declared_json,'$.sample_capture')=1
    AND (json_extract(v.declared_json,'$.test_step_path') IS NULL OR json_extract(v.declared_json,'$.test_step_path')=NEW.path)
    AND w.draft_json=json_extract(v.declared_json,'$.sample_draft_json')
    AND w.status!='paused' AND w.owner_id!='restore:awaiting-adoption'
)
BEGIN
  UPDATE crank_workflow_samples SET selected=0
    WHERE workflow_id=(SELECT workflow_id FROM crank_wf_runs WHERE id=NEW.run_id) AND step_path=NEW.path;
  INSERT INTO crank_workflow_samples(id,workflow_id,step_path,source,source_id,source_time,payload_json,selected,created_by,created_at,schema_digest)
    SELECT 'test-sample:'||r.id||':'||NEW.path,r.workflow_id,NEW.path,'history',r.id,NEW.finished_at,NEW.output_json,1,r.created_by,NEW.finished_at,
      json_extract(v.declared_json,'$.sample_schemas."'||NEW.path||'"')
    FROM crank_wf_runs r JOIN crank_workflow_versions v ON v.id=r.version_id WHERE r.id=NEW.run_id
    ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json,source_time=excluded.source_time,selected=1;
END;
