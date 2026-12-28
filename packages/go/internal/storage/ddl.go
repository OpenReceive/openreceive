package storage

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
)

// Dialect is the SQL a database speaks.
type Dialect string

// The dialects this package is tested against.
const (
	SQLite   Dialect = "sqlite"
	Postgres Dialect = "postgres"
	MySQL    Dialect = "mysql"
)

// SchemaVersion is the generation of the tables this package reads and writes.
const SchemaVersion = 1

// The default table names.
const (
	DefaultPayments = "openreceive_payments"
	DefaultMeta     = "openreceive_meta"
)

var identifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// Migration renders the statements that create the two tables. Every statement
// can run again without harm. The schema is the one all OpenReceive engines
// share; tests compare it with packages/js/core/src/payments-ddl.ts.
func Migration(dialect Dialect, payments, meta string) ([]string, error) {
	for _, name := range []string{payments, meta} {
		if !identifier.MatchString(name) {
			return nil, fmt.Errorf("%q cannot be a table name: use letters, digits and underscores", name)
		}
	}
	const statusCheck = "  CHECK (status IN ('pending', 'settled', 'expired', 'failed', 'attention')),"
	indexes := [][2]string{
		{"reference_created_idx", "reference, created_at"},
		{"status_created_idx", "status, created_at"},
		{"client_ip_inserted_idx", "client_ip, inserted_at"},
	}
	switch dialect {
	case MySQL:
		const options = ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
		lines := []string{
			"CREATE TABLE IF NOT EXISTS " + payments + " (",
			"  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,",
			"  reference VARCHAR(255) NOT NULL,",
			"  payment_hash VARCHAR(64) NOT NULL UNIQUE,",
			"  status VARCHAR(32) NOT NULL DEFAULT 'pending',",
			"  status_reason VARCHAR(255),",
			"  paid_at BIGINT,",
			"  expires_at BIGINT NOT NULL,",
			"  created_at BIGINT NOT NULL,",
			"  updated_at BIGINT NOT NULL,",
			"  inserted_at BIGINT NOT NULL,",
			"  checkout_data MEDIUMTEXT NOT NULL,",
			"  swap_data MEDIUMTEXT,",
			"  client_ip VARCHAR(255),",
		}
		for _, index := range indexes {
			lines = append(lines, "  INDEX "+indexName(payments, index[0])+" ("+index[1]+"),")
		}
		lines = append(lines, statusCheck, "  CHECK (payment_hash REGEXP '(?-i)^[0-9a-f]{64}$')", options)
		return []string{
			strings.Join(lines, "\n"),
			strings.Join([]string{
				"CREATE TABLE IF NOT EXISTS " + meta + " (",
				"  `key` VARCHAR(191) NOT NULL PRIMARY KEY,",
				"  value MEDIUMTEXT NOT NULL,",
				"  rev BIGINT NOT NULL DEFAULT 0",
				options,
			}, "\n"),
			fmt.Sprintf("INSERT IGNORE INTO %s (`key`, value, rev) VALUES ('schema_version', '%d', 0)", meta, SchemaVersion),
		}, nil
	case SQLite, Postgres:
		id, integer := "INTEGER PRIMARY KEY AUTOINCREMENT", "INTEGER"
		hashCheck := "length(payment_hash) = 64 AND payment_hash NOT GLOB '*[^0-9a-f]*'"
		seed := "INSERT OR IGNORE INTO %s (key, value, rev) VALUES ('schema_version', '%d', 0)"
		if dialect == Postgres {
			id, integer = "BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY", "BIGINT"
			hashCheck = "payment_hash ~ '^[0-9a-f]{64}$'"
			seed = "INSERT INTO %s (key, value, rev) VALUES ('schema_version', '%d', 0) ON CONFLICT (key) DO NOTHING"
		}
		statements := []string{strings.Join([]string{
			"CREATE TABLE IF NOT EXISTS " + payments + " (",
			"  id " + id + ",",
			"  reference TEXT NOT NULL,",
			"  payment_hash TEXT NOT NULL UNIQUE,",
			"  status TEXT NOT NULL DEFAULT 'pending',",
			"  status_reason TEXT,",
			"  paid_at " + integer + ",",
			"  expires_at " + integer + " NOT NULL,",
			"  created_at " + integer + " NOT NULL,",
			"  updated_at " + integer + " NOT NULL,",
			"  inserted_at " + integer + " NOT NULL,",
			"  checkout_data TEXT NOT NULL,",
			"  swap_data TEXT,",
			"  client_ip TEXT,",
			statusCheck,
			"  CHECK (" + hashCheck + ")",
			")",
		}, "\n")}
		for _, index := range indexes {
			statements = append(statements, "CREATE INDEX IF NOT EXISTS "+indexName(payments, index[0])+" ON "+payments+" ("+index[1]+")")
		}
		return append(statements,
			strings.Join([]string{
				"CREATE TABLE IF NOT EXISTS " + meta + " (",
				"  key TEXT PRIMARY KEY,",
				"  value TEXT NOT NULL,",
				"  rev " + integer + " NOT NULL DEFAULT 0",
				")",
			}, "\n"),
			fmt.Sprintf(seed, meta, SchemaVersion),
		), nil
	default:
		return nil, fmt.Errorf("unknown SQL dialect %q", string(dialect))
	}
}

// indexName keeps a name inside PostgreSQL's 63 bytes. A long one is cut and
// given a digest of the whole name, so two of them cannot become one.
func indexName(table, suffix string) string {
	full := table + "_" + suffix
	if len(full) <= 63 {
		return full
	}
	sum := sha256.Sum256([]byte(full))
	digest := hex.EncodeToString(sum[:4])
	return table[:63-len(suffix)-len(digest)-2] + "_" + digest + "_" + suffix
}
