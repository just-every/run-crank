-- A blank endpoint marks archived history without a receiving address or consent.
DROP INDEX crank_completion_subscriptions_active_endpoint;
CREATE UNIQUE INDEX crank_completion_subscriptions_active_endpoint
 ON crank_completion_subscriptions(workflow_id, endpoint) WHERE revoked_at IS NULL AND endpoint != '';

DROP TRIGGER crank_completion_enqueue;
CREATE TRIGGER crank_completion_enqueue AFTER INSERT ON crank_ops_events
WHEN NEW.event='run.status' AND NEW.status IN ('succeeded','failed','stopped_by_filter','stopped_by_search','cancelled','rejected')
BEGIN
 INSERT INTO crank_completion_deliveries(subscription_id,event_seq,run_id,outcome,occurred_at,due_at)
 SELECT id,NEW.seq,NEW.run_id,NEW.status,NEW.at,NEW.at FROM crank_completion_subscriptions
 WHERE workflow_id=NEW.workflow_id AND revoked_at IS NULL AND endpoint != '';
END;
