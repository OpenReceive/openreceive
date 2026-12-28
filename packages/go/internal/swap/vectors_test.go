package swap

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func TestURIVectors(t *testing.T) {
	var file struct {
		Valid []struct {
			Name, URI string
			Expected  struct {
				Protocol string `json:"uri_protocol"`
				BaseURL  string `json:"base_url"`
				Provider string `json:"provider_id"`
				Key      string
				Secret   string
			}
		}
		Invalid []struct{ Name, URI string }
	}
	vectors.Load(t, "lsc-uri.json", &file)
	if len(file.Valid) == 0 || len(file.Invalid) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Valid {
		got, err := ParseURI(c.URI)
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		want := Connection{ProviderID: c.Expected.Provider, BaseURL: c.Expected.BaseURL, key: c.Expected.Key, secret: c.Expected.Secret}
		if got != want || uriScheme+":" != c.Expected.Protocol {
			t.Errorf("%s: got %+v", c.Name, got.ProviderID+" "+got.BaseURL)
		}
	}
	for _, c := range file.Invalid {
		if _, err := ParseURI(c.URI); err == nil {
			t.Errorf("%s: accepted", c.Name)
		}
	}
}

func TestAddressVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name, Network, Address string
			Expected               struct{ Valid bool }
		}
	}
	vectors.Load(t, "swap-address.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		if got := ValidAddress(c.Network, c.Address); got != c.Expected.Valid {
			t.Errorf("%s: valid = %t", c.Name, got)
		}
	}
}

func TestStateVectors(t *testing.T) {
	type words []string
	var file struct {
		Cases []struct {
			Name      string
			Status    string
			Refunded  bool `json:"refund_tx_present"`
			Emergency *struct {
				Choice string
				Status json.RawMessage
			}
			Expected struct {
				State           string
				Attention       bool
				AttentionReason string `json:"attention_reason"`
				RefundReason    string `json:"refund_reason"`
			}
		}
	}
	vectors.Load(t, "swap-state.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		var emergency Emergency
		if c.Emergency != nil {
			emergency.Choice = c.Emergency.Choice
			var many words
			var one string
			if json.Unmarshal(c.Emergency.Status, &many) == nil {
				emergency.Statuses = many
			} else if json.Unmarshal(c.Emergency.Status, &one) == nil {
				emergency.Statuses = words{one}
			}
		}
		want := Status{State: c.Expected.State, Attention: c.Expected.Attention, AttentionReason: c.Expected.AttentionReason, RefundReason: c.Expected.RefundReason}
		if got := NormalizeStatus(c.Status, emergency, c.Refunded); got != want {
			t.Errorf("%s:\n got %+v\nwant %+v", c.Name, got, want)
		}
	}
}

func TestLimitVectors(t *testing.T) {
	type profile struct {
		Budget *struct {
			SoftCap       int `json:"soft_cap"`
			NonCreateCap  int `json:"non_create_cap"`
			CreateWeight  int `json:"create_weight"`
			DefaultWeight int `json:"default_weight"`
		} `json:"local_budget"`
		Backoff    int64 `json:"backoff_seconds"`
		Min        int64 `json:"min_backoff_seconds"`
		Max        int64 `json:"max_backoff_seconds"`
		CreateOnly bool  `json:"create_backoff_only"`
	}
	var file struct {
		Window   int64 `json:"window_seconds"`
		Profiles map[string]profile
		Hosts    []struct {
			BaseURL string `json:"base_url"`
			Profile string
		}
		Scenarios []struct {
			Name, Profile string
			Steps         []struct {
				At           int64
				Op, Path     string
				Repeat       int
				RetryAfter   json.Number `json:"retry_after"`
				Expect       string
				BackoffUntil int64 `json:"backoff_until"`
			}
		}
	}
	vectors.Load(t, "swap-provider-limits.json", &file)
	limits := map[string]Limits{fixedFloatLimits.Profile: fixedFloatLimits, providerOnlyLimits.Profile: providerOnlyLimits}
	if len(file.Profiles) != len(limits) || len(file.Hosts) == 0 || len(file.Scenarios) == 0 || file.Window != windowSeconds {
		t.Fatal("the file has other profiles than this package")
	}
	for name, want := range file.Profiles {
		got := limits[name]
		same := (got.Budget == nil) == (want.Budget == nil) && got.BackoffSeconds == want.Backoff && got.MinBackoffSeconds == want.Min &&
			got.MaxBackoffSeconds == want.Max && got.CreateBackoffOnly == want.CreateOnly
		if same && got.Budget != nil {
			same = *got.Budget == LocalBudget(*want.Budget)
		}
		if !same {
			t.Errorf("%s: limits differ", name)
		}
	}
	for _, host := range file.Hosts {
		if got := LimitsFor(host.BaseURL).Profile; got != host.Profile {
			t.Errorf("%q: profile %s, want %s", host.BaseURL, got, host.Profile)
		}
	}
	for _, scenario := range file.Scenarios {
		t.Run(scenario.Name, func(t *testing.T) {
			now := scenario.Steps[0].At
			budget := NewBudget(limits[scenario.Profile], func() int64 { return now })
			for i, step := range scenario.Steps {
				now = step.At
				for range max(step.Repeat, 1) {
					var err error
					switch step.Op {
					case "reserve":
						err = budget.Reserve(step.Path)
					case "check":
						err = budget.Available(step.Path)
					case "rate_limited":
						wait := positive(step.RetryAfter.String())
						var seconds int64
						if wait != nil {
							seconds = roundUp(wait).Int64()
						}
						budget.RateLimited(step.Path, seconds)
						continue
					default:
						t.Fatalf("step %d: unknown op %q", i, step.Op)
					}
					var denied *Error
					switch step.Expect {
					case "ok":
						if err != nil {
							t.Fatalf("step %d: refused: %v", i, err)
						}
					case "exhausted":
						if !errors.As(err, &denied) || !strings.Contains(denied.Reason, "allows itself") {
							t.Fatalf("step %d: %v, want the local limit", i, err)
						}
					case "backoff":
						if !errors.As(err, &denied) || !strings.Contains(denied.Reason, "429") || now+denied.RetryAfter != step.BackoffUntil {
							t.Fatalf("step %d: %v, want a rest until %d", i, err, step.BackoffUntil)
						}
					default:
						t.Fatalf("step %d: unknown expectation %q", i, step.Expect)
					}
				}
			}
		})
	}
}
