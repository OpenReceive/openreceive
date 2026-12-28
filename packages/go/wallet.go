package openreceive

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
)

// Wallet is the receiving wallet. The Engine has one built in for Nostr Wallet
// Connect codes, so an application implements this only to use another kind of
// wallet, or the scripted one in the testkit package.
//
// It has no way to spend. A failed call should return a [*WalletError]; any
// other error counts as a refusal, and one from a finished context as a timeout.
type Wallet interface {
	// Info says what the connection may do. The Engine asks once, before its
	// first other call, and refuses a wallet that cannot receive or can spend.
	Info(ctx context.Context) (WalletInfo, error)
	// MakeInvoice makes one invoice. The Engine never repeats a call that failed.
	MakeInvoice(ctx context.Context, request InvoiceRequest) (Invoice, error)
	// ListTransactions reads one page of incoming payments, newest first.
	ListTransactions(ctx context.Context, query TransactionQuery) (TransactionPage, error)
}

// NotifyingWallet is a Wallet that reports payments as they arrive.
type NotifyingWallet interface {
	Wallet
	// Subscribe calls handle for each incoming payment until ctx ends or the
	// connection is lost, and then returns why.
	Subscribe(ctx context.Context, handle func(Notification)) error
}

// WalletInfo lists what a wallet connection may do, in the method names of
// NIP-47, such as make_invoice.
type WalletInfo struct {
	Methods       []string
	Encryption    []string
	Notifications []string
}

// InvoiceRequest asks for one invoice.
type InvoiceRequest struct {
	AmountMsats     int64
	Description     string
	DescriptionHash string
	Expiry          time.Duration
	// Metadata is stored by the wallet next to the invoice. It is JSON, and
	// holds the order's reference.
	Metadata map[string]any
}

// Invoice is a wallet's answer to an InvoiceRequest. A zero time means that the
// wallet did not say.
type Invoice struct {
	Bolt11      string
	PaymentHash string
	AmountMsats int64
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

// TransactionQuery asks for one page of incoming payments.
type TransactionQuery struct {
	From   time.Time // zero is the beginning
	Until  time.Time // zero is open-ended
	Limit  int
	Offset int
	// Unpaid includes invoices nobody has paid.
	Unpaid bool
}

// Transaction is one incoming payment in the wallet. A zero field was not
// reported.
type Transaction struct {
	// Type is "incoming"; the Engine ignores any other.
	Type        string
	PaymentHash string
	// State is pending, settled, expired, failed or accepted, or empty.
	State         string
	AmountMsats   int64
	FeesPaidMsats int64
	CreatedAt     time.Time
	ExpiresAt     time.Time
	SettledAt     time.Time
}

// TransactionPage is one page of history. The history has ended when a page is
// empty; a short page does not end it.
type TransactionPage struct {
	Transactions []Transaction
	// Unreadable has one entry for each row the wallet sent that could not be
	// read: its payment hash where that was readable, otherwise "". While such a
	// row could be a payment the Engine is looking for, nothing is treated as
	// absent from the wallet.
	Unreadable []string
}

// Notification is one message from the wallet.
type Notification struct {
	// Type is "payment_received"; the Engine ignores any other.
	Type        string
	Transaction Transaction
	// Authenticated reports that the message was proven to come from the wallet.
	// Without that proof it only makes the Engine ask the wallet.
	Authenticated bool
}

// WalletError is a failed wallet call. CodeWalletUnavailable and CodeTimeout
// mean that the wallet was not reached.
type WalletError struct {
	Code    ErrorCode
	Message string
}

func (e *WalletError) Error() string { return string(e.Code) + ": " + e.Message }

// walletPort is what the Engine uses of a wallet, in the wire package's types.
type walletPort interface {
	Info(ctx context.Context) (nwc.Info, error)
	MakeInvoice(ctx context.Context, request nwc.InvoiceRequest) (nwc.Invoice, error)
	// history returns a reader that may share a connection between pages, and
	// what closes it.
	history() (payments.Lister, func())
	subscribe(ctx context.Context, handle func(notice)) error
}

// notice is one payment notification.
type notice struct {
	transaction   nwc.Transaction
	authenticated bool
}

var errNoNotifications = errors.New("the wallet sends no payment notifications")

type nwcWallet struct{ *nwc.Client }

func (w nwcWallet) history() (payments.Lister, func()) {
	session := w.NewSession()
	return session.ListTransactions, session.Close
}

func (w nwcWallet) subscribe(ctx context.Context, handle func(notice)) error {
	err := w.Subscribe(ctx, func(message nwc.Notification) {
		if received, ok := noticeOf(message); ok {
			handle(received)
		}
	})
	var refused *nwc.Error
	if errors.As(err, &refused) && refused.Code == generated.ErrorCodeUnsupportedMethod {
		return errNoNotifications
	}
	return err
}

// noticeOf reads a message the wallet signed. One without a readable payment is
// still worth a look at the wallet.
func noticeOf(message nwc.Notification) (notice, bool) {
	if message.Type != generated.NWCNotificationTypes[0] {
		return notice{}, false
	}
	transaction, err := nwc.ParseTransaction(message.Transaction)
	if err != nil {
		transaction = nwc.Transaction{}
	}
	return notice{transaction: transaction, authenticated: true}, true
}

type customWallet struct{ Wallet }

func (w customWallet) Info(ctx context.Context) (nwc.Info, error) {
	info, err := w.Wallet.Info(ctx)
	return nwc.Info(info), fromWallet(err)
}

func (w customWallet) MakeInvoice(ctx context.Context, request nwc.InvoiceRequest) (nwc.Invoice, error) {
	invoice, err := w.Wallet.MakeInvoice(ctx, InvoiceRequest{
		AmountMsats: request.AmountMsats, Description: request.Description, DescriptionHash: request.DescriptionHash,
		Expiry: time.Duration(request.ExpirySeconds) * time.Second, Metadata: request.Metadata,
	})
	if err != nil {
		return nwc.Invoice{}, fromWallet(err)
	}
	made := nwc.Invoice{
		Invoice: invoice.Bolt11, PaymentHash: strings.ToLower(invoice.PaymentHash), AmountMsats: invoice.AmountMsats,
		CreatedAt: seconds(invoice.CreatedAt), ExpiresAt: seconds(invoice.ExpiresAt),
	}
	if made.Invoice == "" || !nwc.IsPaymentHash(made.PaymentHash) {
		return nwc.Invoice{}, &nwc.ContractError{Reason: "the invoice or its payment hash is missing"}
	}
	return made, nil
}

func (w customWallet) history() (payments.Lister, func()) {
	return func(ctx context.Context, request nwc.HistoryRequest) (nwc.Page, error) {
		answer, err := w.ListTransactions(ctx, TransactionQuery{
			From: instant(request.From), Until: instant(request.Until),
			Limit: request.Limit, Offset: request.Offset, Unpaid: request.Unpaid,
		})
		if err != nil {
			return nwc.Page{}, fromWallet(err)
		}
		page := nwc.Page{Skipped: len(answer.Unreadable)}
		for _, hash := range answer.Unreadable {
			if hash = strings.ToLower(hash); nwc.IsPaymentHash(hash) {
				page.SkippedHashes = append(page.SkippedHashes, hash)
			}
		}
		for _, row := range answer.Transactions {
			page.Transactions = append(page.Transactions, wireTransaction(row))
		}
		return page, nil
	}, func() {}
}

func (w customWallet) subscribe(ctx context.Context, handle func(notice)) error {
	notifying, ok := w.Wallet.(NotifyingWallet)
	if !ok {
		return errNoNotifications
	}
	return fromWallet(notifying.Subscribe(ctx, func(message Notification) {
		if message.Type == generated.NWCNotificationTypes[0] {
			handle(notice{transaction: wireTransaction(message.Transaction), authenticated: message.Authenticated})
		}
	}))
}

func wireTransaction(row Transaction) nwc.Transaction {
	return nwc.Transaction{
		Type: row.Type, PaymentHash: strings.ToLower(row.PaymentHash), State: strings.ToLower(row.State),
		AmountMsats: row.AmountMsats, FeesPaidMsats: row.FeesPaidMsats,
		CreatedAt: seconds(row.CreatedAt), ExpiresAt: seconds(row.ExpiresAt), SettledAt: seconds(row.SettledAt),
	}
}

func publicTransaction(row *nwc.Transaction) *Transaction {
	if row == nil {
		return nil
	}
	return &Transaction{
		Type: row.Type, PaymentHash: row.PaymentHash, State: row.State, AmountMsats: row.AmountMsats, FeesPaidMsats: row.FeesPaidMsats,
		CreatedAt: instant(row.CreatedAt), ExpiresAt: instant(row.ExpiresAt), SettledAt: instant(row.SettledAt),
	}
}

// fromWallet reads a custom wallet's error the way the wire's own errors are.
func fromWallet(err error) error {
	var known *WalletError
	if !errors.As(err, &known) {
		return err
	}
	raw, _ := json.Marshal(map[string]string{"code": string(known.Code), "message": known.Message})
	return nwc.ParseError(raw)
}

const walletNotReady = "The payment service is not available. Please try again shortly."

// walletError is the payer-safe form of a failed wallet call. The wallet's own
// words go into the detail.
func walletError(err error) *Error {
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	var broken *nwc.ContractError
	if errors.As(err, &broken) {
		return brokenContract("Wallet violated the receive-checkout contract.").because(err)
	}
	failure := nwc.AsError(err)
	result := &Error{Code: ErrorCode(failure.Code), Message: nwc.Message(failure.Code), Status: 502, Retryable: failure.Retryable, kind: ErrWalletRejected}
	if failure.Retryable {
		result.Status = 503
	}
	if failure.Unreachable() {
		result.kind = ErrWalletUnavailable
	}
	return result.because(err)
}

// brokenContract is the wallet answering with something no invoice can be.
func brokenContract(message string) *Error {
	return &Error{Code: CodeUnsupportedMethod, Message: message, Status: 502, kind: ErrWalletRejected}
}

const (
	walletRetryFirst = time.Second
	walletRetryMax   = time.Minute
	walletCheckTime  = 20 * time.Second
)

// guard lets no call reach the wallet before the wallet has shown that it can
// receive and cannot spend. A check that failed is made again by the first call
// after a wait that doubles up to a minute. There is no timer, so an idle
// process asks the wallet nothing.
type guard struct {
	port       walletPort
	allowSpend bool
	log        *slog.Logger

	mu       sync.Mutex
	ready    bool
	info     nwc.Info
	failure  *Error
	retryAt  time.Time
	wait     time.Duration
	checking chan struct{} // closed when the running check is over
}

// ensure returns once the wallet may be used. Callers that come while a check
// runs wait for its answer.
func (g *guard) ensure(ctx context.Context) error {
	for {
		g.mu.Lock()
		if g.ready {
			g.mu.Unlock()
			return nil
		}
		running := g.checking
		if running == nil {
			if g.failure != nil && time.Now().Before(g.retryAt) {
				defer g.mu.Unlock()
				return notReady(g.failure)
			}
			g.checking = make(chan struct{})
			g.mu.Unlock()
			if _, err := g.check(ctx); err != nil {
				return notReady(err)
			}
			return nil
		}
		g.mu.Unlock()
		select {
		case <-running:
		case <-ctx.Done():
			return walletError(ctx.Err())
		}
	}
}

// notReady is what a payer reads while the wallet is not usable, whatever the
// reason. The kind and the detail keep the reason for the operator.
func notReady(failure *Error) *Error {
	return &Error{
		Code: CodeWalletUnavailable, Message: walletNotReady, Status: 503, Retryable: true,
		kind: failure.kind, cause: failure.cause, detail: failure.Message + " " + failure.detail,
	}
}

// preflight checks the wallet now, whatever an earlier check found.
func (g *guard) preflight(ctx context.Context) (nwc.Info, *Error) {
	for {
		g.mu.Lock()
		running := g.checking
		if running == nil {
			g.checking = make(chan struct{})
			g.mu.Unlock()
			return g.check(ctx)
		}
		g.mu.Unlock()
		select {
		case <-running:
		case <-ctx.Done():
			return nwc.Info{}, walletError(ctx.Err())
		}
	}
}

// check asks the wallet. The caller has set g.checking.
func (g *guard) check(ctx context.Context) (nwc.Info, *Error) {
	answered := false
	defer func() {
		if !answered { // an application's own Wallet panicked: let the next caller ask
			g.mu.Lock()
			defer g.mu.Unlock()
			close(g.checking)
			g.checking = nil
		}
	}()
	asking, cancel := context.WithTimeout(ctx, walletCheckTime)
	defer cancel()
	info, err := g.port.Info(asking)
	var failure *Error
	if err != nil {
		failure = walletError(err)
	} else {
		failure = g.judge(info)
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	answered = true
	close(g.checking)
	g.checking = nil
	switch {
	case failure == nil:
		if g.failure != nil {
			g.log.InfoContext(ctx, "openreceive: wallet.reachable: the wallet check passed")
		}
		g.ready, g.info, g.failure, g.wait = true, info, nil, 0
	case ctx.Err() != nil:
		// The caller gave up, which says nothing about the wallet.
	case g.ready && errors.Is(failure, ErrWalletUnavailable):
		// A wallet that passed before and is out of reach now stays usable. Its
		// calls fail by themselves until it is back.
	default:
		g.ready, g.failure = false, failure
		g.wait = min(max(2*g.wait, walletRetryFirst), walletRetryMax)
		g.retryAt = time.Now().Add(g.wait)
		g.log.ErrorContext(ctx, "openreceive: wallet.unavailable: checkouts are off until the wallet check passes",
			"reason", failure.Message, "detail", failure.detail, "next_check_in", g.wait.String())
	}
	return info, failure
}

func (g *guard) judge(info nwc.Info) *Error {
	refuse := func(kind error, reason string) *Error {
		return &Error{Code: CodeRestricted, Status: 502, kind: kind,
			Message: "This wallet connection cannot be used: " + reason + ". Get a receive-only code: " + nwc.CodeHelpURL}
	}
	switch spend := info.SpendMethods(); {
	case !info.CanReceive():
		return refuse(ErrWalletCannotReceive, "it does not offer "+strings.Join(generated.NWCRequiredReceiveMethods, " and "))
	case info.Mode() == "":
		return refuse(ErrWalletCannotReceive, "it offers no encryption mode this engine speaks (NIP-44 v2 or NIP-04)")
	case len(spend) > 0 && !g.allowSpend:
		return refuse(ErrWalletCanSpend, "it can spend ("+strings.Join(spend, ", ")+"), so whoever finds the code could empty the wallet")
	}
	return nil
}
