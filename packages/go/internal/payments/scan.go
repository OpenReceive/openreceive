package payments

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"slices"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
)

const (
	// OverlapSeconds widens a window's start against a wallet clock that lags.
	OverlapSeconds = 60
	// MaxPages and ScanSeconds bound what one pass may ask the wallet.
	MaxPages    = 50
	ScanSeconds = 9
	pageRows    = generated.TransactionPageLimit

	viewDefault   = "default"   // settled payments only
	viewInclusive = "inclusive" // unpaid invoices too
)

// Target is one pending attempt a scan looks for.
type Target struct {
	PaymentHash     string `json:"payment_hash"`
	CreatedAt       int64  `json:"created_at"`
	ExpiresAt       int64  `json:"expires_at"`
	CreatedAtSource string `json:"created_at_source"`
}

func (t Target) walletTimed() bool { return t.CreatedAtSource == FromWallet }

// Observation is what a walk has seen of one attempt. It holds no invoice, no
// preimage and no amount.
type Observation struct {
	Status           string `json:"status"`
	TransactionState string `json:"transaction_state"`
}

// Window is a walk over one part of the wallet's history that can stop and go
// on in a later pass, in this process or in another.
type Window struct {
	Attempts     []Target               `json:"attempts"`
	From         int64                  `json:"from"`
	Until        *int64                 `json:"until"` // null is open-ended
	View         string                 `json:"view"`
	Offset       int                    `json:"offset"`
	AnchorOffset *int                   `json:"anchor_offset"`
	Fingerprint  *string                `json:"fingerprint"`
	StartedAt    int64                  `json:"started_at"`
	AbsenceSafe  bool                   `json:"absence_safe"`
	Observations map[string]Observation `json:"observations"`
}

// NewWindow starts a walk that covers the attempts' invoices. Only times that
// came from the wallet narrow it.
func NewWindow(attempts []Target, now int64) Window {
	var from int64
	if !slices.ContainsFunc(attempts, func(a Target) bool { return !a.walletTimed() }) {
		oldest := slices.MinFunc(attempts, byCreation)
		from = max(0, oldest.CreatedAt-OverlapSeconds)
	}
	return Window{
		Attempts: attempts, From: from, Until: windowUntil(attempts), View: viewDefault,
		StartedAt: now, AbsenceSafe: true, Observations: map[string]Observation{},
	}
}

// windowUntil is where a window ends: where its last attempt may be closed. A
// wallet may list a payment by the time it was paid and not by the time its
// invoice was made, so an earlier end would miss it.
func windowUntil(attempts []Target) *int64 {
	var until int64
	for _, attempt := range attempts {
		if !attempt.walletTimed() || attempt.ExpiresAt <= 0 {
			return nil
		}
		until = max(until, attempt.ExpiresAt+GraceSeconds)
	}
	return &until
}

func byCreation(a, b Target) int { return cmp.Compare(a.CreatedAt, b.CreatedAt) }

// Lister reads one page of the wallet's incoming payments.
type Lister func(context.Context, nwc.HistoryRequest) (nwc.Page, error)

// Check is what a scan found out about one attempt.
type Check struct {
	PaymentHash string
	Status      string
	// Transaction is the wallet's row, nil when the attempt was not in the
	// answer or was seen by an earlier part of the walk.
	Transaction *nwc.Transaction
	// State is the wallet's explicit state for the attempt, "" when it gave none.
	State string
	// ObservedAt is when the scan that decides it began.
	ObservedAt int64
	// Delivered reports that a settlement was handed over and committed.
	Delivered bool
}

// SliceResult is what one bounded part of a walk brought back.
type SliceResult struct {
	Checks []Check
	// Complete means the window's history was read to its end, or every attempt
	// was seen. Stalled means the wallet repeats itself and cannot be paged.
	Complete bool
	Stalled  bool
}

// ScanSlice walks a window until it is complete, the pages run out, or scanning
// ends. It saves its place in the window. deliver commits a settlement the
// moment it is read and reports whether it did; one it could not commit leaves
// no observation, so a later pass reads and tries it again.
//
// scanning bounds the wallet calls. Its deadline is the end of this slice, and
// the pages answered before it keep their progress. A slice whose first page
// was not answered made none and returns the error.
func ScanSlice(scanning context.Context, list Lister, window *Window, now func() int64, deliver func(Check) bool) (SliceResult, error) {
	window.Until = windowUntil(window.Attempts)
	expected := make(map[string]bool, len(window.Attempts))
	for _, attempt := range window.Attempts {
		expected[attempt.PaymentHash] = true
	}
	if window.Observations == nil {
		window.Observations = map[string]Observation{}
	}
	results := map[string]Check{}
	resumed := window.Offset > 0 || window.View != viewDefault
	var anchor *int
	if resumed {
		// Rows can have moved since the last slice, so a resumed walk finds
		// payments and proves nothing absent.
		window.AbsenceSafe = false
		anchor = window.AnchorOffset
	}
	previous := window.Fingerprint
	// The last answered page was only the overlap. A slice that ends there
	// spends the overlap, so that a wallet which answers one page a slice still
	// moves on.
	overlapOnly := false

	finish := func(complete, stalled bool) (SliceResult, error) {
		if !complete && !stalled && overlapOnly {
			window.AnchorOffset = nil
		}
		if complete && window.AbsenceSafe {
			for hash := range expected {
				if _, read := results[hash]; read {
					continue
				}
				seen, ok := window.Observations[hash]
				if !ok {
					seen.Status = NotFound
				} else if seen.Status != Pending {
					continue
				}
				results[hash] = Check{PaymentHash: hash, Status: seen.Status, State: seen.TransactionState, ObservedAt: window.StartedAt}
			}
		}
		checks := make([]Check, 0, len(results))
		for _, attempt := range window.Attempts {
			if check, ok := results[attempt.PaymentHash]; ok {
				checks = append(checks, check)
			}
		}
		return SliceResult{Checks: checks, Complete: complete, Stalled: stalled}, nil
	}

	for pages := 0; pages < MaxPages && !Over(scanning); {
		offset := window.Offset
		replaying := anchor != nil
		if replaying {
			offset = *anchor
		}
		request := nwc.HistoryRequest{From: window.From, Limit: pageRows, Offset: offset, Unpaid: window.View == viewInclusive}
		if window.Until != nil {
			request.Until = *window.Until
		}
		page, err := list(scanning, request)
		if err != nil {
			if !Over(scanning) || pages == 0 {
				return SliceResult{}, err
			}
			return finish(false, false)
		}
		pages++
		if Over(scanning) {
			return finish(false, false)
		}
		overlapOnly = false
		if page.MayHide(func(hash string) bool { return expected[hash] }) {
			window.AbsenceSafe = false
		}
		for i := range page.Transactions {
			row := &page.Transactions[i]
			if !expected[row.PaymentHash] || (row.Type != "" && row.Type != "incoming") ||
				window.Observations[row.PaymentHash].Status == Settled {
				continue
			}
			status := StatusOf(*row)
			if status != Pending {
				check := Check{PaymentHash: row.PaymentHash, Status: status, Transaction: row, State: row.State, ObservedAt: now()}
				if status == Settled {
					check.Delivered = !Over(scanning) && deliver(check)
				}
				results[row.PaymentHash] = check
				if status == Settled && !check.Delivered {
					delete(window.Observations, row.PaymentHash)
					continue
				}
			}
			window.Observations[row.PaymentHash] = Observation{Status: status, TransactionState: row.State}
		}
		fingerprint, rows := pageFingerprint(page), page.Rows()
		if replaying {
			anchor = nil
			window.Offset = offset + rows
			previous = &fingerprint
			if rows > 0 {
				window.AnchorOffset, window.Fingerprint = &offset, &fingerprint
				overlapOnly = true
				continue
			}
		}
		if rows == 0 {
			if window.View == viewDefault {
				window.View, window.Offset, window.AnchorOffset, window.Fingerprint = viewInclusive, 0, nil, nil
				previous = nil
				continue
			}
			return finish(true, false)
		}
		if previous != nil && *previous == fingerprint {
			return finish(false, true)
		}
		window.AnchorOffset, window.Fingerprint = &offset, &fingerprint
		window.Offset = offset + rows
		previous = &fingerprint
		// A wallet lists an invoice once, so once every attempt has been seen no
		// later page changes the answer.
		if window.sawAll() {
			return finish(true, false)
		}
	}
	return finish(false, false)
}

func (w *Window) sawAll() bool {
	for _, attempt := range w.Attempts {
		if _, seen := w.Observations[attempt.PaymentHash]; !seen {
			return false
		}
	}
	return true
}

// Over reports whether the scan's time is up, even in the moment before the
// context's own timer fires.
func Over(ctx context.Context) bool {
	if ctx.Err() != nil {
		return true
	}
	deadline, ok := ctx.Deadline()
	return ok && !time.Now().Before(deadline)
}

// pageFingerprint tells two pages apart by the payments in them, to catch a
// wallet that ignores the offset.
func pageFingerprint(page nwc.Page) string {
	hashes := make([]string, len(page.Transactions))
	for i, transaction := range page.Transactions {
		hashes[i] = transaction.PaymentHash
	}
	encoded, _ := json.Marshal(append(hashes, page.SkippedHashes...))
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:])
}

// Walk reads the attempts' whole history at once: first the settled payments,
// then, for the attempts it missed, the unpaid invoices too. An attempt the walk
// could not decide is left out of the answer and never reported absent. It is
// for the one check that runs outside the scheduler, right before a new invoice
// is made for an order that has an earlier unpaid one.
//
// It ends where a scheduled window does, and never at this host's own time: a
// wallet whose clock runs ahead lists a payment after the host's "now".
func Walk(scanning context.Context, list Lister, attempts []Target, now int64, maxPages int) ([]Check, error) {
	if len(attempts) == 0 {
		return nil, nil
	}
	oldest := slices.MinFunc(attempts, byCreation)
	request := nwc.HistoryRequest{From: max(0, oldest.CreatedAt-OverlapSeconds), Limit: pageRows}
	if until := windowUntil(attempts); until != nil {
		request.Until = *until
	}
	wanted := map[string]bool{}
	for _, attempt := range attempts {
		wanted[attempt.PaymentHash] = true
	}
	found := map[string]nwc.Transaction{}
	settledDone, err := walkView(scanning, list, request, wanted, found, maxPages)
	if err != nil {
		return nil, err
	}
	complete := true
	if missing := without(wanted, found); len(missing) > 0 {
		request.Unpaid = true
		unpaidDone, err := walkView(scanning, list, request, missing, found, maxPages)
		if err != nil {
			return nil, err
		}
		complete = settledDone && unpaidDone
	}
	checks := make([]Check, 0, len(attempts))
	for _, attempt := range attempts {
		if row, ok := found[attempt.PaymentHash]; ok {
			checks = append(checks, Check{PaymentHash: attempt.PaymentHash, Status: StatusOf(row), Transaction: &row, State: row.State, ObservedAt: now})
		} else if complete {
			checks = append(checks, Check{PaymentHash: attempt.PaymentHash, Status: NotFound, ObservedAt: now})
		}
	}
	return checks, nil
}

func without(wanted map[string]bool, found map[string]nwc.Transaction) map[string]bool {
	missing := map[string]bool{}
	for hash := range wanted {
		if _, ok := found[hash]; !ok {
			missing[hash] = true
		}
	}
	return missing
}

// walkView pages one view of the history until every wanted payment was seen or
// the wallet ran out of rows. It reports false when it ended before that, or
// when a row it could not read may have been a wanted one.
func walkView(scanning context.Context, list Lister, request nwc.HistoryRequest, wanted map[string]bool, found map[string]nwc.Transaction, maxPages int) (complete bool, err error) {
	outstanding, readable, previous := maps.Clone(wanted), true, ""
	for pages := 0; pages < maxPages; pages++ {
		if pages > 0 && Over(scanning) {
			return false, nil
		}
		page, err := list(scanning, request)
		if err != nil {
			return false, err
		}
		if page.MayHide(func(hash string) bool { return wanted[hash] }) {
			readable = false
		}
		for _, row := range page.Transactions {
			if wanted[row.PaymentHash] && (row.Type == "" || row.Type == "incoming") {
				if _, seen := found[row.PaymentHash]; !seen {
					found[row.PaymentHash] = row
				}
				delete(outstanding, row.PaymentHash)
			}
		}
		fingerprint := pageFingerprint(page)
		switch {
		case len(outstanding) == 0:
			return true, nil
		case page.Rows() == 0:
			return readable, nil
		case fingerprint == previous: // the wallet ignores the offset
			return false, nil
		}
		previous = fingerprint
		request.Offset += page.Rows()
	}
	return false, nil
}
