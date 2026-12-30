BEGIN;
ALTER TABLE users
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  ADD COLUMN plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'monthly', 'yearly')),
  ADD COLUMN subscription_status text NOT NULL DEFAULT 'none'
    CHECK (subscription_status IN ('none', 'active', 'past_due', 'canceled')),
  ADD COLUMN subscription_renews_at timestamptz,
  ADD COLUMN external_customer_id text UNIQUE;

ALTER TABLE credit_logs
  DROP CONSTRAINT valid_type,
  ADD CONSTRAINT valid_type CHECK (type IN (
    'grant', 'purchase', 'subscription', 'charge', 'refund', 'admin_adjust', 'clawback'
  )),
  ADD COLUMN note text CHECK (note IS NULL OR char_length(note) <= 200),
  ADD COLUMN clawback_request_hash text;
COMMIT;
