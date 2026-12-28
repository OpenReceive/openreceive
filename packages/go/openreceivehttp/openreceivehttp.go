// Package openreceivehttp serves the OpenReceive checkout API, which the
// OpenReceive browser components talk to, as an ordinary [http.Handler].
//
//	payments, err := openreceivehttp.New(engine, openreceivehttp.Options{
//		Authorize: func(r *http.Request, call openreceivehttp.Call) (bool, error) {
//			return shop.OwnsOrder(r, call.Reference)
//		},
//		AmountFor: func(ctx context.Context, reference string) (openreceivehttp.Order, error) {
//			order, err := shop.Order(ctx, reference)
//			if errors.Is(err, sql.ErrNoRows) {
//				return openreceivehttp.Order{}, openreceive.ErrUnknownReference
//			}
//			return openreceivehttp.Order{Amount: openreceive.Fiat("USD", order.Total)}, err
//		},
//	})
//	mux.Handle("/openreceive/", payments)
//
// The handler reads the whole request path, so it works in every router that can
// mount an http.Handler and leaves the path alone. Set Options.Prefix to mount it
// elsewhere.
//
// Before it answers a payment call, the handler looks at the wallet if it is time
// to, so a shop with visitors finds its payments without a worker. A payer can
// pay and close the page, though, so run [openreceive.Engine.Run] in one
// process, or [openreceive.Engine.Reconcile] from a timer.
package openreceivehttp

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strings"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
)

// Action is what a call wants to do.
type Action string

// The actions.
const (
	PrepareCheckout Action = "checkout.prepare" // show the price and the ways to pay
	CreateCheckout  Action = "checkout.create"  // get a Lightning invoice
	CheckPayment    Action = "payment.check"    // see whether it is paid
	QuoteSwap       Action = "swap.quote"       // estimate a swap
	CreateSwap      Action = "swap.create"      // get a deposit address
	ReadSwap        Action = "swap.read"        // follow a swap
	RefundSwap      Action = "swap.refund"      // get a deposit back
)

// Call is one call to the API, as far as an application needs it to decide.
type Call struct {
	Action    Action
	Reference string
	// PaymentHash is set for payment.check, swap.read and swap.refund.
	PaymentHash string
}

// Order is what the application says about an order.
type Order struct {
	Amount openreceive.Amount
	// Description says what the payer is buying. The checkout shows it, and so
	// does the payer's wallet. Up to 200 characters.
	Description string
}

// Options is what the application decides.
type Options struct {
	// Authorize reports whether whoever sent the request may act on the order.
	// Check the session, or a secret in the order's own link: a reference can
	// often be guessed. An error is an outage and not a refusal.
	Authorize func(r *http.Request, call Call) (bool, error)
	// AmountFor returns the order's price from the application's own records. An
	// order that does not exist is openreceive.ErrUnknownReference.
	AmountFor func(ctx context.Context, reference string) (Order, error)

	// RateLimit can refuse a call with an error: openreceive.RateLimited chooses
	// the message. For the two actions that create something it runs only when
	// something new would be made. Options.MintLimit of the Engine is a ready
	// limit for each client address.
	RateLimit func(r *http.Request, call Call) error
	// ClientIP returns the payer's address for the Engine's MintLimit. The
	// default is the address of the connection. Behind a proxy that is the
	// proxy: read the header that your own proxy sets, and no header that a
	// payer can send past it.
	ClientIP func(r *http.Request) string

	// Prefix is where the API is mounted. The default is "/openreceive". Set it
	// to "/" when the router takes the prefix off.
	Prefix string
	// LeaveWalletToWorker stops requests from looking at the wallet. Set it only
	// when [openreceive.Engine.Run] is always running.
	LeaveWalletToWorker bool
	// Logger receives failed requests, with their cause and the request id the
	// payer saw. The default is slog.Default().
	Logger *slog.Logger
}

const defaultPrefix = "/openreceive"

type handler struct {
	engine  *openreceive.Engine
	options Options
	prefix  string
	log     *slog.Logger
}

// New returns the handler. Authorize and AmountFor are required.
func New(engine *openreceive.Engine, options Options) (http.Handler, error) {
	switch {
	case engine == nil:
		return nil, errors.New("openreceivehttp: New needs an Engine")
	case options.Authorize == nil:
		return nil, errors.New("openreceivehttp: Options.Authorize is required: only the application knows whose order it is. https://openreceive.org/guides/authorization.md")
	case options.AmountFor == nil:
		return nil, errors.New("openreceivehttp: Options.AmountFor is required: the price never comes from the payer")
	}
	made := &handler{engine: engine, options: options, prefix: options.Prefix, log: options.Logger}
	if made.prefix == "" {
		made.prefix = defaultPrefix
	}
	made.prefix = "/" + strings.Trim(made.prefix, "/")
	if made.prefix == "/" {
		made.prefix = ""
	}
	if made.log == nil {
		made.log = slog.Default()
	}
	return made, nil
}

func (h *handler) clientIP(r *http.Request) string {
	if h.options.ClientIP != nil {
		return h.options.ClientIP(r)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
