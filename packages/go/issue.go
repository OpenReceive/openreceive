package openreceive

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/OpenReceive/openreceive/packages/go/internal/clientip"
	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/money"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/passctx"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
)

const (
	maxReference = 200

	invoiceSeconds  = 600
	expiryTolerance = 60

	// earlierSeconds is how long after it expired an order's earlier invoice is
	// still checked before a new one is made. A payment lands before that: this
	// only covers a scan that has not caught up.
	earlierSeconds = 600

	lightningLease = 20 * time.Second
	claimPoll      = 100 * time.Millisecond
	claimWait      = 25 * time.Second
	saveTime       = 30 * time.Second
)

// LightningRequest asks for an invoice for one order.
type LightningRequest struct {
	// Reference is the application's own id for the order, up to 200 characters.
	// One reference is one order: once it is paid it takes no new invoice.
	Reference string
	// Amount is the order's price, from the application's own records. Never
	// take it from the payer.
	Amount Amount
	// Description is what the payer's wallet shows next to the amount.
	Description string
	// DescriptionHash commits to a longer text instead. Set one of the two.
	DescriptionHash string
	// Metadata is kept by the wallet beside the invoice. The reference is added
	// to it. It must be plain JSON, up to 3,900 bytes.
	Metadata map[string]any
	// ClientIP is the payer's address, for Options.MintLimit.
	ClientIP string
	// BeforeMint, when set, runs before the wallet is asked for a new invoice
	// and can refuse it. It does not run when an unpaid invoice is reused.
	BeforeMint func(ctx context.Context) error
	// ReuseAtOldAmount returns an unpaid invoice of the order even when it was
	// made for another price. Without it that is [ErrAmountChanged].
	ReuseAtOldAmount bool
}

// IssueLightning returns an invoice for an order, and saves it before returning
// it. Asking again returns the same invoice until it is about to expire, also
// from another process at the same moment: an order has one unpaid Lightning
// invoice at a time.
//
// It refuses with [ErrAlreadyPaid] once the order is paid. Before it replaces an
// expired invoice it asks the wallet about that one, so that an order paid a
// moment ago is not charged twice.
func (e *Engine) IssueLightning(ctx context.Context, request LightningRequest) (Checkout, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return Checkout{}, err
	}
	defer done()
	record, reused, err := e.issue(ctx, issuing{
		reference: request.Reference, amount: request.Amount, anyAmount: request.ReuseAtOldAmount,
		clientIP: request.ClientIP, beforeMint: request.BeforeMint, lease: lightningLease,
		mint: func(ctx context.Context) (storage.Insert, error) {
			checkout, err := e.invoice(ctx, request, 0)
			return storage.Insert{Checkout: checkout}, err
		},
	})
	if err != nil {
		return Checkout{}, err
	}
	return checkoutOf(record, reused), nil
}

func checkoutOf(record payments.Record, reused bool) Checkout {
	return Checkout{Attempt: attemptOf(record), Bolt11: record.Checkout.Bolt11, Reused: reused}
}

// issuing is one request for a new attempt, on Lightning or through a swap.
type issuing struct {
	reference  string
	rail       string
	amount     Amount
	anyAmount  bool
	clientIP   string
	beforeMint func(context.Context) error
	lease      time.Duration
	mint       func(context.Context) (storage.Insert, error)
}

func (e *Engine) issue(ctx context.Context, request issuing) (record payments.Record, reused bool, err error) {
	fail := func(err error) (payments.Record, bool, error) { return payments.Record{}, false, err }
	if err := checkReference(request.reference); err != nil {
		return fail(err)
	}
	if err := request.amount.Validate(); err != nil {
		return fail(err)
	}
	if live, err := e.reusable(ctx, request); err != nil || live != nil {
		return found(live, err)
	}
	if err := e.allowMint(ctx, request.clientIP); err != nil {
		return fail(err)
	}
	if request.beforeMint != nil {
		if err := request.beforeMint(ctx); err != nil {
			return fail(AsError(err))
		}
	}
	release, err := e.claim(ctx, request)
	if err != nil {
		return fail(err)
	}
	defer release()
	// Whoever had the claim before may have made the invoice.
	if live, err := e.reusable(ctx, request); err != nil || live != nil {
		return found(live, err)
	}
	if err := e.confirmEarlier(ctx, request.reference); err != nil {
		return fail(err)
	}
	insert, err := request.mint(ctx)
	if err != nil {
		return fail(err)
	}
	insert.ClientIP = clientip.Bucket(request.clientIP)
	// The wallet has made the invoice. Save it even if the caller has gone, so
	// that the next request finds it.
	saving, cancel := context.WithTimeout(context.WithoutCancel(ctx), saveTime)
	defer cancel()
	record, err = e.store.Commit(saving, insert, e.issued)
	var live *storage.LiveError
	var refused *hookRefusal
	switch {
	case err == nil && record.Status == payments.Pending:
		return record, false, nil
	case err == nil, errors.Is(err, storage.ErrHashTaken):
		return fail(brokenContract("Wallet violated the receive-checkout contract.").because(errors.New("the wallet returned the payment hash of an earlier invoice")))
	case errors.As(err, &live):
		// Another process was faster. Both invoices are for this order, and only
		// the saved one is ever shown.
		if err := request.accepts(live.Winner); err != nil {
			return fail(err)
		}
		return live.Winner, true, nil
	case errors.Is(err, storage.ErrPaid):
		return fail(alreadyPaid())
	case errors.As(err, &refused):
		var chosen *Error
		if errors.As(refused.cause, &chosen) {
			return fail(chosen)
		}
		return fail(newError(CodeConflict, "The host did not accept this payment attempt; payer instructions were withheld.", nil).because(refused.cause))
	default:
		return fail(retryableOutage(storageWithheld, ErrStorage, err))
	}
}

func found(live *payments.Record, err error) (payments.Record, bool, error) {
	if live == nil {
		return payments.Record{}, false, err
	}
	return *live, true, err
}

func checkReference(reference string) error {
	switch {
	case strings.TrimSpace(reference) == "":
		return newError(CodeInvalidRequest, "reference is required.", nil)
	case utf8.RuneCountInString(reference) > maxReference:
		return newError(CodeInvalidRequest, fmt.Sprintf("reference must be %d characters or fewer.", maxReference), nil)
	case !utf8.ValidString(reference) || strings.ContainsRune(reference, 0):
		return newError(CodeInvalidRequest, "reference must be plain text.", nil)
	}
	return nil
}

func alreadyPaid() *Error {
	return newError(CodeConflict, "This reference is already paid.", ErrAlreadyPaid)
}

// reusable finds the unpaid attempt that this request can have again.
func (e *Engine) reusable(ctx context.Context, request issuing) (*payments.Record, error) {
	records, err := e.store.Attempts(ctx, request.reference)
	if err != nil {
		return nil, storageError(err)
	}
	if payments.Paid(records) != nil {
		return nil, alreadyPaid()
	}
	now := e.now()
	live := payments.LiveOn(records, request.rail, now)
	if len(live) > 1 {
		return nil, newError(CodeConflict, "This reference has multiple unpaid checkouts in progress for this payment method; wait for them to expire before creating another.", nil)
	}
	if len(live) == 0 || !live[0].Reusable(now) {
		return nil, nil
	}
	if err := request.accepts(live[0]); err != nil {
		return nil, err
	}
	return &live[0], nil
}

func (r issuing) accepts(live payments.Record) error {
	if r.anyAmount || inSats(r.amount).Equal(originalAmount(live.Checkout)) {
		return nil
	}
	return newError(CodeConflict, "An unpaid checkout for another amount is already in progress for this reference.", ErrAmountChanged)
}

// inSats rewrites a price in BTC, SAT or SATS the way it is stored.
func inSats(amount Amount) Amount {
	if currency, value, fiat := amount.Fiat(); fiat && money.IsBitcoinUnit(currency) {
		if msats, err := money.BitcoinToMsats(currency, value); err == nil {
			return Sats(msats / money.MsatsPerSat)
		}
	}
	return amount
}

// claim waits until no other caller is making an invoice for this order. It
// spares the wallet second invoices; the database decides what is offered.
func (e *Engine) claim(ctx context.Context, request issuing) (release func(), err error) {
	for deadline := time.Now().Add(claimWait); ; {
		release, err := e.store.ClaimCreate(ctx, request.reference, request.rail, request.lease)
		if err != nil {
			return nil, retryableOutage(storageWithheld, ErrStorage, err)
		}
		if release != nil {
			return release, nil
		}
		if time.Now().After(deadline) {
			return nil, retryableOutage("Another checkout for this reference is still being made. Please try again in a moment.", ErrEarlierAttempt, nil)
		}
		pause := time.NewTimer(claimPoll)
		select {
		case <-pause.C:
		case <-ctx.Done():
			pause.Stop()
			return nil, storageError(ctx.Err())
		}
	}
}

// hookRefusal marks an error as the application's own, so that it is not taken
// for a database failure.
type hookRefusal struct{ cause error }

func (r *hookRefusal) Error() string { return r.cause.Error() }
func (r *hookRefusal) Unwrap() error { return r.cause }

func (e *Engine) issued(ctx context.Context, tx storage.Tx, record payments.Record) error {
	if e.options.OnIssued == nil {
		return nil
	}
	if err := e.options.OnIssued(ctx, tx, attemptOf(record)); err != nil {
		return &hookRefusal{err}
	}
	return nil
}

// confirmEarlier asks the wallet about the order's other unpaid invoices, just
// before a new one is made. Without it, a payer who has just paid and reloads
// could be given a second thing to pay. It refuses when it cannot tell.
func (e *Engine) confirmEarlier(ctx context.Context, reference string) error {
	records, err := e.store.Attempts(ctx, reference)
	if err != nil {
		return storageError(err)
	}
	now := e.now()
	var earlier []payments.Target
	for _, record := range records {
		target := record.Target()
		if record.Status == payments.Pending && target.ExpiresAt+earlierSeconds > now && !passctx.Checked(ctx, record.PaymentHash) {
			earlier = append(earlier, target)
		}
	}
	if len(earlier) == 0 {
		return nil
	}
	settled, err := e.recordNow(ctx, earlier, now)
	switch {
	case err == nil && settled:
		return alreadyPaid()
	case err != nil:
		e.log.WarnContext(ctx, "openreceive: an order's earlier attempts could not be checked, so no new one was made", "reference", reference, "error", redacted(err))
		return retryableOutage("Could not confirm this order's earlier payment attempt. Please try again in a moment.", ErrEarlierAttempt, err)
	}
	return nil
}

// recordNow reads the wallet's history about a few attempts at once, outside the
// scheduler, and stores what it says. An error means that it could not tell.
func (e *Engine) recordNow(ctx context.Context, targets []payments.Target, now int64) (settled bool, err error) {
	if err := e.wallet.ensure(ctx); err != nil {
		return false, err
	}
	scanning, cancel := context.WithTimeout(ctx, payments.ScanSeconds*time.Second)
	defer cancel()
	list, closeHistory := e.wallet.port.history()
	defer closeHistory()
	checks, err := payments.Walk(scanning, list, targets, now, payments.MaxPages)
	if err != nil {
		return false, walletError(err)
	}
	expires := map[string]int64{}
	for _, target := range targets {
		expires[target.PaymentHash] = target.ExpiresAt
	}
	var failures []error
	for _, check := range checks {
		if check.Status == payments.Settled {
			settled = true
			if _, err := e.settle(ctx, check); err != nil {
				failures = append(failures, err)
			}
		} else if err := e.closeAttempt(ctx, check, expires[check.PaymentHash]); err != nil {
			failures = append(failures, err)
		}
	}
	if err := errors.Join(failures...); err != nil {
		return settled, err
	}
	if !settled && len(checks) < len(targets) && scanning.Err() != nil {
		return false, fmt.Errorf("no answer about %d of %d attempts within %d seconds", len(targets)-len(checks), len(targets), payments.ScanSeconds)
	}
	return settled, nil
}

// invoice asks the wallet for an invoice and checks what it returned.
// requiredSeconds is how long a swap provider needs the invoice to live; without
// it the wallet may choose another expiry.
func (e *Engine) invoice(ctx context.Context, request LightningRequest, requiredSeconds int64) (payments.Checkout, error) {
	none := payments.Checkout{}
	msats, quote, err := e.prices.msats(ctx, request.Amount)
	if err != nil {
		return none, err
	}
	metadata := maps.Clone(request.Metadata)
	if metadata == nil {
		metadata = map[string]any{}
	}
	metadata["reference"] = request.Reference
	expiry := int64(invoiceSeconds)
	if requiredSeconds > 0 {
		expiry = requiredSeconds
	}
	asked := nwc.InvoiceRequest{
		AmountMsats: msats, Description: request.Description, DescriptionHash: request.DescriptionHash,
		ExpirySeconds: expiry, Metadata: metadata,
	}
	if _, err := asked.Params(); err != nil {
		message := err.Error()
		if errors.Is(err, nwc.ErrMetadataTooLarge) {
			message = fmt.Sprintf("metadata is too large: it may take %d bytes", generated.NWCMetadataMaxBytes)
		}
		return none, newError(CodeInvalidRequest, message+".", nil)
	}
	if err := e.wallet.ensure(ctx); err != nil {
		return none, err
	}
	made, err := e.wallet.port.MakeInvoice(ctx, asked)
	if err != nil {
		return none, walletError(err)
	}
	if made.AmountMsats != msats {
		// The order would settle at the invoice's amount.
		e.log.ErrorContext(ctx, "openreceive: checkout.invoice_amount.rejected: the wallet made an invoice for another amount, and it was not shown",
			"asked_msats", msats, "got_msats", made.AmountMsats)
		return none, brokenContract("Error with the backing NWC wallet: it returned an invoice for a different amount.")
	}
	checkout := payments.Checkout{
		Reference: request.Reference, PaymentHash: made.PaymentHash, Bolt11: made.Invoice, AmountMsats: msats,
		CreatedAt: made.CreatedAt, CreatedAtSource: payments.FromWallet, ExpiresAt: made.ExpiresAt, FiatQuote: quote,
	}
	if checkout.CreatedAt <= 0 {
		checkout.CreatedAt, checkout.CreatedAtSource = e.now(), payments.FromHost
	}
	wanted := checkout.CreatedAt + expiry
	if checkout.ExpiresAt <= 0 {
		checkout.ExpiresAt = wanted
	}
	if short := wanted - checkout.ExpiresAt; short > expiryTolerance || short < -expiryTolerance {
		if requiredSeconds > 0 && short > expiryTolerance {
			e.log.ErrorContext(ctx, "openreceive: checkout.invoice_expiry.rejected: the wallet does not honor the invoice expiry, which swaps need",
				"asked_seconds", expiry, "got_seconds", checkout.ExpiresAt-checkout.CreatedAt)
			return none, brokenContract("Error with the backing NWC wallet: it did not honor the requested invoice expiry.")
		}
		e.log.WarnContext(ctx, "openreceive: checkout.invoice_expiry.adjusted: the wallet chose its own invoice expiry",
			"asked_seconds", expiry, "got_seconds", checkout.ExpiresAt-checkout.CreatedAt)
	}
	return checkout, nil
}
