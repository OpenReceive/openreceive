package openreceive

import (
	"flag"
	"os"
	"strings"
	"testing"
)

var update = flag.Bool("update", false, "rewrite migrations/*.sql")

// The files are for people and their migration tools. The code is what the tests
// run. They have to say the same.
func TestTheMigrationFilesAreWhatMigrationReturns(t *testing.T) {
	for _, dialect := range []Dialect{SQLite, Postgres, MySQL} {
		statements, err := Migration(dialect, "", "")
		if err != nil {
			t.Fatal(err)
		}
		want := "-- The tables of OpenReceive, generation 1. Every statement can run again.\n\n" + strings.Join(statements, ";\n\n") + ";\n"
		path := "migrations/" + string(dialect) + ".sql"
		if *update {
			if err := os.WriteFile(path, []byte(want), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		for _, read := range []func(string) ([]byte, error){os.ReadFile, Migrations.ReadFile} {
			if got, err := read(path); !*update && (err != nil || string(got) != want) {
				t.Errorf("%s is out of date (%v): run go test . -run Migration -update", path, err)
			}
		}
	}
}

func TestMigrationRefusesUnsafeNames(t *testing.T) {
	for _, name := range []string{"a b", "a;b", `a"b`, "1a", "a-b", "é"} {
		if _, err := Migration(SQLite, name, ""); err == nil {
			t.Errorf("%q was accepted as a table name", name)
		}
	}
	if _, err := Migration("oracle", "", ""); err == nil {
		t.Error("an unknown dialect was accepted")
	}
}
