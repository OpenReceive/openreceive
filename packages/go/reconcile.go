package openreceive

import (
	"context"
	"errors"
	"fmt"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
)

// NotFound is what [Check] says about an invoice the wallet does not list. It
// is never the status of an [Attempt].
const NotFound Status = payments.NotFound

// PassOutcome says how a pass over the wallet's history ended.
type PassOutcome string

// The outcomes of a pass.
const (
	// PassCompleted read everything it set out to read.
	PassCompleted PassOutcome = "completed"
	// PassPartial ran out of time or pages and saved its place. The next pass
	// goes on from there.
	PassPartial PassOutcome = "partial"
	// PassBusy asked the wallet nothing: another process is doing it, or did it a
	// few seconds ago.
	PassBusy PassOutcome = "busy"
	// PassIdle asked the wallet nothing: no payment is awaited.
	PassIdle PassOutcome = "idle"
)

// Pass is what one look at the wallet's history did.
type Pass struct {
	Outcome PassOutcome
	// Checked counts the attempts the wallet had an answer about.
	Checked int
	// Settled counts the payments this pass recorded.
	Settled int
	Checks  []Check
	// Failures lists the payments that were found and could not be recorded,
	// most often because OnPaid returned an error. They stay pending, and a later
	// pass tries them again.
	Failures []SettlementFailure
}

// Check is the wallet's answer about one attempt.
type Check struct {
	PaymentHash  string
	Status       Status
	PaidAt       time.Time
	PaidAtSource string
	ObservedAt   time.Time
	// Transaction is the wallet's own record, where the pass read one.
	Transaction *Transaction
}

// SettlementFailure is a payment that is in the wallet and not in the database.
type SettlementFailure struct {
	PaymentHash string
	Err         error
}

const (
	settleTime    = 30 * time.Second
	savingTime    = 15 * time.Second
	repairRetry   = 60
	paidAtSettled = "settled_at"
	paidAtSeen    = "observed_at"
)

type repair struct {
	mu      sync.Mutex
	done    bool
	retryAt int64
}

// Reconcile looks through the wallet's history for unpaid attempts, records what
// was paid, and closes attempts whose time is over. Call it as often as you
// like, from any number of processes: a shared gate in the database lets one
// pass at a time ask the wallet, and at most every few seconds.
//
// One pass takes 9 seconds of wallet time at most, plus the time OnPaid needs.
// An error means that the wallet or the database failed and nothing was lost:
// call again. Cancelling ctx ends the pass, and payments already found stay
// recorded.
func (e *Engine) Reconcile(ctx context.Context) (Pass, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return Pass{}, err
	}
	defer done()
	return e.pass(ctx)
}

// Check looks at the wallet if it is time to, like [Engine.Reconcile], and then
// reads the attempt from the database, like [Engine.Lookup]. It is what a page
// that waits for a payment polls in an application with no [Engine.Run]. A
// failed look at the wallet is logged, and the database's answer returned.
func (e *Engine) Check(ctx context.Context, reference, paymentHash string) (Lookup, error) {
	if _, err := e.Reconcile(ctx); err != nil && errors.Is(err, ErrClosed) {
		return Lookup{}, err
	}
	return e.Lookup(ctx, reference, paymentHash)
}

func (e *Engine) pass(ctx context.Context) (Pass, error) {
	pass, err := e.scan(ctx)
	if err != nil {
		e.log.WarnContext(ctx, "openreceive: payment.reconcile.failed: it will be tried again", "error", redacted(err))
	}
	return pass, err
}

func (e *Engine) scan(ctx context.Context) (Pass, error) {
	now := e.now()
	e.requeueOnce(ctx, now)
	idle := Pass{Outcome: PassIdle}
	waiting, _, err := e.store.Pending(ctx, nil)
	if err != nil {
		return Pass{}, storageError(err)
	}
	if len(waiting) == 0 {
		return idle, nil
	}
	// Ask nothing of the gate for a wallet that cannot be asked.
	if err := e.wallet.ensure(ctx); err != nil {
		return Pass{}, err
	}
	interval := payments.Interval(waiting, now, int64(e.options.MinReconcileInterval/time.Second))
	token, scheduler, claimed, err := e.store.ClaimGate(ctx, now, interval, payments.LeaseSeconds)
	if err != nil {
		return Pass{}, storageError(err)
	}
	if !claimed {
		return Pass{Outcome: PassBusy}, nil
	}
	if len(scheduler.Windows) < payments.MaxWindows {
		candidates, last, err := e.store.Pending(ctx, scheduler.Cursor)
		if err == nil && len(candidates) == 0 {
			scheduler.Cursor = nil
			candidates, last, err = e.store.Pending(ctx, nil)
		}
		if err != nil {
			return Pass{}, storageError(err)
		}
		scheduler.Admit(candidates, last, now)
	}
	window := scheduler.Next()
	// Save the queue without this window before asking the wallet. A window that
	// always fails then cannot keep the others waiting: its attempts are still
	// pending and come round again.
	save := func(release bool) (bool, error) {
		saving, cancel := context.WithTimeout(context.WithoutCancel(ctx), savingTime)
		defer cancel()
		held, err := e.store.Checkpoint(saving, token, scheduler, e.now(), release)
		if err != nil {
			return false, storageError(err)
		}
		return held, nil
	}
	if held, err := save(window == nil); err != nil {
		return Pass{}, err
	} else if window == nil {
		return idle, nil
	} else if !held {
		return Pass{Outcome: PassBusy}, nil
	}

	var result Pass
	tried := map[string]bool{}
	deliver := func(check payments.Check) bool {
		if tried[check.PaymentHash] {
			return false // the wallet listed it twice, and the first try failed
		}
		tried[check.PaymentHash] = true
		// A pass that lost the gate, because it was suspended for example, stops
		// here. Settling twice is impossible either way; this keeps two passes
		// from doing the same work.
		if held, err := save(false); err != nil || !held {
			return false
		}
		return e.record(ctx, check, &result)
	}
	scanning, cancel := context.WithTimeout(ctx, payments.ScanSeconds*time.Second)
	list, closeHistory := e.wallet.port.history()
	slice, err := payments.ScanSlice(scanning, list, window, e.now, deliver)
	closeHistory()
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			// The caller gave up. Hand the window on and let the next pass begin.
			scheduler.Windows = append([]payments.Window{*window}, scheduler.Windows...)
			_, _ = save(true)
		}
		return result, walletError(err)
	}
	held, err := save(false)
	if err != nil {
		return result, err
	}
	expires := map[string]int64{}
	for _, target := range window.Attempts {
		expires[target.PaymentHash] = target.ExpiresAt
	}
	for _, check := range slice.Checks {
		switch {
		case check.Status == payments.Settled && !check.Delivered:
			// It was read when the time was up and not handed over yet.
			if tried[check.PaymentHash] || !held || !e.record(ctx, check, &result) {
				continue
			}
			window.Observations[check.PaymentHash] = payments.Observation{Status: payments.Settled, TransactionState: check.State}
		case check.Status != payments.Settled:
			if !held {
				continue
			}
			if err := e.closeAttempt(ctx, check, expires[check.PaymentHash]); err != nil {
				// It stays pending and comes round again. One that fails must not
				// keep the others open.
				e.log.WarnContext(ctx, "openreceive: an unpaid attempt could not be closed; it will be tried again",
					"payment_hash", check.PaymentHash, "error", redacted(err))
				continue
			}
		}
		result.Checks = append(result.Checks, checkOf(check))
	}
	result.Checked, result.Outcome = len(result.Checks), PassCompleted
	if !slice.Complete {
		result.Outcome = PassPartial
		if !slice.Stalled {
			scheduler.Return(*window, now)
		}
	}
	if _, err := save(true); err != nil {
		return result, err
	}
	e.logPass(ctx, result, window)
	return result, nil
}

func checkOf(check payments.Check) Check {
	read := Check{PaymentHash: check.PaymentHash, Status: Status(check.Status), ObservedAt: instant(check.ObservedAt), Transaction: publicTransaction(check.Transaction)}
	if check.Status == payments.Settled {
		at, source := paidAt(check)
		read.PaidAt, read.PaidAtSource = instant(at), source
	}
	return read
}

// paidAt is when the wallet says it was paid, or when that was first seen.
func paidAt(check payments.Check) (at int64, source string) {
	if check.Transaction != nil && check.Transaction.SettledAt > 0 {
		return check.Transaction.SettledAt, paidAtSettled
	}
	return check.ObservedAt, paidAtSeen
}

// record settles one payment of a pass. One that fails does not stop the others.
func (e *Engine) record(ctx context.Context, check payments.Check, result *Pass) bool {
	settled, err := e.settle(ctx, check)
	if err != nil {
		result.Failures = append(result.Failures, SettlementFailure{PaymentHash: check.PaymentHash, Err: err})
		e.log.ErrorContext(ctx, "openreceive: a payment arrived and could not be recorded; it will be tried again",
			"payment_hash", check.PaymentHash, "error", redacted(err))
		return false
	}
	if settled.now {
		result.Settled++
	}
	return settled.ever
}

type settlement struct {
	now  bool // this call recorded it
	ever bool // it is recorded
}

// settle records a payment the wallet proved, once, and runs OnPaid with it in
// one transaction when it is the first for its order. Every way of finding a
// payment ends here.
func (e *Engine) settle(ctx context.Context, check payments.Check) (settlement, error) {
	at, source := paidAt(check)
	settling, cancel := context.WithTimeout(ctx, settleTime)
	defer cancel()
	outcome, err := e.store.Settle(settling, check.PaymentHash, at, func(ctx context.Context, tx storage.Tx, record payments.Record) error {
		return e.fulfill(ctx, tx, paidAttempt(record, source))
	})
	if err != nil {
		var refused *hookRefusal
		if errors.As(err, &refused) {
			return settlement{}, retryableOutage("The payment arrived, and the application could not record its delivery yet.", nil, refused.cause)
		}
		return settlement{}, storageError(err)
	}
	if outcome.First && e.options.AfterPaid != nil {
		e.afterPaid(ctx, paidAttempt(outcome.Record, source))
	}
	return settlement{now: outcome.Record.PaymentHash != "", ever: outcome.Settled}, nil
}

func paidAttempt(record payments.Record, source string) Attempt {
	paid := attemptOf(record)
	paid.PaidAtSource = source
	return paid
}

// fulfill runs OnPaid. A panic in it counts as an error: it rolls this order
// back and must not stop every other order from being paid.
func (e *Engine) fulfill(ctx context.Context, tx Tx, paid Attempt) (err error) {
	defer func() {
		if crash := recover(); crash != nil {
			e.log.ErrorContext(ctx, "openreceive: OnPaid panicked, and the payment was rolled back", "payment_hash", paid.PaymentHash,
				"panic", redact.Line(fmt.Sprint(crash)), "stack", string(debug.Stack()))
			err = &hookRefusal{errors.New("OnPaid panicked")}
		}
	}()
	if err := e.options.OnPaid(ctx, tx, paid); err != nil {
		return &hookRefusal{err}
	}
	return nil
}

func (e *Engine) afterPaid(ctx context.Context, paid Attempt) {
	defer func() {
		if crash := recover(); crash != nil {
			e.log.ErrorContext(ctx, "openreceive: AfterPaid panicked; the payment stays recorded", "payment_hash", paid.PaymentHash,
				"panic", redact.Line(fmt.Sprint(crash)), "stack", string(debug.Stack()))
		}
	}()
	e.options.AfterPaid(context.WithoutCancel(ctx), paid)
}

// closeAttempt ends an attempt the wallet says was not paid, if it is time to.
func (e *Engine) closeAttempt(ctx context.Context, check payments.Check, expiresAt int64) error {
	status, reason := payments.Transition(expiresAt, check.Status, check.State, check.ObservedAt)
	if status == "" {
		return nil
	}
	if err := e.store.Close(ctx, check.PaymentHash, status, reason, check.ObservedAt); err != nil {
		return storageError(err)
	}
	return nil
}

// requeueOnce looks again at attempts an older release closed too early, once
// for each database. A failure is tried again a minute later and stops nothing.
func (e *Engine) requeueOnce(ctx context.Context, now int64) {
	e.repair.mu.Lock()
	defer e.repair.mu.Unlock()
	if e.repair.done || now < e.repair.retryAt {
		return
	}
	requeued, err := e.store.RequeueAbsent(ctx, now)
	if err != nil {
		e.repair.retryAt = now + repairRetry
		e.log.WarnContext(ctx, "openreceive: attempts closed as not found could not be queued again; it will be tried again", "error", redacted(err))
		return
	}
	e.repair.done = true
	if requeued > 0 {
		e.log.InfoContext(ctx, fmt.Sprintf("openreceive: payment.reconcile.requeued: %d attempts closed as not found are checked against the wallet again", requeued))
	}
}

func (e *Engine) logPass(ctx context.Context, result Pass, window *payments.Window) {
	until := "unbounded"
	if window.Until != nil {
		until = fmt.Sprint(*window.Until)
	}
	e.log.InfoContext(ctx, "openreceive: payment.reconcile.completed", "outcome", string(result.Outcome), "attempts", len(window.Attempts),
		"checked", result.Checked, "settled", result.Settled, "failed", len(result.Failures), "from", window.From, "until", until)
}

// redacted is an error for the log: what a payer reads, and what is behind it.
func redacted(err error) string {
	var known *Error
	if errors.As(err, &known) && known.detail != "" {
		return strings.TrimSuffix(known.Message, ".") + ": " + known.detail
	}
	return redact.Line(err.Error())
}
