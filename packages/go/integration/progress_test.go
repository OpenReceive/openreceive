package integration

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/integration/rawwallet"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

type progressCase struct {
	Name                string   `json:"name"`
	PendingCount        int      `json:"pending_count"`
	PaidIndex           int      `json:"paid_index"`
	MaxPasses           int      `json:"max_passes"`
	HistoryRows         int      `json:"history_rows"`
	PageSize            int      `json:"page_size"`
	ExpectedClosed      *bool    `json:"expected_closed"`
	LeaseSeconds        int64    `json:"lease_seconds"`
	NewClaimAt          int64    `json:"new_claim_at"`
	OldCheckpoint       bool     `json:"expected_old_checkpoint"`
	FailedCohorts       int      `json:"failed_cohorts"`
	CreationStride      int64    `json:"creation_stride"`
	CreatedAt           int64    `json:"created_at"`
	ExpiresAt           int64    `json:"expires_at"`
	CoverageStartedAt   int64    `json:"coverage_started_at"`
	CompletedAt         int64    `json:"completed_at"`
	NextScanAt          int64    `json:"next_scan_at"`
	ArrivalsPerPass     int      `json:"arrivals_per_pass"`
	FailedFulfillments  int      `json:"failed_fulfillments"`
	PagesBeforeDeadline int      `json:"pages_before_deadline"`
	CreatedAtSources    []string `json:"created_at_sources"`
	HostCreatedAt       int64    `json:"host_created_at"`
	WalletCreatedAt     int64    `json:"wallet_created_at"`
	WalletExpiresAt     int64    `json:"wallet_expires_at"`
	Overlap             int64    `json:"overlap"`
	Grace               int64    `json:"grace"`
	Mixed               bool     `json:"mixed_clock_sources"`
	CreatedAtStart      int64    `json:"created_at_start"`
	SettledAt           int64    `json:"settled_at"`
	PassSeconds         int64    `json:"pass_seconds"`
	SeenPending         bool     `json:"seen_pending"`
	FirstScanAt         int64    `json:"first_scan_at"`
	LastScanAt          int64    `json:"last_scan_at"`
	CallsPerPass        int      `json:"calls_per_pass"`
	StatusAfterGrace    string   `json:"status_after_grace"`
	ListedBy            string   `json:"listed_by"`
	PaidAt              []int64  `json:"paid_at"`
	ScanAt              int64    `json:"scan_at"`
}

// ledger is a database with attempts in it, a scripted wallet history, and an
// Engine that is made anew for each pass: only the database carries progress.
type ledger struct {
	t        *testing.T
	database *dbtest.Database
	db       *sql.DB
	now      int64
	list     func(ctx context.Context, request nwc.HistoryRequest) (any, error)
	calls    []nwc.HistoryRequest
	paid     []openreceive.Attempt
	refusals int
}

func newLedger(t *testing.T, database *dbtest.Database, now int64) *ledger {
	return &ledger{t: t, database: database, db: database.Open(t), now: now}
}

func (l *ledger) store() *storage.Store {
	l.t.Helper()
	store, err := storage.Open(context.Background(), l.db, storage.Dialect(l.database.Dialect), "", "", func() int64 { return l.now }, quiet)
	if err != nil {
		l.t.Fatal(err)
	}
	return store
}

func (l *ledger) add(reference string, id, createdAt, expiresAt int64, source string) string {
	l.t.Helper()
	hash := rawwallet.Hash(id)
	_, err := l.store().Commit(context.Background(), storage.Insert{Checkout: payments.Checkout{
		Reference: reference, PaymentHash: hash, Bolt11: "lnbc-" + reference, AmountMsats: 1000,
		CreatedAt: createdAt, CreatedAtSource: source, ExpiresAt: expiresAt,
	}}, nil)
	if err != nil {
		l.t.Fatal(err)
	}
	return hash
}

// addMany stores attempts without a transaction for each.
func (l *ledger) addMany(count int, attempt func(i int) payments.Checkout) {
	l.t.Helper()
	tx, err := l.db.Begin()
	if err != nil {
		l.t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	for i := range count {
		c := attempt(i)
		data := fmt.Sprintf(`{"reference":%q,"payment_hash":%q,"bolt11":"lnbc","amount_msats":1000,"created_at":%d,"created_at_source":%q,"expires_at":%d,"fiat_quote":null}`,
			c.Reference, c.PaymentHash, c.CreatedAt, c.CreatedAtSource, c.ExpiresAt)
		if _, err := tx.Exec(l.database.Bind("INSERT INTO openreceive_payments (reference, payment_hash, status, expires_at, created_at, updated_at, inserted_at, checkout_data) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)"),
			c.Reference, c.PaymentHash, c.ExpiresAt, c.CreatedAt, c.CreatedAt, c.CreatedAt, data); err != nil {
			l.t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		l.t.Fatal(err)
	}
}

// scan runs one pass in a new Engine.
func (l *ledger) scan() (openreceive.Pass, error) {
	l.t.Helper()
	engine, err := openreceive.New(context.Background(), l.db, openreceive.Options{
		Dialect: l.database.Dialect, DisablePrices: true, Logger: quiet,
		Clock: func() time.Time { return time.Unix(l.now, 0) },
		Wallet: rawwallet.Wallet{List: func(ctx context.Context, request nwc.HistoryRequest) (any, error) {
			l.calls = append(l.calls, request)
			return l.list(ctx, request)
		}},
		OnPaid: func(_ context.Context, _ openreceive.Tx, paid openreceive.Attempt) error {
			if l.refusals > 0 {
				l.refusals--
				return errors.New("host rollback")
			}
			l.paid = append(l.paid, paid)
			return nil
		},
	})
	if err != nil {
		l.t.Fatal(err)
	}
	defer engine.Close()
	return engine.Reconcile(context.Background())
}

func (l *ledger) attempt(hash string) payments.Record {
	l.t.Helper()
	record, err := l.store().Attempt(context.Background(), hash)
	if err != nil || record == nil {
		l.t.Fatalf("%s: %v", hash, err)
	}
	return *record
}

func (l *ledger) wantStatus(hash, status, reason string) {
	l.t.Helper()
	if got := l.attempt(hash); got.Status != status || got.StatusReason != reason {
		l.t.Fatalf("the attempt is %s %q, want %s %q", got.Status, got.StatusReason, status, reason)
	}
}

func (l *ledger) checkGateSize(most int) {
	l.t.Helper()
	var value string
	if err := l.db.QueryRow(l.database.Bind("SELECT value FROM openreceive_meta WHERE " + map[bool]string{true: "`key`", false: "key"}[l.database.Dialect == openreceive.MySQL] + " = 'transaction_scan_gate'")).Scan(&value); err != nil {
		l.t.Fatal(err)
	}
	if len(value) > most || strings.Contains(value, "settled_at") || strings.Contains(value, "lnbc") {
		l.t.Errorf("the saved scan state takes %d bytes or holds more than it may", len(value))
	}
}

type row = map[string]any

func paged(rows []row, request nwc.HistoryRequest, size int) any {
	rows = rows[min(request.Offset, len(rows)):]
	return row{"transactions": append([]row{}, rows[:min(size, len(rows))]...)}
}

func TestReconcileProgressVectors(t *testing.T) {
	t.Parallel()
	var file struct {
		MaxCohort  int            `json:"max_cohort"`
		MaxWindows int            `json:"max_windows"`
		MaxPages   int            `json:"max_pages"`
		MaxBytes   int            `json:"max_checkpoint_bytes"`
		Vectors    []progressCase `json:"vectors"`
	}
	vectors.Load(t, "reconcile-progress.json", &file)
	if file.MaxCohort != payments.BatchSize || file.MaxWindows != payments.MaxWindows || file.MaxPages != payments.MaxPages || len(file.Vectors) < 14 {
		t.Fatalf("the vectors and the engine disagree about the limits: %+v", file)
	}
	for _, c := range file.Vectors {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			if c.PagesBeforeDeadline > 0 {
				for _, source := range slices.Concat(c.CreatedAtSources, map[bool][]string{true: {"wallet"}}[len(c.CreatedAtSources) == 0]) {
					t.Run(source, func(t *testing.T) { synctest.Test(t, func(t *testing.T) { deadlineCut(t, c, source) }) })
				}
				return
			}
			dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
				l := newLedger(t, database, 100_000)
				switch {
				case c.LeaseSeconds > 0:
					staleLease(t, l, c)
				case c.CoverageStartedAt > 0:
					coverageAcrossTheGrace(l, c)
				case c.HostCreatedAt > 0:
					hostTimedWindow(t, l, c)
				case c.Mixed:
					mixedSources(t, l, c)
					l.checkGateSize(file.MaxBytes)
				case c.SeenPending:
					seenPending(t, l, c)
				case c.ListedBy != "":
					listedByPaymentTime(t, database, c)
				default:
					cohorts(t, l, c)
					l.checkGateSize(file.MaxBytes)
				}
			})
		})
	}
}

func cohorts(t *testing.T, l *ledger, c progressCase) {
	began, count := l.now, max(c.PendingCount, 1)
	l.addMany(count, func(i int) payments.Checkout {
		created := began + int64(i)*c.CreationStride
		return payments.Checkout{Reference: fmt.Sprintf("progress-%d", i), PaymentHash: rawwallet.Hash(int64(i + 1)), CreatedAt: created, CreatedAtSource: "wallet", ExpiresAt: created + 600}
	})
	paidHash := rawwallet.Hash(int64(count))
	rows := make([]row, max(c.HistoryRows, 1))
	for i := range rows {
		rows[i] = row{"payment_hash": rawwallet.Hash(int64(10_000 + i)), "created_at": began, "settled_at": began + 1}
	}
	if c.ExpectedClosed == nil {
		index := 0
		if c.HistoryRows > 0 {
			index = c.PaidIndex
		}
		rows[index]["payment_hash"] = paidHash
	}
	size := c.PageSize
	if size == 0 {
		size = 20
	}
	l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
		if c.FailedCohorts > 0 && request.From < began+int64(c.PaidIndex)*c.CreationStride-60 {
			return nil, errors.New("historical cohort unavailable")
		}
		return paged(rows, request, size), nil
	}
	l.refusals = c.FailedFulfillments
	l.now = began + 1600
	passes := c.MaxPasses
	if passes == 0 {
		passes = 3
	}
	for pass := range passes {
		for arrival := range c.ArrivalsPerPass {
			l.add(fmt.Sprintf("arrival-%d-%d", pass, arrival), int64(50_000+pass*c.ArrivalsPerPass+arrival), l.now, l.now+600, "wallet")
		}
		before := len(l.calls)
		_, _ = l.scan() // a pass over a failing cohort fails
		if made := len(l.calls) - before; made > payments.MaxPages {
			t.Fatalf("one pass made %d wallet calls", made)
		}
		l.now += 12
	}
	if c.ExpectedClosed != nil {
		if got := l.attempt(paidHash).Status; got != payments.Pending {
			t.Fatalf("an attempt a resumed walk did not see became %s", got)
		}
		return
	}
	if got := l.attempt(paidHash).Status; got != payments.Settled || len(l.paid) != 1 {
		t.Fatalf("the payment is %s and was delivered %d times", got, len(l.paid))
	}
}

func staleLease(t *testing.T, l *ledger, c progressCase) {
	ctx, store := context.Background(), l.store()
	old, scheduler, ok, err := store.ClaimGate(ctx, l.now, 3, c.LeaseSeconds)
	if err != nil || !ok {
		t.Fatal(ok, err)
	}
	if _, _, ok, err := store.ClaimGate(ctx, l.now+c.NewClaimAt, 3, c.LeaseSeconds); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if held, err := store.Checkpoint(ctx, old, scheduler, l.now+c.NewClaimAt, false); err != nil || held != c.OldCheckpoint {
		t.Fatalf("the old lease's checkpoint: %t %v", held, err)
	}
}

// A pass may ask the wallet for nine seconds, and the gate counts whole
// seconds: claimed at 100.9 it reads 100, and ending at 110.0 it reads 110. A
// lease of ten seconds was over by then, so the pass lost its last checkpoint:
// its absence results and its place in a long wallet history.
func TestAPassThatUsedItsWholeTimeKeepsItsResult(t *testing.T) {
	t.Parallel()
	l := newLedger(t, dbtest.SQLite(t), 1100)
	hash := l.add("order", 301, 1090, 1690, "wallet")
	l.list = func(context.Context, nwc.HistoryRequest) (any, error) {
		l.now = 1110
		return row{"transactions": []row{}}, nil
	}
	pass, err := l.scan()
	if err != nil || pass.Outcome != openreceive.PassCompleted || len(pass.Checks) != 1 || pass.Checks[0].PaymentHash != hash {
		t.Fatalf("the pass lost its result: %+v, %v", pass, err)
	}
}

// A pass that died holds the gate for its lease and no longer.
func TestAPassThatDiedHoldsTheGateForItsLease(t *testing.T) {
	t.Parallel()
	l := newLedger(t, dbtest.SQLite(t), 1100)
	l.add("order", 302, 1090, 1690, "wallet")
	l.list = func(context.Context, nwc.HistoryRequest) (any, error) { return nil, errors.New("relay closed") }
	if pass, err := l.scan(); err == nil {
		t.Fatalf("a look the wallet did not answer passed: %+v", pass)
	}
	store := l.store()
	if _, _, ok, err := store.ClaimGate(context.Background(), 1110, 3, payments.LeaseSeconds); err != nil || ok {
		t.Fatalf("the gate was free inside the lease: %t %v", ok, err)
	}
	if _, _, ok, err := store.ClaimGate(context.Background(), 1111, 3, payments.LeaseSeconds); err != nil || !ok {
		t.Fatalf("the gate stayed closed after the lease: %t %v", ok, err)
	}
}

func coverageAcrossTheGrace(l *ledger, c progressCase) {
	l.now = c.CoverageStartedAt
	hash := l.add("coverage", 1, c.CreatedAt, c.ExpiresAt, "wallet")
	l.list = func(context.Context, nwc.HistoryRequest) (any, error) {
		l.now = max(l.now, c.CompletedAt)
		return row{"transactions": []row{}}, nil
	}
	_, _ = l.scan()
	l.wantStatus(hash, payments.Pending, "")
	l.now = c.NextScanAt
	_, _ = l.scan()
	l.wantStatus(hash, payments.Expired, payments.ReasonNotFound)
}

func hostTimedWindow(t *testing.T, l *ledger, c progressCase) {
	l.now = c.WalletCreatedAt
	l.add("host-clock", 1, c.HostCreatedAt, c.HostCreatedAt+600, "")
	timed := l.add("wallet-timed", 2, c.WalletCreatedAt, c.WalletExpiresAt, "wallet")
	rows := []row{{"payment_hash": timed, "created_at": c.WalletCreatedAt, "settled_at": c.WalletCreatedAt + 1}}
	l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) { return paged(rows, request, 20), nil }
	l.now = c.WalletCreatedAt + c.Overlap
	for pass := range c.MaxPasses {
		before := len(l.calls)
		_, _ = l.scan()
		if pass == 0 {
			if first := l.calls[before]; first.From != c.WalletCreatedAt-c.Overlap || first.Until != c.WalletExpiresAt+c.Grace {
				t.Fatalf("the first window is %d to %d", first.From, first.Until)
			}
			l.wantStatus(timed, payments.Settled, "")
		}
		l.now += 12
	}
	open := false
	for _, call := range l.calls {
		open = open || call.From == 0 && call.Until == 0
	}
	if len(l.paid) != 1 || !open {
		t.Fatalf("delivered %d times; the host-timed attempt got the whole history: %t", len(l.paid), open)
	}
}

func mixedSources(t *testing.T, l *ledger, c progressCase) {
	rows := make([]row, c.PendingCount)
	l.addMany(c.PendingCount, func(i int) payments.Checkout {
		hash, created := rawwallet.Hash(int64(i+1)), c.CreatedAtStart+int64(i)
		rows[i] = row{"payment_hash": hash, "created_at": created}
		if i == c.PaidIndex {
			rows[i]["settled_at"] = c.SettledAt
		}
		return payments.Checkout{Reference: fmt.Sprintf("mixed-%d", i), PaymentHash: hash, CreatedAt: created,
			CreatedAtSource: []string{"wallet", "host"}[i%2], ExpiresAt: created + 100_000}
	})
	l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
		var visible []row
		for _, r := range rows {
			created, settled := r["created_at"].(int64), r["settled_at"] != nil
			if (request.Unpaid || settled) && created >= request.From && (request.Until == 0 || created <= request.Until) {
				visible = append(visible, r)
			}
		}
		return paged(visible, request, c.PageSize), nil
	}
	l.now = c.CreatedAtStart + int64(c.PendingCount) + 1000
	for range c.MaxPasses {
		before := len(l.calls)
		if _, err := l.scan(); err != nil {
			t.Fatal(err)
		}
		if made := len(l.calls) - before; made > payments.MaxPages {
			t.Fatalf("one pass made %d wallet calls", made)
		}
		l.now += c.PassSeconds
	}
	paidHash := rawwallet.Hash(int64(c.PaidIndex + 1))
	l.wantStatus(paidHash, payments.Settled, "")
	if len(l.paid) != 1 || l.paid[0].PaymentHash != paidHash {
		t.Fatalf("delivered %d times", len(l.paid))
	}
	var pending int
	if err := l.db.QueryRow("SELECT COUNT(*) FROM openreceive_payments WHERE status = 'pending'").Scan(&pending); err != nil || pending != c.PendingCount-1 {
		t.Fatalf("%d attempts are pending: %v", pending, err)
	}
}

func seenPending(t *testing.T, l *ledger, c progressCase) {
	l.now = c.CreatedAt
	hash := l.add("seen-pending", 1, c.CreatedAt, c.ExpiresAt, "wallet")
	rows := []row{{"type": "incoming", "payment_hash": hash, "created_at": c.CreatedAt, "transaction_state": "pending"}}
	l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
		if !request.Unpaid {
			return paged(nil, request, 20), nil
		}
		return paged(rows, request, 20), nil
	}
	for _, scan := range []struct {
		at     int64
		status string
	}{{c.FirstScanAt, payments.Pending}, {c.LastScanAt, c.StatusAfterGrace}} {
		l.now, l.calls = scan.at, nil
		if _, err := l.scan(); err != nil {
			t.Fatal(err)
		}
		if len(l.calls) != c.CallsPerPass || l.calls[0].Unpaid || !l.calls[1].Unpaid {
			t.Fatalf("the pass made these calls: %+v", l.calls)
		}
		if got := l.attempt(hash).Status; got != scan.status {
			t.Fatalf("at %d the attempt is %s, want %s", scan.at, got, scan.status)
		}
	}
	if len(l.paid) != 0 {
		t.Fatal("an unpaid order was delivered")
	}
}

func listedByPaymentTime(t *testing.T, database *dbtest.Database, c progressCase) {
	l := newLedger(t, database, c.ScanAt)
	var hashes []string
	for i, paidAt := range slices.Concat(c.PaidAt, []int64{0}) {
		l.now += 100 * int64(min(i, 1))
		hash := l.add(fmt.Sprintf("order-%d", i), int64(i+1), c.CreatedAt, c.ExpiresAt, "wallet")
		hashes = append(hashes, hash)
		l.calls = nil
		l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
			if paidAt == 0 || paidAt < request.From || (request.Until != 0 && paidAt > request.Until) {
				return paged(nil, request, 20), nil
			}
			return paged([]row{{"payment_hash": hash, "created_at": c.CreatedAt, "settled_at": paidAt}}, request, 20), nil
		}
		if _, err := l.scan(); err != nil {
			t.Fatal(err)
		}
		if first := l.calls[0]; first.From != c.CreatedAt-c.Overlap || first.Until != c.ExpiresAt+c.Grace {
			t.Fatalf("the window is %d to %d", first.From, first.Until)
		}
		if paidAt == 0 {
			l.wantStatus(hash, payments.Expired, payments.ReasonNotFound)
		} else if got := l.attempt(hash); got.Status != payments.Settled || got.PaidAt != paidAt {
			t.Fatalf("paid at %d: the attempt is %s, paid at %d", paidAt, got.Status, got.PaidAt)
		}
	}
	if len(l.paid) != len(hashes)-1 {
		t.Fatalf("delivered %d orders", len(l.paid))
	}
}

// deadlineCut runs in a bubble whose clock jumps to the deadline when all wait.
func deadlineCut(t *testing.T, c progressCase, source string) {
	l := newLedger(t, dbtest.SQLite(t), 100_000)
	hash := l.add("deadline-cut", 1, l.now, l.now+600, source)
	rows := make([]row, c.HistoryRows)
	for i := range rows {
		rows[i] = row{"payment_hash": rawwallet.Hash(int64(10_000 + i)), "created_at": l.now, "settled_at": l.now + 1}
	}
	rows[c.PaidIndex]["payment_hash"] = hash
	answered := 0
	l.list = func(ctx context.Context, request nwc.HistoryRequest) (any, error) {
		if answered == c.PagesBeforeDeadline {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		answered++
		return paged(rows, request, c.PageSize), nil
	}
	for range c.MaxPasses {
		answered = 0
		before, began := len(l.calls), time.Now()
		if _, err := l.scan(); err != nil {
			t.Fatal(err)
		}
		if made := len(l.calls) - before; made > c.PagesBeforeDeadline+1 {
			t.Fatalf("one pass made %d calls", made)
		}
		if took := time.Since(began); took > payments.ScanSeconds*time.Second {
			t.Fatalf("one pass took %s", took)
		}
		l.now += 12
	}
	if l.wantStatus(hash, payments.Settled, ""); len(l.paid) != 1 {
		t.Fatalf("delivered %d times", len(l.paid))
	}
}

// A wallet that never answers makes the pass fail, so that it is seen.
func TestAFirstPageCutByTheDeadlineFailsThePass(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		l := newLedger(t, dbtest.SQLite(t), 100_000)
		hash := l.add("silent", 1, l.now, l.now+600, "wallet")
		l.list = func(ctx context.Context, _ nwc.HistoryRequest) (any, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		_, err := l.scan()
		if known := wantErr(t, err, openreceive.ErrWalletUnavailable); !known.Retryable || known.Code != openreceive.CodeTimeout {
			t.Errorf("got %#v", known)
		}
		if l.wantStatus(hash, payments.Pending, ""); len(l.calls) != 1 || len(l.paid) != 0 {
			t.Errorf("%d calls, %d deliveries", len(l.calls), len(l.paid))
		}
	})
}

// A caller that gives up in the middle of a pass must not cost the next one.
func TestACancelledPassHandsItsPlaceOn(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		order := s.sats("order", 5)
		s.settle(order.PaymentHash)
		ctx, cancel := context.WithCancel(context.Background())
		s.wallet.OnCall(func(method string) {
			if method == "list_transactions" {
				cancel()
			}
		})
		if _, err := s.engine.Reconcile(ctx); err == nil {
			t.Fatal("a cancelled pass reported no error")
		}
		s.wallet.OnCall(nil)
		if s.deliveries("order") != 0 {
			t.Fatal("the cancelled pass delivered")
		}
		if pass := s.again().look(); pass.Settled != 1 {
			t.Fatalf("the next pass: %+v", pass)
		}
	})
}
