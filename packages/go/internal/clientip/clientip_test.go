package clientip

import (
	"testing"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func TestRateLimitAddressVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name     string `json:"name"`
			Address  string `json:"address"`
			Expected struct {
				Payer bool `json:"payer"`
			} `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "rate-limit-address.json", &file)
	if len(file.Cases) <= 30 {
		t.Fatalf("only %d cases", len(file.Cases))
	}
	for _, c := range file.Cases {
		if got := IsPayer(c.Address); got != c.Expected.Payer {
			t.Errorf("%s: got %t", c.Name, got)
		}
		if got := IsPayer(Bucket(c.Address)); got != c.Expected.Payer {
			t.Errorf("%s, bucketed: got %t", c.Name, got)
		}
	}
}

func TestBucket(t *testing.T) {
	for address, want := range map[string]string{
		"203.0.113.9":          "203.0.113.9",
		" 203.0.113.9 ":        "203.0.113.9",
		"::ffff:203.0.113.9":   "203.0.113.9",
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
		"2001:DB8:1:2::9":      "2001:db8:1:2::/64",
		"2001:db8:1:2::/64":    "2001:db8:1:2::/64",
		"::1":                  "0:0:0:0::/64",
		"fe80::1%eth0":         "fe80:0:0:0::/64",
		"account-42":           "account-42",
		"":                     "",
		"not:an:address":       "not:an:address",
	} {
		if got := Bucket(address); got != want {
			t.Errorf("Bucket(%q) = %q, want %q", address, got, want)
		}
	}
}
