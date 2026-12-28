// Package vectors loads the shared conformance vectors for tests.
package vectors

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// Path is a file under spec/test-vectors. The vectors live beside this module
// in the repository and are not part of a released module, so a test run from
// the module cache skips instead of failing.
func Path(t testing.TB, elements ...string) string {
	t.Helper()
	_, here, _, _ := runtime.Caller(0)
	root := filepath.Join(filepath.Dir(here), "..", "..", "..", "..", "spec", "test-vectors")
	if _, err := os.Stat(root); err != nil {
		if os.Getenv("OPENRECEIVE_REQUIRE_VECTORS") != "" {
			t.Fatalf("the shared vectors are required and missing: %v", err)
		}
		t.Skip("the shared vectors are only in the OpenReceive repository")
	}
	return filepath.Join(append([]string{root}, elements...)...)
}

// Load decodes one vector file into target.
func Load(t testing.TB, name string, target any) {
	t.Helper()
	data, err := os.ReadFile(Path(t, name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, target); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}
