package openreceive

import (
	"context"
	"time"
)

// PaymentMethod is one asset a payer can send instead of Lightning, and whether
// it works for the amount that was asked about.
type PaymentMethod struct {
	// Asset is the id that goes into a [SwapRequest], such as USDT_TRON.
	Asset string
	// Label and Network are for people: "USDT" on "Tron".
	Label   string
	Network string
	// Provider is empty when no provider offers the asset.
	Provider  string
	Available bool
	// Reason is a stable code for why the asset is not available, such as
	// amount_too_small or provider_unreachable, and Message says it in words.
	Reason  string
	Message string
	// MinimumPayAmount and MaximumPayAmount are in the asset, as decimals.
	MinimumPayAmount string
	MaximumPayAmount string
	// MinimumMsats and MaximumMsats are the same limits as the amount of the
	// Lightning invoice. Zero means that the provider gave none.
	MinimumMsats int64
	MaximumMsats int64
}

// SwapQuote says what a payer would send, about. The amount to send is fixed
// only when a [Swap] is made.
type SwapQuote struct {
	PaymentMethod
	PayAmount string
	// AmountMsats is what the merchant's wallet would receive.
	AmountMsats int64
}

// SwapRequest asks for an address a payer can send another asset to.
type SwapRequest struct {
	// Asset is the id of a [PaymentMethod].
	Asset string
	LightningRequest
}

// Swap is one attempt that a provider pays for: the payer sends an asset to the
// provider, and the provider pays a Lightning invoice in the merchant's wallet.
//
// The order is paid when the attempt's Status is [Settled], and never because
// ProviderState says "completed".
type Swap struct {
	Attempt
	Reused   bool
	Provider string
	// ProviderOrderID is what the provider's support asks for.
	ProviderOrderID string
	// DepositAddress, DepositMemo, DepositAmount and DepositExpiresAt are what the
	// payer needs: send exactly this amount to this address, with the memo if
	// there is one, before that time. DepositAmount is the only amount to show.
	DepositAddress   string
	DepositMemo      string
	DepositAmount    string
	DepositExpiresAt time.Time
	// ProviderState is what the provider said last: awaiting_deposit, confirming,
	// exchanging, paying_invoice, completed, expired, refund_required,
	// refund_pending, refunded, attention or failed.
	ProviderState   string
	Attention       bool
	AttentionReason string
	DepositTxID     string
	PayoutTxID      string
	RefundTxID      string
	// RefundReason is underpaid, overpaid, late_deposit, underpaid_and_late or
	// overpaid_and_late.
	RefundReason          string
	RefundAmount          string
	DepositReceivedAmount string
	// Fee explains why a payer sends more than the price. It is a valuation and
	// not an amount to send.
	Fee *SwapFee
	// EmergencyRepeat reports that the provider let the payer choose again.
	EmergencyRepeat *bool
}

// SwapFee is how the provider values both sides of a swap.
type SwapFee struct {
	Currency   string
	PayInFiat  string
	PayoutFiat string
}

// SwapProvider converts what a payer sends into a Lightning payment. The Engine
// has one built in for Lightning Swap Connect codes, so an application
// implements this only for another kind of provider, or to use the scripted one
// in the testkit package.
//
// A call that failed returns a [*SwapProviderError]. Any other error counts as
// [SwapUnreachable]. Methods are called at the same time from many goroutines.
type SwapProvider interface {
	// Name is a short id: lowercase letters, digits, - and _. It is saved with
	// each order, so it has to stay the same.
	Name() string
	// Assets lists what the provider takes now, with its limits.
	Assets(ctx context.Context) ([]SwapAsset, error)
	// Quote estimates what a payer has to send for an invoice.
	Quote(ctx context.Context, asset string, amountMsats int64) (SwapEstimate, error)
	// CreateOrder opens an order that pays the invoice.
	CreateOrder(ctx context.Context, asset, bolt11 string, amountMsats int64) (SwapOrder, error)
	// OrderStatus returns the order as the provider sees it now.
	OrderStatus(ctx context.Context, order SwapOrder) (SwapOrder, error)
	// Refund asks for the deposit back, to an address the payer chose.
	Refund(ctx context.Context, order SwapOrder, address string) error
	// InvoiceExpiry is how long the invoice has to live for a swap to finish.
	InvoiceExpiry() time.Duration
}

// SwapAsset is what a provider says about one asset. Limits are optional.
type SwapAsset struct {
	Asset            string
	Unavailable      string // a reason code, or empty when it can be used
	MinimumPayAmount string
	MaximumPayAmount string
	MinimumMsats     int64
	MaximumMsats     int64
}

// SwapEstimate is a provider's answer to a quote.
type SwapEstimate struct {
	SwapAsset
	PayAmount string
}

// SwapOrder is a provider's order. Token recovers it, so a SwapOrder is
// server-only: the Engine keeps it in the database and never sends it to a
// payer. Its fields mean the same as those of [Swap].
type SwapOrder struct {
	Provider              string
	ID                    string
	Token                 string
	Asset                 string
	DepositAddress        string
	DepositMemo           string
	DepositAmount         string
	ExpiresAt             time.Time
	State                 string
	Attention             bool
	AttentionReason       string
	DepositTxID           string
	PayoutTxID            string
	RefundTxID            string
	RefundReason          string
	RefundAmount          string
	DepositReceivedAmount string
	EmergencyRepeat       *bool
	Fee                   *SwapFee
}

// String names the order without its token.
func (o SwapOrder) String() string { return "openreceive.SwapOrder{" + o.Provider + " " + o.ID + "}" }

// GoString names the order without its token.
func (o SwapOrder) GoString() string { return o.String() }

// SwapFailure says how a provider call failed.
type SwapFailure string

// The kinds of failure.
const (
	SwapRefused     SwapFailure = "refused"      // the provider said no
	SwapRateLimited SwapFailure = "rate_limited" // too many calls; try later
	SwapUnreachable SwapFailure = "unreachable"  // no usable answer
)

// SwapProviderError is a failed provider call. Message is for the operator.
type SwapProviderError struct {
	Kind       SwapFailure
	Message    string
	RetryAfter time.Duration

	local bool // this process stopped the call, and the provider was not asked
}

func (e *SwapProviderError) Error() string { return string(e.Kind) + ": " + e.Message }
