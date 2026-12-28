-- The tables of OpenReceive, generation 1. Every statement can run again.

CREATE TABLE IF NOT EXISTS openreceive_payments (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  reference VARCHAR(255) NOT NULL,
  payment_hash VARCHAR(64) NOT NULL UNIQUE,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  status_reason VARCHAR(255),
  paid_at BIGINT,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  inserted_at BIGINT NOT NULL,
  checkout_data MEDIUMTEXT NOT NULL,
  swap_data MEDIUMTEXT,
  client_ip VARCHAR(255),
  INDEX openreceive_payments_reference_created_idx (reference, created_at),
  INDEX openreceive_payments_status_created_idx (status, created_at),
  INDEX openreceive_payments_client_ip_inserted_idx (client_ip, inserted_at),
  CHECK (status IN ('pending', 'settled', 'expired', 'failed', 'attention')),
  CHECK (payment_hash REGEXP '(?-i)^[0-9a-f]{64}$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS openreceive_meta (
  `key` VARCHAR(191) NOT NULL PRIMARY KEY,
  value MEDIUMTEXT NOT NULL,
  rev BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

INSERT IGNORE INTO openreceive_meta (`key`, value, rev) VALUES ('schema_version', '1', 0);
