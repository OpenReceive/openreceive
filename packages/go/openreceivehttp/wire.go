package openreceivehttp

import (
	"strings"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
)

// The types in this file are the wire. Each field is named here, so nothing an
// attempt also holds can reach a payer by accident.

type wireFiat struct {
	Currency string `json:"currency"`
	Value    string `json:"value"`
}

type wireQuote struct {
	Fiat        wireFiat `json:"fiat"`
	BTCPrice    string   `json:"btc_fiat_price"`
	AmountSats  int64    `json:"amount_sats"`
	AmountMsats int64    `json:"amount_msats"`
	Source      string   `json:"source"`
	AsOf        int64    `json:"as_of"`
	ExpiresAt   int64    `json:"expires_at"`
}

func quoteOnWire(quote *openreceive.Quote) *wireQuote {
	if quote == nil || quote.Currency == "" {
		return nil
	}
	source := quote.Source
	switch source {
	case "static_mock", "primary", "fallback":
	default:
		// The contract knows no other names. An application's own price source is
		// its first choice.
		source = "primary"
	}
	return &wireQuote{
		Fiat: wireFiat{quote.Currency, quote.Value}, BTCPrice: quote.BTCPrice,
		AmountSats: quote.AmountMsats / 1000, AmountMsats: quote.AmountMsats, Source: source,
		AsOf: quote.AsOf.Unix(), ExpiresAt: quote.ExpiresAt.Unix(),
	}
}

type wireCheckout struct {
	Reference   string     `json:"reference"`
	PaymentHash string     `json:"payment_hash"`
	Bolt11      string     `json:"bolt11"`
	AmountMsats int64      `json:"amount_msats"`
	CreatedAt   int64      `json:"created_at"`
	ExpiresAt   int64      `json:"expires_at"`
	FiatQuote   *wireQuote `json:"fiat_quote"`
}

func checkoutOnWire(attempt openreceive.Attempt) wireCheckout {
	return wireCheckout{
		Reference: attempt.Reference, PaymentHash: attempt.PaymentHash, Bolt11: attempt.Bolt11, AmountMsats: attempt.AmountMsats,
		CreatedAt: attempt.CreatedAt.Unix(), ExpiresAt: attempt.InvoiceExpiresAt.Unix(), FiatQuote: quoteOnWire(attempt.Quote),
	}
}

type wirePaid struct {
	PaymentHash string `json:"payment_hash"`
	Rail        string `json:"rail"`
	Bolt11      string `json:"bolt11,omitempty"`
	PaidAt      int64  `json:"paid_at,omitempty"`
}

func paidOnWire(attempt *openreceive.Attempt) *wirePaid {
	if attempt == nil {
		return nil
	}
	paid := &wirePaid{PaymentHash: attempt.PaymentHash, Rail: "swap", PaidAt: unix(attempt.PaidAt)}
	if attempt.PayInAsset == "" {
		paid.Rail, paid.Bolt11 = "lightning", attempt.Bolt11
	}
	return paid
}

type wireMethod struct {
	Asset            string `json:"pay_in_asset"`
	Label            string `json:"label"`
	Network          string `json:"network_label"`
	Provider         string `json:"provider"`
	Available        bool   `json:"available"`
	Reason           string `json:"unavailable_reason,omitempty"`
	Message          string `json:"unavailable_message,omitempty"`
	MinimumPayAmount string `json:"minimum_pay_amount,omitempty"`
	MaximumPayAmount string `json:"maximum_pay_amount,omitempty"`
	MinimumMsats     int64  `json:"minimum_invoice_amount_msats,omitempty"`
	MaximumMsats     int64  `json:"maximum_invoice_amount_msats,omitempty"`
}

func methodsOnWire(methods []openreceive.PaymentMethod) []wireMethod {
	listed := make([]wireMethod, len(methods)) // an empty list and never null
	for i, method := range methods {
		listed[i] = wireMethod(method)
	}
	return listed
}

type wirePrepared struct {
	Reference          string       `json:"reference"`
	AmountMsats        int64        `json:"amount_msats"`
	Description        string       `json:"description,omitempty"`
	FiatQuote          *wireQuote   `json:"fiat_quote"`
	PaymentMethods     []wireMethod `json:"payment_methods"`
	Paid               *wirePaid    `json:"paid,omitempty"`
	PendingPaymentHash string       `json:"pending_payment_hash,omitempty"`
}

type wireCreated struct {
	Checkout       wireCheckout `json:"checkout"`
	Description    string       `json:"description,omitempty"`
	PaymentMethods []wireMethod `json:"payment_methods"`
}

type wireTransaction struct {
	PaymentHash   string `json:"payment_hash,omitempty"`
	State         string `json:"transaction_state,omitempty"`
	AmountMsats   int64  `json:"amount_msats,omitempty"`
	FeesPaidMsats int64  `json:"fees_paid_msats,omitempty"`
	CreatedAt     int64  `json:"created_at,omitempty"`
	SettledAt     int64  `json:"settled_at,omitempty"`
	ExpiresAt     int64  `json:"expires_at,omitempty"`
}

type wireDetails struct {
	Transaction  *wireTransaction `json:"transaction,omitempty"`
	ObservedAt   int64            `json:"observed_at"`
	PaidAtSource string           `json:"paid_at_source,omitempty"`
}

type wireChecked struct {
	PaymentHash    string       `json:"payment_hash"`
	Status         string       `json:"status"`
	PaidAt         int64        `json:"paid_at,omitempty"`
	Details        *wireDetails `json:"details,omitempty"`
	Paid           *wirePaid    `json:"paid,omitempty"`
	PaymentMethods []wireMethod `json:"payment_methods"`
}

// checkedOnWire answers from the database, and from this request's own look at
// the wallet where that saw the attempt.
func checkedOnWire(found openreceive.Lookup, pass openreceive.Pass) wireChecked {
	answer := wireChecked{
		PaymentHash: found.PaymentHash, Status: string(found.Status), PaidAt: unix(found.PaidAt), Paid: paidOnWire(found.PaidBy),
	}
	for _, check := range pass.Checks {
		// "Not found" is no answer: some wallets leave an unpaid invoice out.
		if check.PaymentHash != found.PaymentHash || check.Status == openreceive.NotFound {
			continue
		}
		// The look is older than the database's answer. A payment recorded since,
		// by another process or the worker, is never taken back.
		if found.Status == openreceive.Settled && check.Status != openreceive.Settled {
			continue
		}
		answer.Status, answer.PaidAt = string(check.Status), unix(check.PaidAt)
		if row := check.Transaction; row != nil {
			answer.Details = &wireDetails{
				Transaction: &wireTransaction{
					PaymentHash: row.PaymentHash, State: row.State, AmountMsats: row.AmountMsats, FeesPaidMsats: row.FeesPaidMsats,
					CreatedAt: unix(row.CreatedAt), SettledAt: unix(row.SettledAt), ExpiresAt: unix(row.ExpiresAt),
				},
				ObservedAt: unix(check.ObservedAt), PaidAtSource: check.PaidAtSource,
			}
		}
	}
	if answer.Status == string(openreceive.Attention) {
		// That is for an operator. To a payer it is still on its way.
		answer.Status = string(openreceive.Pending)
	}
	return answer
}

type wireSwapQuote struct {
	Provider           string `json:"provider"`
	Asset              string `json:"pay_asset"`
	Available          bool   `json:"available"`
	PayAmount          string `json:"pay_amount,omitempty"`
	MinimumPayAmount   string `json:"minimum_pay_amount,omitempty"`
	MaximumPayAmount   string `json:"maximum_pay_amount,omitempty"`
	MinimumMsats       int64  `json:"minimum_invoice_amount_msats,omitempty"`
	MaximumMsats       int64  `json:"maximum_invoice_amount_msats,omitempty"`
	UnavailableReason  string `json:"unavailable_reason,omitempty"`
	UnavailableMessage string `json:"unavailable_message,omitempty"`
}

func swapQuoteOnWire(quote openreceive.SwapQuote) wireSwapQuote {
	return wireSwapQuote{
		Provider: quote.Provider, Asset: quote.Asset, Available: quote.Available, PayAmount: quote.PayAmount,
		MinimumPayAmount: quote.MinimumPayAmount, MaximumPayAmount: quote.MaximumPayAmount,
		MinimumMsats: quote.MinimumMsats, MaximumMsats: quote.MaximumMsats,
		UnavailableReason: quote.Reason, UnavailableMessage: quote.Message,
	}
}

type wireFee struct {
	Currency   string `json:"currency"`
	PayInFiat  string `json:"pay_in_fiat"`
	PayoutFiat string `json:"payout_fiat"`
}

type wireSwap struct {
	PaymentHash           string        `json:"payment_hash"`
	Reference             string        `json:"reference"`
	Provider              string        `json:"provider"`
	Asset                 string        `json:"pay_in_asset"`
	DepositAddress        string        `json:"deposit_address"`
	DepositMemo           string        `json:"deposit_memo,omitempty"`
	DepositAmount         string        `json:"deposit_amount"`
	ProviderState         string        `json:"provider_state"`
	ProviderExpiresAt     int64         `json:"provider_expires_at"`
	DepositTxID           string        `json:"deposit_tx_id,omitempty"`
	PayoutTxID            string        `json:"payout_tx_id,omitempty"`
	RefundTxID            string        `json:"refund_tx_id,omitempty"`
	RefundReason          string        `json:"refund_reason,omitempty"`
	RefundAmount          string        `json:"refund_amount,omitempty"`
	Attention             bool          `json:"attention,omitempty"`
	AttentionReason       string        `json:"attention_reason,omitempty"`
	DepositReceivedAmount string        `json:"deposit_received_amount,omitempty"`
	EmergencyRepeat       *bool         `json:"emergency_repeat,omitempty"`
	ProviderOrderID       string        `json:"provider_order_id,omitempty"`
	Fee                   *wireFee      `json:"fee,omitempty"`
	Checkout              *wireCheckout `json:"checkout,omitempty"`
}

func swapOnWire(swap openreceive.Swap) wireSwap {
	return wireSwap{
		PaymentHash: swap.PaymentHash, Reference: swap.Reference, Provider: swap.Provider, Asset: swap.PayInAsset,
		DepositAddress: swap.DepositAddress, DepositMemo: swap.DepositMemo, DepositAmount: swap.DepositAmount,
		ProviderState: swap.ProviderState, ProviderExpiresAt: unix(swap.DepositExpiresAt),
		DepositTxID: swap.DepositTxID, PayoutTxID: swap.PayoutTxID, RefundTxID: swap.RefundTxID,
		RefundReason: swap.RefundReason, RefundAmount: swap.RefundAmount, Attention: swap.Attention, AttentionReason: swap.AttentionReason,
		DepositReceivedAmount: swap.DepositReceivedAmount, EmergencyRepeat: swap.EmergencyRepeat, ProviderOrderID: swap.ProviderOrderID,
		Fee: (*wireFee)(swap.Fee),
	}
}

type wireSwapCreated struct {
	Swap wireSwap `json:"swap"`
}

type wireRates struct {
	Bitcoin map[string]string `json:"bitcoin"`
}

func ratesOnWire(rates map[string]string) wireRates {
	listed := make(map[string]string, len(rates))
	for currency, price := range rates {
		listed[strings.ToLower(currency)] = price
	}
	return wireRates{listed}
}

type wireError struct {
	Code      openreceive.ErrorCode `json:"code"`
	Message   string                `json:"message"`
	RequestID string                `json:"request_id"`
	Retryable bool                  `json:"retryable,omitempty"`
}

func unix(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}
