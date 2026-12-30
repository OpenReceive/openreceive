package payments

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func TestAttemptReconciliationVectors(t *testing.T) {
	var file struct {
		Grace   int64 `json:"expiry_grace_seconds"`
		Vectors []struct {
			Name    string `json:"name"`
			Attempt struct {
				ExpiresAt int64 `json:"expires_at"`
			} `json:"attempt"`
			Status           string `json:"status"`
			TransactionState string `json:"transaction_state"`
			ObservedAt       int64  `json:"observed_at"`
			Expected         *struct {
				Status string `json:"status"`
				Reason string `json:"reason"`
			} `json:"expected"`
		} `json:"vectors"`
	}
	vectors.Load(t, "attempt-reconciliation.json", &file)
	if file.Grace != GraceSeconds || len(file.Vectors) == 0 {
		t.Fatalf("the vectors use a grace of %d seconds and have %d cases", file.Grace, len(file.Vectors))
	}
	for _, v := range file.Vectors {
		status, reason := Transition(v.Attempt.ExpiresAt, v.Status, v.TransactionState, v.ObservedAt)
		wantStatus, wantReason := "", ""
		if v.Expected != nil {
			wantStatus, wantReason = v.Expected.Status, v.Expected.Reason
		}
		if status != wantStatus || reason != wantReason {
			t.Errorf("%s: got %q %q, want %q %q", v.Name, status, reason, wantStatus, wantReason)
		}
	}
}

func TestSettlementDetectionVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name        string          `json:"name"`
			Transaction json.RawMessage `json:"transaction"`
			Expected    struct {
				Settled bool   `json:"settled"`
				Status  string `json:"status"`
			} `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "settlement-detection.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		transaction, err := nwc.ParseTransaction(c.Transaction)
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if settled, status := IsSettled(transaction), StatusOf(transaction); settled != c.Expected.Settled || status != c.Expected.Status {
			t.Errorf("%s: got %t %s", c.Name, settled, status)
		}
	}
	// A wallet that counts in fractions of a second has still said when it was paid.
	paid, err := nwc.ParseTransaction(json.RawMessage(`{"type":"incoming","amount":150000,"settled_at":1717171717.5}`))
	if err != nil || !IsSettled(paid) || StatusOf(paid) != Settled || paid.SettledAt != 1717171717 {
		t.Errorf("a settlement time with a fraction: %+v, %v", paid, err)
	}
	// The first half second of 1970 is no time at all.
	if unpaid, err := nwc.ParseTransaction(json.RawMessage(`{"type":"incoming","amount":150000,"settled_at":0.5}`)); err != nil || IsSettled(unpaid) {
		t.Errorf("a settlement time of half a second: %+v, %v", unpaid, err)
	}
}

type pageSpec struct {
	Rows     []map[string]any `json:"rows"`
	Filler   int              `json:"filler_rows"`
	Unusable int              `json:"unusable_rows"`
	Skipped  []map[string]any `json:"skipped_rows"`
}

type walletSpec struct {
	Pages         []pageSpec  `json:"pages"`
	UnpaidPages   *[]pageSpec `json:"unpaid_pages"`
	IgnoresOffset bool        `json:"ignores_offset"`
}

// lister answers with the raw rows a wallet would send, as the vector's
// description says to build them.
func (w walletSpec) lister() Lister {
	return func(_ context.Context, request nwc.HistoryRequest) (nwc.Page, error) {
		source := w.Pages
		if request.Unpaid && w.UnpaidPages != nil {
			source = *w.UnpaidPages
		}
		offset := request.Offset
		if w.IgnoresOffset {
			offset = 0
		}
		rows := []map[string]any{}
		for number, spec := range source {
			page := append([]map[string]any(nil), spec.Rows...)
			for i := range spec.Filler {
				page = append(page, map[string]any{
					"type": "incoming", "payment_hash": fmt.Sprintf("ffffffffffffffffffffffffffffffffffffffffffffffffffffffff%08d", number*10_000+i),
					"amount_msats": 1000, "transaction_state": "settled", "created_at": 1000, "settled_at": 1100,
				})
			}
			for range spec.Unusable {
				page = append(page, map[string]any{"type": "incoming", "payment_hash": "unusable"})
			}
			page = append(page, spec.Skipped...)
			if offset < len(page) {
				rows = page[offset:]
				break
			}
			offset -= len(page)
		}
		raw, err := json.Marshal(map[string]any{"transactions": rows})
		if err != nil {
			return nwc.Page{}, err
		}
		return nwc.ParsePage(raw)
	}
}

func TestWalletScanTruncationVectors(t *testing.T) {
	var file struct {
		PageLimit int `json:"page_limit"`
		Cases     []struct {
			Name     string     `json:"name"`
			Attempts []Target   `json:"attempts"`
			Clock    int64      `json:"clock"`
			MaxPages int        `json:"max_pages"`
			Wallet   walletSpec `json:"wallet"`
			Expected struct {
				Results []struct {
					PaymentHash string `json:"payment_hash"`
					Status      string `json:"status"`
				} `json:"results"`
				Omitted []string `json:"omitted"`
			} `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "wallet-scan-truncation.json", &file)
	if file.PageLimit != pageRows || len(file.Cases) == 0 {
		t.Fatalf("the vectors use pages of %d and have %d cases", file.PageLimit, len(file.Cases))
	}
	for _, c := range file.Cases {
		t.Run(c.Name, func(t *testing.T) {
			compare := func(checks []Check, omit bool) {
				t.Helper()
				got := map[string]string{}
				for _, check := range checks {
					got[check.PaymentHash] = check.Status
				}
				for _, want := range c.Expected.Results {
					if got[want.PaymentHash] != want.Status {
						t.Errorf("%s: got %q, want %q", want.PaymentHash, got[want.PaymentHash], want.Status)
					}
				}
				for _, hash := range c.Expected.Omitted {
					if status, reported := got[hash]; reported {
						t.Errorf("%s was reported as %s and must be left out", hash, status)
					}
				}
				if omit && len(got) != len(c.Expected.Results) {
					t.Errorf("got %d results, want %d", len(got), len(c.Expected.Results))
				}
			}
			pages := MaxPages
			if c.MaxPages > 0 {
				pages = c.MaxPages
			}
			checks, err := Walk(context.Background(), c.Wallet.lister(), c.Attempts, c.Clock, pages)
			if err != nil {
				t.Fatal(err)
			}
			compare(checks, true)

			if c.MaxPages > 0 {
				return // a slice has a page limit of its own
			}
			window := NewWindow(c.Attempts, c.Clock)
			slice, err := ScanSlice(context.Background(), c.Wallet.lister(), &window, func() int64 { return c.Clock }, func(Check) bool { return true })
			if err != nil {
				t.Fatal(err)
			}
			compare(slice.Checks, true)
		})
	}
}

// The walk before a new invoice ends where a scheduled window does: at the time
// the wallet gave the invoice, and never at this host's own time. A wallet whose
// clock runs ahead lists a payment after the host's "now".
func TestWalkEndsByTheWalletsClock(t *testing.T) {
	const (
		hash      = "00000000000000000000000000000000000000000000000000000000000000aa"
		createdAt = 10_000 // by the wallet's clock, three minutes ahead of the host's
		paidAt    = createdAt + 20
		hostNow   = createdAt - 180 + 30
	)
	var asked []nwc.HistoryRequest
	// The wallet lists a payment at the time it was paid, as Alby Hub does.
	wallet := func(_ context.Context, request nwc.HistoryRequest) (nwc.Page, error) {
		asked = append(asked, request)
		rows := []map[string]any{}
		if request.Offset == 0 && request.From <= paidAt && (request.Until == 0 || paidAt <= request.Until) {
			rows = append(rows, map[string]any{
				"type": "incoming", "payment_hash": hash, "amount_msats": 1000, "created_at": createdAt, "settled_at": paidAt,
			})
		}
		raw, err := json.Marshal(map[string]any{"transactions": rows})
		if err != nil {
			return nwc.Page{}, err
		}
		return nwc.ParsePage(raw)
	}
	timed := Target{PaymentHash: hash, CreatedAt: createdAt, ExpiresAt: createdAt + 600, CreatedAtSource: FromWallet}
	checks, err := Walk(context.Background(), wallet, []Target{timed}, hostNow, MaxPages)
	if err != nil || len(checks) != 1 || checks[0].Status != Settled {
		t.Fatalf("a payment the wallet lists after the host's time: %+v, %v", checks, err)
	}
	if first := asked[0]; first.From != createdAt-OverlapSeconds || first.Until != createdAt+600+GraceSeconds {
		t.Errorf("the walk asked for %d to %d", first.From, first.Until)
	}

	// An invoice the host timed has no end the wallet gave: the walk has none.
	asked = nil
	hosted := Target{PaymentHash: hash, CreatedAt: hostNow - 30, ExpiresAt: hostNow + 570, CreatedAtSource: FromHost}
	checks, err = Walk(context.Background(), wallet, []Target{hosted}, hostNow, MaxPages)
	if err != nil || len(checks) != 1 || checks[0].Status != Settled || asked[0].Until != 0 {
		t.Errorf("a host-timed invoice: %+v, %v, asked %+v", checks, err, asked)
	}
}

func TestTheGateStopsAWorkerThatLostItsLease(t *testing.T) {
	first, ok := Gate{}.Claim(1000, 3, 10, "one")
	if !ok {
		t.Fatal("an empty gate was not free")
	}
	if _, ok := first.Claim(1005, 3, 10, "two"); ok {
		t.Error("a held gate was taken")
	}
	second, ok := first.Claim(1011, 3, 10, "two")
	if !ok {
		t.Fatal("a gate whose lease is over was not free")
	}
	if _, ok := second.Checkpoint("one", Scheduler{}, 1011, false); ok {
		t.Error("the first worker overwrote the second one's progress")
	}
	released, ok := second.Checkpoint("two", Scheduler{}, 1012, true)
	if !ok {
		t.Fatal("the holder could not save")
	}
	if _, ok := released.Claim(1014, 3, 10, "three"); ok {
		t.Error("the gate opened before its interval was over")
	}
	if _, ok := released.Claim(1015, 3, 10, "three"); !ok {
		t.Error("the gate stayed closed after its interval")
	}
	// A clock that stepped back a long way must not keep it closed for ever.
	if _, ok := first.Claim(100, 3, 10, "four"); !ok {
		t.Error("a claim far in the future kept the gate closed")
	}
}

func TestAGateThisReleaseCannotRead(t *testing.T) {
	if _, err := ParseGate(`{"version":2,"claimed_at":1}`); err != ErrGateVersion {
		t.Errorf("a newer gate gave %v", err)
	}
	for _, value := range []string{"", "null", "[]", `{"version":"x"}`, `{"version":1,"scheduler":7}`, "\x00"} {
		if gate, err := ParseGate(value); err != nil || gate.Version != 0 {
			t.Errorf("%q gave %+v %v", value, gate, err)
		}
	}
}

func TestInterval(t *testing.T) {
	for _, c := range []struct{ age, floor, want int64 }{{0, 0, 3}, {119, 0, 3}, {120, 0, 6}, {299, 0, 6}, {300, 0, 12}, {0, 20, 20}, {900, 20, 20}} {
		if got := Interval([]Target{{CreatedAt: 1}, {CreatedAt: 10_000 - c.age}}, 10_000, c.floor); got != c.want {
			t.Errorf("age %d, floor %d: got %d, want %d", c.age, c.floor, got, c.want)
		}
	}
}

func TestOverSeesADeadlineBeforeItsTimer(t *testing.T) {
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Nanosecond))
	defer cancel()
	if !Over(ctx) || Over(context.Background()) {
		t.Error("the deadline was not seen")
	}
}

func FuzzParseGate(f *testing.F) {
	gate, _ := Gate{}.Claim(1000, 3, LeaseSeconds, "token")
	gate.Scheduler.Admit([]Target{{PaymentHash: "a", CreatedAt: 5, ExpiresAt: 9, CreatedAtSource: FromWallet}}, true, 1000)
	encoded, err := gate.Encode()
	if err != nil {
		f.Fatal(err)
	}
	f.Add(encoded)
	f.Add(`{"version":1,"scheduler":{"windows":[{}]}}`)
	f.Fuzz(func(t *testing.T, value string) {
		gate, err := ParseGate(value)
		if err != nil {
			return
		}
		if next, ok := gate.Claim(2_000_000_000, 3, LeaseSeconds, "t"); ok {
			scheduler := next.Scheduler.Copy()
			if window := scheduler.Next(); window != nil && len(window.Attempts) > 0 {
				scheduler.Return(*window, 1)
			}
		}
	})
}
