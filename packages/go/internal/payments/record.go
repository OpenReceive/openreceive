// Package payments holds the rules of the settlement state machine: which
// attempt a request acts on, what a wallet's answer does to one, and which part
// of the wallet's history to read next. It does no I/O of its own. The shared
// conformance vectors pin these rules for every OpenReceive engine.
package payments

import (
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/swap"
)

// The statuses an attempt can have.
const (
	Pending   = generated.PaymentStatusPending
	Settled   = generated.PaymentStatusSettled
	Expired   = generated.PaymentStatusExpired
	Failed    = generated.PaymentStatusFailed
	Attention = "attention"
	// NotFound is a scan's answer and never a stored status.
	NotFound = "not_found"
)

// The reasons this module writes beside a status.
const (
	ReasonSuperseded          = "superseded"
	ReasonDuplicateSettlement = "duplicate_settlement"
	ReasonNotFound            = "not_found_after_expiry"
	ReasonRequeued            = "requeued_for_rescan"
)

const (
	// ReuseBufferSeconds is how much life a live attempt needs to be shown to a
	// payer again.
	ReuseBufferSeconds = 60
	// GraceSeconds is how long after its expiry an invoice is still looked for.
	GraceSeconds = generated.AttemptExpiryGraceSeconds
	// FromWallet and FromHost say whose clock timed an attempt's creation.
	FromWallet = "wallet"
	FromHost   = "host"
)

// Quote is the exchange rate a price was converted with.
type Quote struct {
	Fiat struct {
		Currency string `json:"currency"`
		Value    string `json:"value"`
	} `json:"fiat"`
	BTCFiatPrice string `json:"btc_fiat_price"`
	AmountSats   int64  `json:"amount_sats"`
	AmountMsats  int64  `json:"amount_msats"`
	Source       string `json:"source"`
	AsOf         int64  `json:"as_of"`
	ExpiresAt    int64  `json:"expires_at"`
}

// Checkout is the checkout_data column: the invoice as it was issued.
type Checkout struct {
	Reference       string `json:"reference"`
	PaymentHash     string `json:"payment_hash"`
	Bolt11          string `json:"bolt11"`
	AmountMsats     int64  `json:"amount_msats"`
	CreatedAt       int64  `json:"created_at"`
	CreatedAtSource string `json:"created_at_source,omitempty"`
	ExpiresAt       int64  `json:"expires_at"`
	FiatQuote       *Quote `json:"fiat_quote"`
}

// Record is one row of the attempts table.
type Record struct {
	Reference    string
	PaymentHash  string
	Status       string
	StatusReason string
	PaidAt       int64 // 0 until settled
	ExpiresAt    int64 // a swap's deposit deadline, otherwise the invoice's
	CreatedAt    int64
	Checkout     Checkout
	Swap         *swap.Recovery
}

// Rail is what the payer pays with: "" for Lightning, otherwise a pay-in asset.
func (r Record) Rail() string { return railOf(r.Swap) }

func railOf(recovery *swap.Recovery) string {
	if recovery == nil {
		return ""
	}
	return recovery.ProviderOrder.PayInAsset
}

// Live reports whether the attempt is still offered to a payer. A superseded
// one is not, and stays pending so the scans keep covering it.
func (r Record) Live(now int64) bool {
	return r.Status == Pending && r.ExpiresAt > now && r.StatusReason != ReasonSuperseded
}

// Reusable reports whether a live attempt has enough life left to show again.
func (r Record) Reusable(now int64) bool { return r.ExpiresAt-now > ReuseBufferSeconds }

// Target is the part of a pending attempt a scan needs. ExpiresAt is the
// invoice's own expiry, never a swap's deposit deadline.
func (r Record) Target() Target {
	source := r.Checkout.CreatedAtSource
	if source == "" {
		source = FromHost
	}
	return Target{PaymentHash: r.PaymentHash, CreatedAt: r.CreatedAt, ExpiresAt: r.Checkout.ExpiresAt, CreatedAtSource: source}
}

// Paid returns the attempt that paid the reference, if one did. A later sibling
// that was paid too is not it.
func Paid(records []Record) *Record {
	var paid *Record
	for i := range records {
		if records[i].Status == Settled && (paid == nil || records[i].StatusReason != ReasonDuplicateSettlement) {
			paid = &records[i]
		}
	}
	return paid
}

// NewestPending is the unpaid attempt most likely still on a payer's screen.
// records come newest first.
func NewestPending(records []Record) *Record {
	for i := range records {
		if records[i].Status == Pending {
			return &records[i]
		}
	}
	return nil
}

// Find returns the attempt with this hash.
func Find(records []Record, paymentHash string) *Record {
	for i := range records {
		if records[i].PaymentHash == strings.ToLower(paymentHash) {
			return &records[i]
		}
	}
	return nil
}

// LiveOn lists the live attempts of one rail.
func LiveOn(records []Record, rail string, now int64) []Record {
	var live []Record
	for _, record := range records {
		if record.Live(now) && record.Rail() == rail {
			live = append(live, record)
		}
	}
	return live
}

// IsSettled is the settlement rule: a settlement time, or a settled state. A
// preimage alone proves nothing.
func IsSettled(transaction nwc.Transaction) bool {
	return transaction.SettledAt > 0 || transaction.State == nwc.StateSettled
}

// StatusOf reads one wallet row as an attempt status.
func StatusOf(transaction nwc.Transaction) string {
	switch {
	case IsSettled(transaction):
		return Settled
	case transaction.State == nwc.StateExpired:
		return Expired
	case transaction.State == nwc.StateFailed:
		return Failed
	default:
		return Pending
	}
}

// Transition is what a scan does to an attempt it did not find paid: the status
// and reason to store, or two empty strings to keep waiting.
//
// Absence closes nothing before the invoice's expiry plus the grace, and only
// as seen from the time the scan started. A pending answer needs the wallet's
// explicit word that the payment is in flight to ask for an operator's
// attention: a row without a state cannot be told from an abandoned invoice.
func Transition(expiresAt int64, status, transactionState string, observedAt int64) (newStatus, reason string) {
	switch status {
	case Failed:
		return Failed, "wallet_reported_failed"
	case Expired:
		return Expired, "wallet_reported_expired"
	case NotFound, Pending:
	default:
		return "", ""
	}
	switch {
	case observedAt < expiresAt+GraceSeconds:
		return "", ""
	case status == NotFound:
		return Expired, ReasonNotFound
	case transactionState == nwc.StatePending || transactionState == nwc.StateAccepted:
		return Attention, "unsettled_after_expiry"
	default:
		return Expired, "no_finality_after_expiry"
	}
}
