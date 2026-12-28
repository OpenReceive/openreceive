package redact

import (
	"reflect"
	"strings"
	"testing"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func TestSecretVectors(t *testing.T) {
	var file struct {
		Vectors []struct {
			Name     string `json:"name"`
			Input    any    `json:"input"`
			Expected any    `json:"expected"`
		} `json:"vectors"`
	}
	vectors.Load(t, "secret-redaction.json", &file)
	if len(file.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	for _, v := range file.Vectors {
		if got := Value(v.Input); !reflect.DeepEqual(got, v.Expected) {
			t.Errorf("%s: %v, want %v", v.Name, got, v.Expected)
		}
	}
}

func TestLine(t *testing.T) {
	if got := Line("a\n  b\tc"); got != "a b c" {
		t.Errorf("got %q", got)
	}
	if got := Line(strings.Repeat("é", 1000)); len(got) > 510 {
		t.Errorf("a long line stayed %d bytes long", len(got))
	}
}

func FuzzText(f *testing.F) {
	f.Add("nostr+walletconnect://", "?secret=")
	f.Add("lightning+swapconnect:", "&key=")
	f.Add("", "token=")
	f.Fuzz(func(t *testing.T, before, after string) {
		const marker = "0123456789abcdefMARKER"
		for _, text := range []string{
			before + "nostr+walletconnect://" + marker + after,
			before + "?secret=" + marker + after,
			before + "&api_key=" + marker,
		} {
			if strings.Contains(Text(text), marker) {
				t.Errorf("%q kept its secret: %q", text, Text(text))
			}
		}
	})
}
