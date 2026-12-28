package integration

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/mod/module"
	"golang.org/x/mod/zip"
)

const (
	library = "github.com/OpenReceive/openreceive/packages/go"
	version = "v0.0.0-consumer.1"
)

// consumer is somebody else's application. It imports no database driver, so any
// driver in its binary came with the library.
const consumer = `package main

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"os"

	openreceive "` + library + `"
	"` + library + `/openreceivehttp"
)

func main() {
	engine, err := openreceive.New(context.Background(), new(sql.DB), openreceive.Options{})
	fmt.Println(engine == nil, err)
	_, err = openreceivehttp.New(engine, openreceivehttp.Options{
		Authorize: func(*http.Request, openreceivehttp.Call) (bool, error) { return false, nil },
	})
	fmt.Println(err)
	sql, _ := openreceive.Migrations.ReadFile("migrations/postgres.sql")
	fmt.Println(len(sql) > 500)
	serve()
}
` + server

// server is what such an application has anyway: HTTP in both directions. The
// baseline is an application with nothing else.
const (
	server = `
func serve() {
	if len(os.Args) > 1 {
		_, _ = http.Get(os.Args[1])
		_ = http.ListenAndServe(os.Args[1], nil)
	}
}
`
	baseline = `package main

import (
	"database/sql"
	"net/http"
	"os"
)

func main() {
	_ = new(sql.DB).Close
	serve()
}
` + server
)

// TestAnApplicationOutsideTheRepository packs the library the way a module proxy
// does, serves it from a folder and builds an application on it. The workspace,
// the other two modules and everything else in the repository are out of reach.
func TestAnApplicationOutsideTheRepository(t *testing.T) {
	t.Parallel()
	_, here, _, _ := runtime.Caller(0)
	source := filepath.Join(filepath.Dir(here), "..")
	work := t.TempDir()

	escaped, err := module.EscapePath(library)
	if err != nil {
		t.Fatal(err)
	}
	served := filepath.Join(work, "proxy", escaped, "@v")
	write := func(path string, data []byte) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var packed bytes.Buffer
	if err := zip.CreateFromDir(&packed, module.Version{Path: library, Version: version}, source); err != nil {
		t.Fatal(err)
	}
	requirements, err := os.ReadFile(filepath.Join(source, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(served, version+".zip"), packed.Bytes())
	write(filepath.Join(served, version+".mod"), requirements)
	write(filepath.Join(served, version+".info"), []byte(`{"Version":"`+version+`"}`))
	write(filepath.Join(served, "list"), []byte(version+"\n"))

	app := filepath.Join(work, "app")
	write(filepath.Join(app, "main.go"), []byte(consumer))
	write(filepath.Join(app, "go.mod"), []byte("module example.com/shop\n\ngo 1.26.0\n"))
	cache := strings.TrimSpace(run(t, source, nil, "go", "env", "GOMODCACHE"))
	environment := []string{
		"GOWORK=off", "GOFLAGS=-modcacherw", "GONOSUMDB=" + library, "GOMODCACHE=" + filepath.Join(work, "mod"),
		// The downloads this test run already has come first, then the network.
		"GOPROXY=file://" + filepath.Join(work, "proxy") + ",file://" + filepath.Join(cache, "cache", "download") + ",https://proxy.golang.org",
	}
	run(t, app, environment, "go", "get", library+"@"+version)
	run(t, app, environment, "go", "mod", "tidy")
	build := func(folder string) float64 {
		t.Helper()
		run(t, folder, environment, "go", "build", "-trimpath", "-ldflags=-s -w", "-o", "shop", ".")
		info, err := os.Stat(filepath.Join(folder, "shop"))
		if err != nil {
			t.Fatal(err)
		}
		return float64(info.Size()) / (1 << 20)
	}
	size := build(app)
	plain := filepath.Join(work, "plain")
	write(filepath.Join(plain, "main.go"), []byte(baseline))
	write(filepath.Join(plain, "go.mod"), []byte("module example.com/plain\n\ngo 1.26.0\n"))
	without := build(plain)
	if out := run(t, app, environment, filepath.Join(app, "shop")); !regexp.MustCompile(`(?s)^true openreceive: .*\nopenreceive.*\ntrue\n$`).MatchString(out) {
		t.Errorf("the application says %q", out)
	}

	// What an application takes on with the library.
	var modules []string
	for decoder := json.NewDecoder(strings.NewReader(run(t, app, environment, "go", "list", "-deps", "-json=Module", "."))); decoder.More(); {
		var found struct{ Module *struct{ Path string } }
		if err := decoder.Decode(&found); err != nil {
			t.Fatal(err)
		}
		if found.Module != nil && !strings.Contains(strings.Join(modules, " ")+" ", found.Module.Path+" ") {
			modules = append(modules, found.Module.Path)
		}
	}
	list := strings.Join(modules, " ")
	if regexp.MustCompile(`sqlite|pgx|mysql|/pq|gorm`).MatchString(list) || len(modules) > 9 {
		t.Errorf("the library brings %s", list)
	}
	t.Logf("module %d KB packed, stripped binary %.1f MB, %.1f MB without the library, modules: %s", packed.Len()/1024, size, without, list)
}

func run(t *testing.T, folder string, environment []string, name string, arguments ...string) string {
	t.Helper()
	command := exec.CommandContext(t.Context(), name, arguments...)
	command.Dir, command.Env = folder, append(os.Environ(), environment...)
	var failure bytes.Buffer
	command.Stderr = &failure
	out, err := command.Output()
	if err != nil {
		t.Fatal(fmt.Sprintf("%s %s: %v\n%s%s", name, strings.Join(arguments, " "), err, out, failure.String()))
	}
	return string(out)
}
