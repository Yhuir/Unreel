BEGIN;
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CONSTRAINT normalized_email CHECK (email = lower(btrim(email))),
  password_hash text NOT NULL,
  credits integer NOT NULL DEFAULT 10 CONSTRAINT nonnegative_credits CHECK (credits >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE credit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  idempotency_key text NOT NULL UNIQUE,
  type text NOT NULL CONSTRAINT valid_type CHECK (type IN ('grant', 'purchase', 'charge', 'refund')),
  delta integer NOT NULL,
  balance_after integer NOT NULL CONSTRAINT nonnegative_balance CHECK (balance_after >= 0),
  tier text CONSTRAINT valid_tier CHECK (tier IN ('short', 'standard', 'long')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recent_credits ON credit_logs (user_id, created_at DESC);
COMMIT;
