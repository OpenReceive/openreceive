// Command attemptmodel replays the shared state-machine sequences through the
// Go engine over SQLite. After every step it compares the engine's rows with the
// model's, and checks the safety rules against the rows themselves.
//
//	go run ./integration/attemptmodel sequences.json
//
// It prints a JSON report, which `npm run test:model` reads.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/rawwallet"
	"github.com/OpenReceive/openreceive/packages/go/internal/hook"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
	"github.com/OpenReceive/openreceive/packages/go/internal/swap"
)

type family struct {
	Sequences []sequence `json:"sequences"`
}

type sequence struct {
	Name  string `json:"name"`
	Steps []step `json:"steps"`
}

// step is one operation and what the model says it does. spec/test-vectors/
// attempt-state-machine.json explains the fields.
type step struct {
	Op               string           `json:"op"`
	T                int64            `json:"t"`
	Ref              string           `json:"ref"`
	Rail             string           `json:"rail"`
	ID               int64            `json:"id"`
	State            string           `json:"state"`
	Status           string           `json:"status"`
	Mode             string           `json:"mode"`
	Kind             string           `json:"kind"`
	Finality         string           `json:"finality"`
	CreatedAt        int64            `json:"created_at"`
	SettledAt        int64            `json:"settled_at"`
	PaidAt           int64            `json:"paid_at"`
	ExpiresAt        int64            `json:"expires_at"`
	DepositExpiresAt int64            `json:"deposit_expires_at"`
	FailFulfillment  bool             `json:"fail_fulfillment"`
	Outcome          string           `json:"outcome"`
	ReusedID         int64            `json:"reused_id"`
	Reason           string           `json:"reason"`
	Rows             map[string][]any `json:"rows"`
	Fulfilled        [][]any          `json:"fulfilled"`
}

type result struct {
	Name    string `json:"name"`
	OK      bool   `json:"ok"`
	Step    int    `json:"step"`
	Kind    string `json:"kind,omitempty"`
	Message string `json:"message,omitempty"`
}

// failure is a difference between the engine and the model, or a broken rule.
type failure struct{ kind, message string }

func (f *failure) Error() string { return f.message }

func broken(kind, format string, args ...any) error {
	return &failure{kind, fmt.Sprintf(format, args...)}
}

type walletRow struct {
	createdAt, settledAt int64
	state                string
}

type fulfillment struct{ reference, hash string }

type harness struct {
	db     *sql.DB
	store  *storage.Store
	engine *openreceive.Engine

	now         int64
	rows        map[int64]walletRow
	mode        string
	calls       int
	failHost    bool
	ledger      []fulfillment
	outcome     string
	reused      int64
	passOutcome string
}

var errHost = errors.New("host rollback (model)")

func newHarness(path string) (*harness, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=synchronous(OFF)")
	if err != nil {
		return nil, err
	}
	statements, err := openreceive.Migration(openreceive.SQLite, "", "")
	if err != nil {
		return nil, err
	}
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			return nil, err
		}
	}
	h := &harness{db: db, rows: map[int64]walletRow{}, mode: "ok"}
	return h, h.restart()
}

func (h *harness) close() {
	_ = h.engine.Close()
	_ = h.db.Close()
}

// restart makes every library object again over the same database.
func (h *harness) restart() error {
	if h.engine != nil {
		_ = h.engine.Close()
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	clock := func() int64 { return h.now }
	var err error
	if h.store, err = storage.Open(context.Background(), h.db, storage.SQLite, "", "", clock, log); err != nil {
		return err
	}
	h.engine, err = openreceive.New(context.Background(), h.db, openreceive.Options{
		Wallet: rawwallet.Wallet{List: h.list}, Clock: func() time.Time { return time.Unix(h.now, 0) },
		DisablePrices: true, Logger: log,
		OnPaid: func(_ context.Context, _ openreceive.Tx, paid openreceive.Attempt) error {
			return h.fulfill(paid.Reference, paid.PaymentHash)
		},
	})
	return err
}

func (h *harness) fulfill(reference, hash string) error {
	if h.failHost {
		return errHost
	}
	h.ledger = append(h.ledger, fulfillment{reference, hash})
	return nil
}

func settledState(state string) bool { return strings.HasPrefix(state, "settled_") }

func (h *harness) list(_ context.Context, request nwc.HistoryRequest) (any, error) {
	down := errors.New("wallet unavailable (model)")
	call := h.calls
	h.calls++
	switch h.mode {
	case "fail":
		return nil, down
	case "unrecognized_key":
		return map[string]any{"rows": []any{}}, nil
	case "unrecognized_type":
		return map[string]any{"transactions": "nope"}, nil
	case "unusable_rows":
		return map[string]any{"transactions": []any{1, 2}}, nil
	}
	if after, ok := strings.CutPrefix(h.mode, "fail_after_"); ok {
		if limit, _ := strconv.Atoi(after); call >= limit {
			return nil, down
		}
	}
	var ids []int64
	for id, row := range h.rows {
		if row.createdAt >= request.From && (request.Until == 0 || row.createdAt <= request.Until) && (request.Unpaid || settledState(row.state)) {
			ids = append(ids, id)
		}
	}
	slices.SortFunc(ids, func(a, b int64) int {
		if made := h.rows[b].createdAt - h.rows[a].createdAt; made != 0 {
			return int(made)
		}
		return int(b - a)
	})
	ids = ids[min(request.Offset, len(ids)):]
	page := []any{}
	for _, id := range ids[:min(request.Limit, len(ids))] {
		page = append(page, wireRow(id, h.rows[id]))
	}
	return map[string]any{"transactions": page}, nil
}

func wireRow(id int64, row walletRow) map[string]any {
	wire := map[string]any{"type": "incoming", "payment_hash": rawwallet.Hash(id), "amount": 1000, "created_at": row.createdAt}
	switch row.state {
	case "settled_at":
		wire["settled_at"] = row.settledAt
	case "settled_full":
		wire["state"], wire["settled_at"] = "settled", row.settledAt
	case "settled_state":
		wire["state"] = "settled"
	case "stateless":
	default:
		wire["state"] = row.state
	}
	return wire
}

func (h *harness) setWalletRow(id int64, state string, settledAt, createdAt int64) {
	if state == "absent" {
		delete(h.rows, id)
		return
	}
	if known, ok := h.rows[id]; ok {
		createdAt = known.createdAt
	}
	h.rows[id] = walletRow{createdAt: createdAt, settledAt: settledAt, state: state}
}

func (h *harness) apply(s step) error {
	ctx := context.Background()
	h.now, h.calls, h.mode, h.failHost = s.T, 0, "ok", s.FailFulfillment
	h.outcome, h.reused, h.passOutcome = "", 0, ""
	switch s.Op {
	case "advance":
		return nil
	case "restart":
		return h.restart()
	case "wallet":
		h.setWalletRow(s.ID, s.State, s.SettledAt, s.CreatedAt)
		return nil
	case "create":
		return h.create(ctx, s)
	case "commit":
		err := h.commit(ctx, s)
		var live *storage.LiveError
		if errors.As(err, &live) || errors.Is(err, storage.ErrPaid) || errors.Is(err, storage.ErrHashTaken) {
			h.outcome = "conflict"
			return nil
		}
		h.outcome = "inserted_or_idempotent"
		return err
	case "scan":
		h.mode = s.Mode
		pass, err := h.engine.Reconcile(ctx)
		switch {
		case err != nil:
			h.passOutcome = "scan_failed"
		case pass.Outcome == openreceive.PassIdle:
			h.passOutcome = "no_pending"
		case pass.Outcome == openreceive.PassBusy:
			h.passOutcome = "busy"
		default:
			h.passOutcome = "ran"
		}
		return nil
	case "notify":
		return h.notify(ctx, s)
	case "replay_settlement":
		_, err := h.store.Settle(ctx, rawwallet.Hash(s.ID), s.PaidAt, func(_ context.Context, _ storage.Tx, record payments.Record) error {
			return h.fulfill(record.Reference, record.PaymentHash)
		})
		if errors.Is(err, errHost) {
			return nil
		}
		return err
	case "stale_close":
		return h.store.Close(ctx, rawwallet.Hash(s.ID), s.Status, "stale_model", h.now)
	default:
		return fmt.Errorf("unknown op %s", s.Op)
	}
}

func railOf(s step) string {
	if s.Rail == "ln" {
		return ""
	}
	return s.Rail
}

func (h *harness) create(ctx context.Context, s step) error {
	records, err := h.store.Attempts(ctx, s.Ref)
	if err != nil {
		return err
	}
	if payments.Paid(records) != nil {
		h.outcome = "already_paid"
		return nil
	}
	if live := payments.LiveOn(records, railOf(s), h.now); len(live) == 1 && live[0].Reusable(h.now) {
		h.outcome = "reused"
		h.reused, err = strconv.ParseInt(live[0].PaymentHash, 16, 64)
		return err
	}
	h.outcome = "inserted"
	return h.commit(ctx, s)
}

func (h *harness) commit(ctx context.Context, s step) error {
	insert := storage.Insert{Checkout: payments.Checkout{
		Reference: s.Ref, PaymentHash: rawwallet.Hash(s.ID), Bolt11: fmt.Sprintf("lnbc-%d", s.ID), AmountMsats: 1000,
		CreatedAt: s.CreatedAt, CreatedAtSource: payments.FromWallet, ExpiresAt: s.ExpiresAt,
	}}
	if rail := railOf(s); rail != "" {
		insert.Swap = &swap.Recovery{Version: 1, ProviderOrder: swap.Order{
			Provider: "model", ProviderOrderID: fmt.Sprintf("order-%d", s.ID), ProviderToken: "model-token",
			PayInAsset: rail, ExpiresAt: s.DepositExpiresAt,
		}}
	}
	_, err := h.store.Commit(ctx, insert, nil)
	return err
}

func (h *harness) notify(ctx context.Context, s step) error {
	message := nwc.Notification{Type: "payment_received"}
	if s.Kind == "sent" {
		message.Type = "payment_sent"
	} else if s.Finality == "settled_at" {
		h.setWalletRow(s.ID, "settled_full", s.SettledAt, s.CreatedAt)
	} else if s.Finality == "state" {
		h.setWalletRow(s.ID, "settled_state", 0, s.CreatedAt)
	}
	if s.Finality != "absent" {
		payment := map[string]any{"payment_hash": rawwallet.Hash(s.ID), "amount": 1000}
		switch s.Finality {
		case "settled_at":
			payment["type"], payment["state"], payment["settled_at"] = "incoming", "settled", s.SettledAt
		case "state":
			payment["type"], payment["state"] = "incoming", "settled"
		case "preimage":
			payment["preimage"] = strings.Repeat("a", 64)
		}
		message.Transaction, _ = json.Marshal(payment)
	}
	hook.Notify(ctx, h.engine, message)
	return nil
}

type attemptInfo struct {
	expiresAt int64
	rail      string
}

// check compares the engine with the model after a step, and the engine with
// the rules no engine may break.
func (h *harness) check(s step, before, after map[int64]payments.Record, expected map[int64][]any, info map[int64]attemptInfo) error {
	for id, row := range after {
		was, known := before[id]
		closed := row.Status != payments.Pending && row.Status != payments.Settled
		switch {
		case !slices.Contains([]string{"pending", "settled", "expired", "failed", "attention"}, row.Status):
			return broken("invariant", "row %d has status %s", id, row.Status)
		case known && was.Status == payments.Settled && (row.Status != was.Status || row.PaidAt != was.PaidAt || row.StatusReason != was.StatusReason):
			return broken("invariant", "settled row %d was overwritten", id)
		case known && was.Status != payments.Pending && row.Status != was.Status:
			return broken("invariant", "closed row %d changed status to %s", id, row.Status)
		case known && was.Status == payments.Pending && closed:
			if s.Op != "notify" && (s.Op != "scan" || s.Mode != "ok") && !strings.HasPrefix(s.Mode, "fail_after_") {
				return broken("invariant", "row %d closed without a successful scan", id)
			}
			seen := h.rows[id].state
			if seen != "failed" && seen != "expired" && h.now < info[id].expiresAt+payments.GraceSeconds {
				return broken("invariant", "row %d closed before expiry + grace", id)
			}
		}
	}
	fulfilled := map[string][]string{}
	for _, entry := range h.ledger {
		fulfilled[entry.reference] = append(fulfilled[entry.reference], entry.hash)
	}
	live := map[string]int64{}
	paid := map[string]string{}
	for id, row := range after {
		if row.Status == payments.Settled {
			if len(fulfilled[row.Reference]) != 1 {
				return broken("invariant", "%s has a settled row and %d fulfillments", row.Reference, len(fulfilled[row.Reference]))
			}
			switch row.StatusReason {
			case "":
				if other, taken := paid[row.Reference]; taken || fulfilled[row.Reference][0] != row.PaymentHash {
					return broken("invariant", "the fulfillment of %s went to the wrong row (%s)", row.Reference, other)
				}
				paid[row.Reference] = row.PaymentHash
			case payments.ReasonDuplicateSettlement:
			default:
				return broken("invariant", "settled row %d has reason %s", id, row.StatusReason)
			}
		}
		if row.Live(h.now) {
			key := row.Reference + " " + row.Rail()
			if other, taken := live[key]; taken {
				return broken("invariant", "two live attempts on %s: %d and %d", key, other, id)
			}
			live[key] = id
		}
	}
	for reference, hashes := range fulfilled {
		if len(hashes) > 1 || paid[reference] == "" {
			return broken("invariant", "%s was fulfilled %d times, and its paid row is %q", reference, len(hashes), paid[reference])
		}
	}
	for id, want := range expected {
		row := after[id]
		got := []any{row.Status, any(nil), any(nil)}
		if row.StatusReason != "" {
			got[1] = row.StatusReason
		}
		if row.Status == payments.Settled {
			got[2] = float64(row.PaidAt)
		}
		if !reflect.DeepEqual(got, want) {
			return broken("state", "row %d: engine %v, model %v", id, got, want)
		}
	}
	return nil
}

func run(s sequence, path string) result {
	fail := func(index int, err error) result {
		var known *failure
		if errors.As(err, &known) {
			return result{Name: s.Name, Step: index, Kind: known.kind, Message: known.message}
		}
		return result{Name: s.Name, Step: index, Kind: "error", Message: err.Error()}
	}
	h, err := newHarness(path)
	if err != nil {
		return fail(0, err)
	}
	defer h.close()
	expected, info, before := map[int64][]any{}, map[int64]attemptInfo{}, map[int64]payments.Record{}
	var ledger []fulfillment
	for index, step := range s.Steps {
		if err := h.apply(step); err != nil {
			return fail(index, err)
		}
		if h.outcome == "inserted_or_idempotent" && (step.Outcome == "inserted" || step.Outcome == "idempotent") {
			h.outcome = step.Outcome
		}
		if step.Outcome != "" && (h.outcome != step.Outcome || h.reused != step.ReusedID) {
			return fail(index, broken("outcome", "expected %s (%d), got %s (%d)", step.Outcome, step.ReusedID, h.outcome, h.reused))
		}
		if step.Reason != "" && h.passOutcome != step.Reason {
			return fail(index, broken("outcome", "expected %s, got %s", step.Reason, h.passOutcome))
		}
		for key, row := range step.Rows {
			id, err := strconv.ParseInt(key, 10, 64)
			if err != nil {
				return fail(index, err)
			}
			if _, known := expected[id]; !known {
				info[id] = attemptInfo{expiresAt: step.ExpiresAt, rail: step.Rail}
			}
			expected[id] = row
		}
		for _, entry := range step.Fulfilled {
			ledger = append(ledger, fulfillment{entry[0].(string), rawwallet.Hash(int64(entry[1].(float64)))})
		}
		after := map[int64]payments.Record{}
		for id := range expected {
			record, err := h.store.Attempt(context.Background(), rawwallet.Hash(id))
			if err != nil {
				return fail(index, err)
			}
			if record == nil {
				return fail(index, broken("state", "row %d is missing from the engine", id))
			}
			after[id] = *record
		}
		if err := h.check(step, before, after, expected, info); err != nil {
			return fail(index, err)
		}
		if !slices.Equal(h.ledger, ledger) {
			return fail(index, broken("state", "fulfillment ledger %v, model %v", h.ledger, ledger))
		}
		var stored, distinct int
		if err := h.db.QueryRow("SELECT COUNT(*), COUNT(DISTINCT payment_hash) FROM openreceive_payments").Scan(&stored, &distinct); err != nil {
			return fail(index, err)
		}
		if stored != len(expected) || distinct != stored {
			return fail(index, broken("state", "the engine holds %d rows (%d hashes), the model %d", stored, distinct, len(expected)))
		}
		before = after
	}
	return result{Name: s.Name, OK: true}
}

// replay runs every sequence in a database of its own, several at a time.
func replay(sequences []sequence, directory string) []result {
	results := make([]result, len(sequences))
	next := make(chan int)
	var group sync.WaitGroup
	for range min(8, runtime.GOMAXPROCS(0)) {
		group.Go(func() {
			for i := range next {
				results[i] = run(sequences[i], filepath.Join(directory, fmt.Sprintf("sequence-%d.db", i)))
			}
		})
	}
	for i := range sequences {
		next <- i
	}
	close(next)
	group.Wait()
	return results
}

func main() {
	if err := report(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func report(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: attemptmodel sequences.json")
	}
	data, err := os.ReadFile(args[0])
	if err != nil {
		return err
	}
	var file family
	if err := json.Unmarshal(data, &file); err != nil {
		return err
	}
	directory, err := os.MkdirTemp("", "attemptmodel")
	if err != nil {
		return err
	}
	defer os.RemoveAll(directory)
	return json.NewEncoder(os.Stdout).Encode(replay(file.Sequences, directory))
}
