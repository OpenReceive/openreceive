// Package swap talks to Lightning Swap Connect providers: it reads what a payer
// can pay with, opens provider orders against a Lightning invoice, and follows
// and refunds them. It never decides that an order is paid.
package swap

import "errors"

// Order is one provider order. ProviderToken recovers it, so an Order is
// server-only: it lives in the attempt's swap_data column and is never sent to
// a payer whole.
type Order struct {
	Provider              string `json:"provider"`
	ProviderOrderID       string `json:"provider_order_id"`
	ProviderToken         string `json:"provider_token"`
	PayInAsset            string `json:"pay_in_asset"`
	DepositAddress        string `json:"deposit_address"`
	DepositMemo           string `json:"deposit_memo,omitempty"`
	DepositAmount         string `json:"deposit_amount"`
	ExpiresAt             int64  `json:"expires_at"`
	State                 string `json:"state"`
	DepositTxID           string `json:"deposit_tx_id,omitempty"`
	PayoutTxID            string `json:"payout_tx_id,omitempty"`
	RefundTxID            string `json:"refund_tx_id,omitempty"`
	RefundReason          string `json:"refund_reason,omitempty"`
	RefundAmount          string `json:"refund_amount,omitempty"`
	Attention             bool   `json:"attention,omitempty"`
	AttentionReason       string `json:"attention_reason,omitempty"`
	DepositReceivedAmount string `json:"deposit_received_amount,omitempty"`
	EmergencyRepeat       *bool  `json:"emergency_repeat,omitempty"`
	Fee                   *Fee   `json:"fee,omitempty"`
}

// String names the order without its token.
func (o Order) String() string { return "swap.Order{" + o.Provider + " " + o.ProviderOrderID + "}" }

// GoString names the order without its token.
func (o Order) GoString() string { return o.String() }

// Fee explains the difference between what a payer sends and the order's price,
// as the provider values both sides. It is a valuation and never an amount to
// send.
type Fee struct {
	Currency   string `json:"currency"`
	PayInFiat  string `json:"pay_in_fiat"`
	PayoutFiat string `json:"payout_fiat"`
}

// Recovery is the swap_data column: what is needed to find the provider's order
// again after a restart.
type Recovery struct {
	Version       int   `json:"version"`
	ProviderOrder Order `json:"provider_order"`
}

// RecoveryVersion is the only version of Recovery this package writes.
const RecoveryVersion = 1

// Check reports whether the recovery data can still reach a provider order.
func (r *Recovery) Check() error {
	if r == nil || r.Version != RecoveryVersion || r.ProviderOrder.Provider == "" || r.ProviderOrder.ProviderOrderID == "" {
		return errors.New("the saved swap data cannot be used")
	}
	return nil
}
