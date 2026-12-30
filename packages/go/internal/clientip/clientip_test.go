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
		// An IPv4 address inside IPv6, with its last two groups in hex.
		"::ffff:cb00:7109":         "203.0.113.9",
		"0:0:0:0:0:FFFF:cb00:7109": "203.0.113.9",
		"::ffff:7f00:1":            "127.0.0.1",
	} {
		if got := Bucket(address); got != want {
			t.Errorf("Bucket(%q) = %q, want %q", address, got, want)
		}
	}
}

// An IPv4 address written inside IPv6 is that IPv4 address, however its last
// 32 bits are spelled: counted when it is a payer's, and never when it is the
// host's own network.
func TestAnIPv4AddressInsideIPv6InHex(t *testing.T) {
	for address, payer := range map[string]bool{
		"::ffff:cb00:7109":         true,  // 203.0.113.9
		"0:0:0:0:0:ffff:cb00:7109": true,  // the same, written out
		"::ffff:7f00:1":            false, // 127.0.0.1
		"::ffff:a00:1":             false, // 10.0.0.1
		"0:0:0:0:0:ffff:c0a8:101":  false, // 192.168.1.1
		"::ffff:6440:1":            false, // 100.64.0.1
	} {
		if got := IsPayer(address); got != payer {
			t.Errorf("IsPayer(%q) = %t", address, got)
		}
		if got := IsPayer(Bucket(address)); got != payer {
			t.Errorf("IsPayer(Bucket(%q)) = %t, bucket %q", address, got, Bucket(address))
		}
	}
}
