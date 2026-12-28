-- The tables of OpenReceive, generation 1. Every statement can run again.

CREATE TABLE IF NOT EXISTS openreceive_payments (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference TEXT NOT NULL,
  payment_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  status_reason TEXT,
  paid_at BIGINT,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  inserted_at BIGINT NOT NULL,
  checkout_data TEXT NOT NULL,
  swap_data TEXT,
  client_ip TEXT,
  CHECK (status IN ('pending', 'settled', 'expired', 'failed', 'attention')),
  CHECK (payment_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS openreceive_payments_reference_created_idx ON openreceive_payments (reference, created_at);

CREATE INDEX IF NOT EXISTS openreceive_payments_status_created_idx ON openreceive_payments (status, created_at);

CREATE INDEX IF NOT EXISTS openreceive_payments_client_ip_inserted_idx ON openreceive_payments (client_ip, inserted_at);

CREATE TABLE IF NOT EXISTS openreceive_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  rev BIGINT NOT NULL DEFAULT 0
);

INSERT INTO openreceive_meta (key, value, rev) VALUES ('schema_version', '1', 0) ON CONFLICT (key) DO NOTHING;
