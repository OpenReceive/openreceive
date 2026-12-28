package openreceive

import (
	"embed"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
)

// Migrations holds the SQL that creates the two tables, one file for each
// dialect: migrations/sqlite.sql, migrations/postgres.sql, migrations/mysql.sql.
// Copy the one for your database into your own migration tool. Statements end
// with ";" at the end of a line and can run again without harm.
//
//go:embed migrations/*.sql
var Migrations embed.FS

// Migration returns the same SQL as a list of statements, with other table names
// if they are given. An empty name is the default one. The application runs them;
// no Engine changes a database's schema.
func Migration(dialect Dialect, paymentsTable, metaTable string) ([]string, error) {
	if paymentsTable == "" {
		paymentsTable = storage.DefaultPayments
	}
	if metaTable == "" {
		metaTable = storage.DefaultMeta
	}
	statements, err := storage.Migration(storage.Dialect(dialect), paymentsTable, metaTable)
	if err != nil {
		return nil, newError(CodeInvalidRequest, strings.ToUpper(err.Error()[:1])+err.Error()[1:]+".", ErrConfig)
	}
	return statements, nil
}
