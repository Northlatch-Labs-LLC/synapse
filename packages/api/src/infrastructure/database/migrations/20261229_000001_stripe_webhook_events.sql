-- Durable Stripe webhook event deduplication (idempotency across restarts and
-- multi-worker deployments). Replaces the process-local LRUCache in billing/service.ts.
CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id VARCHAR(255) PRIMARY KEY,
  event_type VARCHAR(128) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
