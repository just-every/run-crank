ALTER TABLE crank_state_tables ADD COLUMN row_workflow_id TEXT;

CREATE UNIQUE INDEX crank_table_row_runs
 ON crank_wf_runs(workflow_id, trigger_kind, source_id)
 WHERE trigger_kind='table_row' AND repair_of IS NULL;
