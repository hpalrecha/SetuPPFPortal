-- Notification engine (server/services/notify): engine-owned tables only. Additive; safe to re-run.

CREATE TABLE IF NOT EXISTS notify_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key text NOT NULL UNIQUE,
  rule_id text NOT NULL,
  event_type text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  channel text NOT NULL,
  recipient_user_id uuid,
  recipient_name text,
  recipient_address text,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  next_attempt_at timestamp NOT NULL DEFAULT now(),
  locked_until timestamp,
  last_error text,
  sent_at timestamp,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notify_outbox_due_idx ON notify_outbox (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS notify_outbox_entity_idx ON notify_outbox (entity_type, entity_id);

CREATE TABLE IF NOT EXISTS notify_entity_state (
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  status text NOT NULL,
  since timestamp NOT NULL,
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT notify_entity_state_pk UNIQUE (entity_type, entity_id)
);

CREATE TABLE IF NOT EXISTS notify_rules (
  id text PRIMARY KEY,
  rule jsonb,
  enabled boolean NOT NULL DEFAULT true,
  updated_by uuid,
  updated_at timestamp NOT NULL DEFAULT now()
);
