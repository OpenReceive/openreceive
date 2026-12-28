// Package rawwallet is a wallet whose history is raw NIP-47 JSON, so that the
// engine's own reader sees exactly what a real wallet would send.
package rawwallet

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
)

// Wallet answers list_transactions with whatever List returns. It makes no
// invoices.
type Wallet struct {
	List func(ctx context.Context, request nwc.HistoryRequest) (any, error)
}

// Info says that the wallet can receive.
func (Wallet) Info(context.Context) (openreceive.WalletInfo, error) {
	return openreceive.WalletInfo{Methods: []string{"make_invoice", "list_transactions"}, Encryption: []string{"nip44_v2"}}, nil
}

// MakeInvoice always fails.
func (Wallet) MakeInvoice(context.Context, openreceive.InvoiceRequest) (openreceive.Invoice, error) {
	return openreceive.Invoice{}, errors.New("this wallet only has a history")
}

// ListTransactions reads one page.
func (w Wallet) ListTransactions(ctx context.Context, query openreceive.TransactionQuery) (openreceive.TransactionPage, error) {
	request := nwc.HistoryRequest{From: Unix(query.From), Until: Unix(query.Until), Limit: query.Limit, Offset: query.Offset, Unpaid: query.Unpaid}
	answer, err := w.List(ctx, request)
	if err != nil {
		return openreceive.TransactionPage{}, err
	}
	raw, err := json.Marshal(answer)
	if err != nil {
		return openreceive.TransactionPage{}, err
	}
	page, err := nwc.ParsePage(raw)
	if err != nil {
		return openreceive.TransactionPage{}, err
	}
	public := openreceive.TransactionPage{Unreadable: page.SkippedHashes}
	for len(public.Unreadable) < page.Skipped {
		public.Unreadable = append(public.Unreadable, "")
	}
	for _, row := range page.Transactions {
		public.Transactions = append(public.Transactions, openreceive.Transaction{
			Type: row.Type, PaymentHash: row.PaymentHash, State: row.State, AmountMsats: row.AmountMsats, FeesPaidMsats: row.FeesPaidMsats,
			CreatedAt: Time(row.CreatedAt), ExpiresAt: Time(row.ExpiresAt), SettledAt: Time(row.SettledAt),
		})
	}
	return public, nil
}

// Unix is a time in seconds, 0 for the zero time.
func Unix(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}

// Time is the time of a number of seconds, the zero time for 0.
func Time(seconds int64) time.Time {
	if seconds == 0 {
		return time.Time{}
	}
	return time.Unix(seconds, 0)
}

// Hash is the payment hash the shared vectors give an id: the id in hex.
func Hash(id int64) string {
	const digits = "0123456789abcdef"
	var out strings.Builder
	for shift := 252; shift >= 0; shift -= 4 {
		if shift >= 64 {
			out.WriteByte('0')
			continue
		}
		out.WriteByte(digits[uint64(id)>>shift&0xf])
	}
	return out.String()
}
