package testkit

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
)

// What the fake wallet says about itself, the same in every engine.
var (
	WalletPubkey = strings.Repeat("f", 64)
	Preimage     = strings.Repeat("1", 64)
)

const (
	// WalletRelay is an address nothing ever connects to.
	WalletRelay = "wss://relay.test.openreceive.local"

	defaultExpiry    = 600 * time.Second
	minMsats         = 1_000
	maxMsats         = 9_007_199_254_740_991
	maxMetadataBytes = 3_900
)

// ErrNoInvoice means that the wallet never made the invoice a test named.
var ErrNoInvoice = errors.New("testkit: the wallet has no such invoice")

// WalletInvoice is an invoice the fake wallet made, as a test sees it.
type WalletInvoice struct {
	openreceive.Transaction
	Bolt11      string
	Preimage    string // empty until it is settled
	Description string
	Metadata    map[string]any
}

// Step is what one read of the wallet's history says about an invoice. See
// [Wallet.Script].
type Step struct {
	// State replaces the invoice's state. Settled also sets when.
	State string
	// Absent leaves the invoice out of the answer.
	Absent bool
	// Err makes the read fail.
	Err error
}

// Wallet is a receive-only wallet in memory. It is safe for concurrent use, and
// any number of Engines can share one, as two processes share a real wallet.
//
// Its first invoice has the payment hash 000…001 and the text
// lnbcopenreceive000001. That text is not a payable invoice.
type Wallet struct {
	now func() time.Time

	mu        sync.Mutex
	info      openreceive.WalletInfo
	invoices  []*WalletInvoice // in the order they were made
	scripts   map[string][]Step
	listeners map[int]func(openreceive.Notification)
	nextID    int
	calls     map[string]int
	down      error
	failNext  map[string][]error
	pageCap   int
	onCall    func(method string)
	tamper    func(*openreceive.Invoice)
}

var _ openreceive.NotifyingWallet = (*Wallet)(nil)

// NewWallet returns an empty wallet. now is usually a [Clock]'s Now; nil is the
// real time.
func NewWallet(now func() time.Time) *Wallet {
	if now == nil {
		now = time.Now
	}
	return &Wallet{
		now: now,
		info: openreceive.WalletInfo{
			Methods: []string{"make_invoice", "list_transactions"}, Encryption: []string{"nip04"},
			Notifications: []string{"payment_received"},
		},
		scripts: map[string][]Step{}, listeners: map[int]func(openreceive.Notification){},
		calls: map[string]int{}, failNext: map[string][]error{},
	}
}

func (w *Wallet) enter(ctx context.Context, method string) error {
	w.mu.Lock()
	onCall := w.onCall
	w.calls[method]++
	err := w.down
	if queued := w.failNext[method]; len(queued) > 0 {
		err, w.failNext[method] = cmp.Or(queued[0], err), queued[1:]
	}
	w.mu.Unlock()
	if onCall != nil {
		onCall(method)
	}
	if ended := ctx.Err(); ended != nil {
		return ended
	}
	return err
}

// Info lists what the wallet can do: receive.
func (w *Wallet) Info(ctx context.Context) (openreceive.WalletInfo, error) {
	if err := w.enter(ctx, "get_info"); err != nil {
		return openreceive.WalletInfo{}, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.info, nil
}

// MakeInvoice makes the next invoice. It honors the expiry exactly.
func (w *Wallet) MakeInvoice(ctx context.Context, request openreceive.InvoiceRequest) (openreceive.Invoice, error) {
	if err := w.enter(ctx, "make_invoice"); err != nil {
		return openreceive.Invoice{}, err
	}
	refuse := func(reason string) (openreceive.Invoice, error) {
		return openreceive.Invoice{}, &openreceive.WalletError{Code: openreceive.CodeInvalidRequest, Message: reason}
	}
	if request.AmountMsats < minMsats || request.AmountMsats > maxMsats {
		return refuse(fmt.Sprintf("%d msats is not an amount an invoice can have", request.AmountMsats))
	}
	if encoded, err := json.Marshal(request.Metadata); err != nil || len(encoded) > maxMetadataBytes {
		return refuse("the metadata cannot be stored")
	}
	expiry := request.Expiry
	if expiry == 0 {
		expiry = defaultExpiry
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	number, created := len(w.invoices)+1, w.now().Truncate(time.Second)
	made := &WalletInvoice{
		Transaction: openreceive.Transaction{
			Type: "incoming", PaymentHash: fmt.Sprintf("%064x", number), State: "pending",
			AmountMsats: request.AmountMsats, CreatedAt: created, ExpiresAt: created.Add(expiry),
		},
		Bolt11:      fmt.Sprintf("lnbcopenreceive%06d", number),
		Description: request.Description, Metadata: request.Metadata,
	}
	w.invoices = append(w.invoices, made)
	answer := openreceive.Invoice{
		Bolt11: made.Bolt11, PaymentHash: made.PaymentHash, AmountMsats: made.AmountMsats,
		CreatedAt: made.CreatedAt, ExpiresAt: made.ExpiresAt,
	}
	if w.tamper != nil {
		w.tamper(&answer)
	}
	return answer, nil
}

// ListTransactions lists settled payments, and unpaid invoices only when asked
// to, newest first.
func (w *Wallet) ListTransactions(ctx context.Context, query openreceive.TransactionQuery) (openreceive.TransactionPage, error) {
	if err := w.enter(ctx, "list_transactions"); err != nil {
		return openreceive.TransactionPage{}, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	var rows []openreceive.Transaction
	for _, invoice := range w.invoices {
		if (!query.From.IsZero() && invoice.CreatedAt.Before(query.From)) || (!query.Until.IsZero() && invoice.CreatedAt.After(query.Until)) {
			continue
		}
		row := invoice.Transaction
		if steps := w.scripts[invoice.PaymentHash]; len(steps) > 0 {
			step := steps[0]
			w.scripts[invoice.PaymentHash] = steps[1:]
			if step.Err != nil {
				return openreceive.TransactionPage{}, step.Err
			}
			if step.Absent {
				continue
			}
			if row.State = step.State; step.State == "settled" && row.SettledAt.IsZero() {
				row.SettledAt = w.now().Truncate(time.Second)
			}
		}
		if row.State == "settled" || query.Unpaid {
			rows = append(rows, row)
		}
	}
	slices.SortFunc(rows, func(a, b openreceive.Transaction) int {
		return cmp.Or(b.CreatedAt.Compare(a.CreatedAt), strings.Compare(b.PaymentHash, a.PaymentHash))
	})
	limit := query.Limit
	if w.pageCap > 0 {
		limit = min(limit, w.pageCap)
	}
	rows = rows[min(query.Offset, len(rows)):]
	return openreceive.TransactionPage{Transactions: rows[:min(limit, len(rows))]}, nil
}

// Subscribe delivers what [Wallet.Notify] sends until ctx ends.
func (w *Wallet) Subscribe(ctx context.Context, handle func(openreceive.Notification)) error {
	if err := w.enter(ctx, "subscribe"); err != nil {
		return err
	}
	w.mu.Lock()
	id := w.nextID
	w.nextID++
	w.listeners[id] = handle
	w.mu.Unlock()
	<-ctx.Done()
	w.mu.Lock()
	delete(w.listeners, id)
	w.mu.Unlock()
	return ctx.Err()
}

// find takes a payment hash or an invoice text. The caller holds the lock.
func (w *Wallet) find(invoice string) (*WalletInvoice, error) {
	for _, made := range w.invoices {
		if made.PaymentHash == strings.ToLower(invoice) || made.Bolt11 == invoice {
			return made, nil
		}
	}
	return nil, fmt.Errorf("%w: %s", ErrNoInvoice, invoice)
}

func (w *Wallet) change(invoice string, change func(*WalletInvoice)) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	made, err := w.find(invoice)
	if err == nil {
		change(made)
	}
	return err
}

// Settle pays an invoice, named by its payment hash or its text. The Engine
// finds out when it next looks at the wallet, or from [Wallet.Notify].
func (w *Wallet) Settle(invoice string) error { return w.SettleAt(invoice, w.now()) }

// SettleAt pays an invoice at a moment of the test's choice.
func (w *Wallet) SettleAt(invoice string, at time.Time) error {
	return w.change(invoice, func(made *WalletInvoice) {
		made.State, made.SettledAt, made.Preimage = "settled", at.Truncate(time.Second), Preimage
	})
}

// Expire makes the wallet report an invoice as expired.
func (w *Wallet) Expire(invoice string) error {
	return w.change(invoice, func(made *WalletInvoice) { made.State = "expired" })
}

// Fail makes the wallet report an invoice as failed.
func (w *Wallet) Fail(invoice string) error {
	return w.change(invoice, func(made *WalletInvoice) { made.State = "failed" })
}

// Notify sends a payment_received message about an invoice to every subscriber,
// as a real wallet does when it is paid. It returns how many there were.
func (w *Wallet) Notify(invoice string) (int, error) {
	w.mu.Lock()
	made, err := w.find(invoice)
	if err != nil {
		w.mu.Unlock()
		return 0, err
	}
	message := openreceive.Notification{Type: "payment_received", Transaction: made.Transaction, Authenticated: true}
	var listeners []func(openreceive.Notification)
	for _, handle := range w.listeners {
		listeners = append(listeners, handle)
	}
	w.mu.Unlock()
	for _, handle := range listeners {
		handle(message)
	}
	return len(listeners), nil
}

// Script decides what the next reads of the history say about an invoice, one
// step for each read. After the last step the invoice's own state shows again.
func (w *Wallet) Script(invoice string, steps ...Step) error {
	return w.change(invoice, func(made *WalletInvoice) {
		w.scripts[made.PaymentHash] = append(w.scripts[made.PaymentHash], steps...)
	})
}

// SetDown makes every call fail with err until it is called with nil.
func (w *Wallet) SetDown(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.down = err
}

// Unreachable is the error of a wallet whose relay does not answer.
func Unreachable() error {
	return &openreceive.WalletError{Code: openreceive.CodeWalletUnavailable, Message: "the test wallet is out of reach"}
}

// FailNext makes the next calls of one method fail, one for each error. The
// methods are get_info, make_invoice, list_transactions and subscribe.
func (w *Wallet) FailNext(method string, errs ...error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.failNext[method] = append(w.failNext[method], errs...)
}

// SetMethods changes what the wallet says it can do.
func (w *Wallet) SetMethods(methods ...string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.info.Methods = methods
}

// SetPageCap makes the wallet return fewer rows than it is asked for, as some
// wallets do. Zero removes the cap.
func (w *Wallet) SetPageCap(rows int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.pageCap = rows
}

// OnCall sets a function that runs at the start of each call, outside the
// wallet's lock. A test uses it to hold a call back or to watch for one.
func (w *Wallet) OnCall(watch func(method string)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.onCall = watch
}

// Tamper sets a function that changes the answers of MakeInvoice, for a test
// with a wallet that returns the wrong thing.
func (w *Wallet) Tamper(change func(*openreceive.Invoice)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.tamper = change
}

// Calls counts the calls of one method, failed ones included.
func (w *Wallet) Calls(method string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.calls[method]
}

// Invoices lists every invoice the wallet made, oldest first.
func (w *Wallet) Invoices() []WalletInvoice {
	w.mu.Lock()
	defer w.mu.Unlock()
	copies := make([]WalletInvoice, len(w.invoices))
	for i, made := range w.invoices {
		copies[i] = *made
	}
	return copies
}
