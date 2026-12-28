package main

import (
	"testing"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func TestAttemptStateMachineVectors(t *testing.T) {
	var file family
	vectors.Load(t, "attempt-state-machine.json", &file)
	if len(file.Sequences) < 200 {
		t.Fatalf("only %d sequences", len(file.Sequences))
	}
	for _, result := range replay(file.Sequences, t.TempDir()) {
		if !result.OK {
			t.Errorf("%s step %d (%s): %s", result.Name, result.Step, result.Kind, result.Message)
		}
	}
}
