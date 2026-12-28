-- The tables of OpenReceive, generation 1. Every statement can run again.

CREATE TABLE IF NOT EXISTS openreceive_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference TEXT NOT NULL,
  payment_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  status_reason TEXT,
  paid_at INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  inserted_at INTEGER NOT NULL,
  checkout_data TEXT NOT NULL,
  swap_data TEXT,
  client_ip TEXT,
  CHECK (status IN ('pending', 'settled', 'expired', 'failed', 'attention')),
  CHECK (length(payment_hash) = 64 AND payment_hash NOT GLOB '*[^0-9a-f]*')
);

CREATE INDEX IF NOT EXISTS openreceive_payments_reference_created_idx ON openreceive_payments (reference, created_at);

CREATE INDEX IF NOT EXISTS openreceive_payments_status_created_idx ON openreceive_payments (status, created_at);

CREATE INDEX IF NOT EXISTS openreceive_payments_client_ip_inserted_idx ON openreceive_payments (client_ip, inserted_at);

CREATE TABLE IF NOT EXISTS openreceive_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO openreceive_meta (key, value, rev) VALUES ('schema_version', '1', 0);
