package openreceive

import (
	"context"
	"database/sql"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
)

// Tx runs statements inside a transaction the Engine owns. It has no Commit and
// no Rollback: returning nil from the hook commits, returning an error rolls
// back. Rows a hook leaves open are closed when it returns.
//
// A hook may ignore a statement's error and go on. If that failure ended the
// whole transaction, as an interrupted write does in SQLite and a deadlock in
// MySQL, every later statement fails too and nothing is kept.
//
// It has the methods that query builders such as sqlc ask for. Prepared
// statements are the exception: PrepareContext always returns an error.
type Tx interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	PrepareContext(ctx context.Context, query string) (*sql.Stmt, error)
}

// Status is where a payment attempt is in its life.
type Status string

// The statuses. Only Settled means paid. An attempt that is Expired or Failed
// stays that way, and so does a Settled one.
const (
	Pending Status = payments.Pending
	Settled Status = payments.Settled
	Expired Status = payments.Expired
	Failed  Status = payments.Failed
	// Attention is a payment the wallet still calls in flight long after its
	// invoice expired. An operator should look at it in the wallet.
	Attention Status = payments.Attention
)

// Values of [Attempt.StatusReason] that an application may want to act on.
// Every OpenReceive engine stores the same ones, so they do not change.
const (
	// ReasonDuplicateSettlement marks a settled attempt of an order that another
	// attempt had already paid. The money arrived, OnPaid did not run for it, and
	// the payer may want it back.
	ReasonDuplicateSettlement = payments.ReasonDuplicateSettlement
	// ReasonSuperseded marks a pending attempt that a newer one replaced. It is
	// not shown to a payer again, and a payment of it still counts.
	ReasonSuperseded = payments.ReasonSuperseded
	// ReasonNotFound marks an expired attempt that the wallet's whole history
	// did not have.
	ReasonNotFound = payments.ReasonNotFound
)

// Quote is the exchange rate that turned a price into satoshis.
type Quote struct {
	Currency string
	Value    string
	// BTCPrice is the price of one bitcoin in Currency.
	BTCPrice    string
	AmountMsats int64
	// Source is "primary" or "fallback" for the built-in feeds, "static_mock"
	// for the test price, or the name a [PriceSource] gave itself.
	Source    string
	AsOf      time.Time
	ExpiresAt time.Time
}

// Attempt is one try at paying for one order: one invoice in the merchant's
// wallet. An order can have several, and at most one of them pays it.
type Attempt struct {
	// Reference is the application's own id for the order.
	Reference string
	// PaymentHash names the attempt: 64 lowercase hex characters.
	PaymentHash string
	// PayInAsset is the asset a swap provider converts, such as USDT_TRON. It is
	// empty when the payer pays the invoice itself.
	PayInAsset string
	// Bolt11 is the Lightning invoice, for a QR code or a wallet link. When
	// PayInAsset is set the swap provider pays it, and a payer should see the
	// deposit address instead. Before you show the invoice of an attempt that
	// was read back, check that it is Pending and that ExpiresAt is ahead.
	Bolt11 string
	Status Status
	// StatusReason says why an attempt has its status, where that is not plain:
	// ReasonDuplicateSettlement, ReasonSuperseded, ReasonNotFound, or a detail
	// for an operator.
	StatusReason string
	// Original is the price as the application gave it, except that a price in
	// BTC, SAT or SATS is kept in satoshis. Compare it with the order before
	// delivering, with [Amount.Equal].
	Original Amount
	// AmountMsats is what the merchant's wallet receives.
	AmountMsats int64
	// Quote is the exchange rate used, or nil for a price in satoshis.
	Quote     *Quote
	CreatedAt time.Time
	// ExpiresAt is until when the payer can pay.
	ExpiresAt time.Time
	// InvoiceExpiresAt is when the invoice itself ends. For a swap that is later
	// than ExpiresAt, so that the provider has time to pay it.
	InvoiceExpiresAt time.Time
	// PaidAt is the zero time until the attempt is settled.
	PaidAt time.Time
	// PaidAtSource is "settled_at" when the wallet said when it was paid, and
	// "observed_at" when it did not and PaidAt is when that was seen. It is only
	// known while the settlement is being recorded.
	PaidAtSource string
}

// Checkout is an invoice that is safe to show: its attempt is in the database.
type Checkout struct {
	Attempt
	// Reused reports that this is the unpaid invoice the order already had.
	Reused bool
}

// Lookup is what the database knows about one attempt and its whole order.
type Lookup struct {
	Attempt
	// Paid reports that the order is paid, by this attempt or another one.
	Paid bool
	// PaidBy is the attempt that paid the order, or nil.
	PaidBy *Attempt
}

func instant(seconds int64) time.Time {
	if seconds <= 0 {
		return time.Time{}
	}
	return time.Unix(seconds, 0).UTC()
}

func seconds(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}

func quoteOf(quote *payments.Quote) *Quote {
	if quote == nil {
		return nil
	}
	return &Quote{
		Currency: quote.Fiat.Currency, Value: quote.Fiat.Value, BTCPrice: quote.BTCFiatPrice,
		AmountMsats: quote.AmountMsats, Source: quote.Source, AsOf: instant(quote.AsOf), ExpiresAt: instant(quote.ExpiresAt),
	}
}

func originalAmount(checkout payments.Checkout) Amount {
	if quote := checkout.FiatQuote; quote != nil {
		return Fiat(quote.Fiat.Currency, quote.Fiat.Value)
	}
	return Sats(checkout.AmountMsats / 1000)
}

func attemptOf(record payments.Record) Attempt {
	return Attempt{
		Reference: record.Reference, PaymentHash: record.PaymentHash, PayInAsset: record.Rail(), Bolt11: record.Checkout.Bolt11,
		Status: Status(record.Status), StatusReason: record.StatusReason,
		Original: originalAmount(record.Checkout), AmountMsats: record.Checkout.AmountMsats, Quote: quoteOf(record.Checkout.FiatQuote),
		CreatedAt: instant(record.CreatedAt), ExpiresAt: instant(record.ExpiresAt), InvoiceExpiresAt: instant(record.Checkout.ExpiresAt), PaidAt: instant(record.PaidAt),
	}
}
