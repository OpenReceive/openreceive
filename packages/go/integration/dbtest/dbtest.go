// Package dbtest gives each test an empty database of its own, on every engine
// the module supports.
package dbtest

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	mysql "github.com/go-sql-driver/mysql"
	_ "github.com/jackc/pgx/v5/stdlib" // registers "pgx"
	_ "modernc.org/sqlite"             // registers "sqlite"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
)

// The addresses of running servers. A test for a server without one is skipped,
// unless RequireEnv is set.
const (
	PostgresEnv = "OPENRECEIVE_TEST_POSTGRES_URL" // postgres://user:pass@host:port/db
	MySQLEnv    = "OPENRECEIVE_TEST_MYSQL_DSN"    // user:pass@tcp(host:port)/
	MariaDBEnv  = "OPENRECEIVE_TEST_MARIADB_DSN"
	RequireEnv  = "OPENRECEIVE_REQUIRE_DATABASES"
)

// Database is one empty database with the OpenReceive tables in it. It can be
// opened many times, as separate processes would.
type Database struct {
	Name    string
	Dialect openreceive.Dialect
	Driver  string
	DSN     string
}

// SQLite makes a database file with the settings the documentation recommends.
func SQLite(t testing.TB) *Database {
	t.Helper()
	path := filepath.Join(t.TempDir(), "shop.db")
	return migrated(t, &Database{Name: "sqlite", Dialect: openreceive.SQLite, Driver: "sqlite", DSN: SQLiteDSN(path)})
}

// SQLiteDSN is the recommended address of a database file.
func SQLiteDSN(path string) string {
	return "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(ON)&_pragma=busy_timeout(5000)"
}

// Each runs a test on every engine.
func Each(t *testing.T, test func(t *testing.T, database *Database)) {
	t.Helper()
	t.Run("sqlite", func(t *testing.T) { t.Parallel(); test(t, SQLite(t)) })
	for _, server := range []struct{ name, env string }{{"postgres", PostgresEnv}, {"mysql", MySQLEnv}, {"mariadb", MariaDBEnv}} {
		t.Run(server.name, func(t *testing.T) {
			t.Parallel()
			address := os.Getenv(server.env)
			if address == "" {
				if os.Getenv(RequireEnv) != "" {
					t.Fatalf("%s is not set", server.env)
				}
				t.Skipf("%s is not set", server.env)
			}
			if server.name == "postgres" {
				test(t, postgres(t, address))
			} else {
				test(t, mysqlServer(t, server.name, address))
			}
		})
	}
}

func postgres(t testing.TB, address string) *Database {
	t.Helper()
	schema := name()
	admin := open(t, "pgx", address)
	exec(t, admin, "CREATE SCHEMA "+schema)
	t.Cleanup(func() { _, _ = admin.Exec("DROP SCHEMA " + schema + " CASCADE") })
	parsed, err := url.Parse(address)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	query.Set("search_path", schema)
	parsed.RawQuery = query.Encode()
	return migrated(t, &Database{Name: "postgres", Dialect: openreceive.Postgres, Driver: "pgx", DSN: parsed.String()})
}

func mysqlServer(t testing.TB, server, address string) *Database {
	t.Helper()
	config, err := mysql.ParseDSN(address)
	if err != nil {
		t.Fatal(err)
	}
	admin := open(t, "mysql", address)
	config.DBName = name()
	exec(t, admin, "CREATE DATABASE "+config.DBName)
	t.Cleanup(func() { _, _ = admin.Exec("DROP DATABASE " + config.DBName) })
	return migrated(t, &Database{Name: server, Dialect: openreceive.MySQL, Driver: "mysql", DSN: config.FormatDSN()})
}

func migrated(t testing.TB, database *Database) *Database {
	t.Helper()
	statements, err := openreceive.Migration(database.Dialect, "", "")
	if err != nil {
		t.Fatal(err)
	}
	db := open(t, database.Driver, database.DSN)
	for range 2 { // every statement can run again
		for _, statement := range statements {
			exec(t, db, statement)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	return database
}

// Open opens the database as one more process would.
func (d *Database) Open(t testing.TB) *sql.DB {
	t.Helper()
	return open(t, d.Driver, d.DSN)
}

// OpenOne is Open with a pool of one connection.
func (d *Database) OpenOne(t testing.TB) *sql.DB {
	t.Helper()
	db := d.Open(t)
	db.SetMaxOpenConns(1)
	return db
}

// Bind rewrites ? placeholders for the database's driver.
func (d *Database) Bind(query string) string {
	if d.Dialect != openreceive.Postgres {
		return query
	}
	var out strings.Builder
	number := byte('0')
	for _, char := range query {
		if char == '?' {
			number++
			out.WriteString("$" + string(number))
		} else {
			out.WriteRune(char)
		}
	}
	return out.String()
}

func open(t testing.TB, driver, dsn string) *sql.DB {
	t.Helper()
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(16)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func exec(t testing.TB, db *sql.DB, statement string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := db.ExecContext(ctx, statement); err != nil {
		t.Fatalf("%v\n%s", err, statement)
	}
}

func name() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "or_test_" + hex.EncodeToString(b[:])
}
