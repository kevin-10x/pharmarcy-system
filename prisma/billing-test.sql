-- Run against a newly created, separate PostgreSQL database ending in _billing_test ONLY.
-- Never run against the pharmacy inventory/sales database.
DO $$ BEGIN
  IF current_database() !~ '_billing_test$' THEN
    RAISE EXCEPTION 'Not a dedicated billing test database';
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS pharmacy_license_checkout (
  reference text PRIMARY KEY,
  tenant text NOT NULL,
  period text NOT NULL CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  amount integer NOT NULL CHECK (amount >= 100),
  email text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid')),
  authorization_url text,
  provider_transaction_id text UNIQUE,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant,period),
  CHECK ((status='paid') = (verified_at IS NOT NULL AND provider_transaction_id IS NOT NULL))
);
