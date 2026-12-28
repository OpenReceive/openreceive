package openreceivehttp

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/passctx"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
)

const (
	contentType   = "application/json; charset=utf-8"
	notAuthorized = "Not authorized for this action. The application's authorize hook denied it; if this is unexpected, " +
		"check that the payer's session reaches the checkout routes. https://openreceive.org/guides/authorization.md"
)

type route struct {
	action Action
	fields []string
	serve  func(*handler, *call) (status int, body any, err error)
}

var routes = map[string]route{
	"/checkouts/prepare": {PrepareCheckout, []string{"reference"}, (*handler).prepare},
	"/checkouts":         {CreateCheckout, []string{"reference", "memo", "metadata"}, (*handler).create},
	"/payments/check":    {CheckPayment, []string{"reference", "payment_hash"}, (*handler).check},
	"/swaps/quote":       {QuoteSwap, []string{"reference", "pay_in_asset"}, (*handler).quoteSwap},
	"/swaps":             {CreateSwap, []string{"reference", "pay_in_asset", "memo", "metadata"}, (*handler).createSwap},
	"/swaps/status":      {ReadSwap, []string{"reference", "payment_hash"}, (*handler).readSwap},
	"/swaps/refunds":     {RefundSwap, []string{"reference", "payment_hash", "refund_address"}, (*handler).refundSwap},
}

const ratesPath = "/rates"

// call is one request on its way through the handler.
type call struct {
	Call
	ctx  context.Context
	http *http.Request
	body fields
	pass openreceive.Pass
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	requestID := newRequestID()
	status, body, err := h.dispatch(w, r)
	if err != nil {
		h.fail(w, r, requestID, err)
		return
	}
	h.write(w, requestID, status, body)
}

func (h *handler) dispatch(w http.ResponseWriter, r *http.Request) (status int, body any, err error) {
	path, mounted := strings.CutPrefix(r.URL.Path, h.prefix)
	path = strings.TrimSuffix(path, "/")
	found, known := routes[path]
	method := http.MethodPost
	if path == ratesPath {
		known, method = true, http.MethodGet
	}
	switch {
	case !mounted || !known:
		return 0, nil, refuse(http.StatusNotFound, openreceive.CodeNotFound, "No OpenReceive route matched this method and path.")
	case r.Method != method:
		w.Header().Set("Allow", method)
		return 0, nil, refuse(http.StatusMethodNotAllowed, openreceive.CodeInvalidRequest, "This OpenReceive route does not support that HTTP method.")
	case path == ratesPath:
		return h.rates(r)
	}
	request := &call{Call: Call{Action: found.action}, http: r, ctx: r.Context()}
	if request.body, err = readFields(w, r, found.fields); err != nil {
		return 0, nil, err
	}
	if request.Reference, err = request.body.reference(); err != nil {
		return 0, nil, err
	}
	h.look(request)
	return found.serve(h, request)
}

// look reads the wallet's history when it is time to. A payer who closes the
// page does not end it, because it is looking for everybody's payments.
func (h *handler) look(request *call) {
	if h.options.LeaveWalletToWorker {
		return
	}
	// The Engine logs a failure, and the database still has an answer.
	request.pass, _ = h.engine.Reconcile(context.WithoutCancel(request.ctx))
	checked := make([]string, len(request.pass.Checks))
	for i, check := range request.pass.Checks {
		checked[i] = check.PaymentHash
	}
	request.ctx = passctx.With(request.ctx, checked)
}

// guard is for the actions that create nothing.
func (h *handler) guard(request *call) error {
	if err := h.limit(request); err != nil {
		return err
	}
	return h.authorize(request)
}

func (h *handler) limit(request *call) error {
	if h.options.RateLimit == nil {
		return nil
	}
	err := h.options.RateLimit(request.http, request.Call)
	if err != nil && errors.Is(err, openreceive.ErrRateLimited) {
		if _, chosen := errors.AsType[*openreceive.Error](err); !chosen {
			return openreceive.RateLimited("Too many requests.", time.Minute)
		}
	}
	return err
}

func (h *handler) authorize(request *call) error {
	allowed, err := h.options.Authorize(request.http, request.Call)
	if err != nil {
		return err
	}
	if !allowed {
		return refuse(http.StatusForbidden, openreceive.CodeForbidden, notAuthorized)
	}
	return nil
}

// order asks the application for the price.
func (h *handler) order(request *call) (Order, error) {
	order, err := h.options.AmountFor(request.ctx, request.Reference)
	switch {
	case errors.Is(err, openreceive.ErrUnknownReference):
		return Order{}, refuse(http.StatusNotFound, openreceive.CodeNotFound, "Unknown reference.")
	case err != nil:
		return Order{}, err
	case order.Amount.IsZero():
		return Order{}, h.wrongPrice(request, "The host resolved this order without an amount.", errors.New("AmountFor returned no amount"))
	}
	order.Description = strings.TrimSpace(order.Description)
	return order, nil
}

// wrongPrice reports an application's mistake. The payer cannot do anything
// about it, so it is never their 400.
func (h *handler) wrongPrice(request *call, message string, cause error) error {
	h.log.ErrorContext(request.ctx, "openreceive: AmountFor returned a price that cannot be used", "reference", request.Reference, "error", redact.Line(cause.Error()))
	return refuse(http.StatusInternalServerError, openreceive.CodeInternal, message)
}

// priced turns a refusal of the application's price into its own mistake.
func (h *handler) priced(request *call, err error) error {
	if errors.Is(err, openreceive.ErrInvalidAmount) {
		return h.wrongPrice(request, "The host supplied an invalid payment amount.", err)
	}
	return err
}

// paidBy returns the attempt that paid the order, and the newest one that is
// still unpaid.
func (h *handler) paidBy(request *call) (paid, pending *openreceive.Attempt, err error) {
	attempts, err := h.engine.Attempts(request.ctx, request.Reference)
	if err != nil {
		return nil, nil, err
	}
	for i := range attempts {
		switch attempt := &attempts[i]; attempt.Status {
		case openreceive.Settled:
			if paid == nil || attempt.StatusReason == "" {
				paid = attempt
			}
		case openreceive.Pending:
			if pending == nil {
				pending = attempt
			}
		}
	}
	return paid, pending, nil
}

func (h *handler) methods(request *call, amountMsats int64) ([]wireMethod, error) {
	methods, err := h.engine.PaymentMethods(request.ctx, openreceive.Sats(amountMsats/1000))
	return methodsOnWire(methods), err
}

func (h *handler) prepare(request *call) (int, any, error) {
	if err := h.guard(request); err != nil {
		return 0, nil, err
	}
	paid, pending, err := h.paidBy(request)
	if err != nil {
		return 0, nil, err
	}
	if paid != nil {
		// An application may well have no price any more for an order that is paid.
		return http.StatusOK, wirePrepared{
			Reference: request.Reference, AmountMsats: paid.AmountMsats, FiatQuote: quoteOnWire(paid.Quote),
			PaymentMethods: []wireMethod{}, Paid: paidOnWire(paid),
		}, nil
	}
	order, err := h.order(request)
	if err != nil {
		return 0, nil, err
	}
	quote, err := h.engine.Quote(request.ctx, order.Amount)
	if err != nil {
		return 0, nil, h.priced(request, err)
	}
	prepared := wirePrepared{Reference: request.Reference, AmountMsats: quote.AmountMsats, Description: order.Description, FiatQuote: quoteOnWire(&quote)}
	if pending != nil {
		prepared.PendingPaymentHash = pending.PaymentHash
	}
	prepared.PaymentMethods, err = h.methods(request, quote.AmountMsats)
	return http.StatusOK, prepared, err
}

// lightning is what both actions that create something ask the Engine for.
func (h *handler) lightning(request *call) (openreceive.LightningRequest, Order, error) {
	fail := func(err error) (openreceive.LightningRequest, Order, error) {
		return openreceive.LightningRequest{}, Order{}, err
	}
	if err := h.authorize(request); err != nil {
		return fail(err)
	}
	paid, _, err := h.paidBy(request)
	if err != nil {
		return fail(err)
	}
	if paid != nil {
		return fail(refuse(http.StatusConflict, openreceive.CodeConflict, "This reference is already paid."))
	}
	order, err := h.order(request)
	if err != nil {
		return fail(err)
	}
	memo, err := request.body.memo(order.Description)
	if err != nil {
		return fail(err)
	}
	metadata, err := request.body.metadata()
	if err != nil {
		return fail(err)
	}
	return openreceive.LightningRequest{
		Reference: request.Reference, Amount: order.Amount, Description: memo, Metadata: metadata,
		ClientIP: h.clientIP(request.http), BeforeMint: func(context.Context) error { return h.limit(request) },
		// The payer already has this invoice on a screen, and its own quote says
		// what it was made for.
		ReuseAtOldAmount: true,
	}, order, nil
}

func (h *handler) create(request *call) (int, any, error) {
	asked, order, err := h.lightning(request)
	if err != nil {
		return 0, nil, err
	}
	checkout, err := h.engine.IssueLightning(request.ctx, asked)
	if err != nil {
		return 0, nil, h.priced(request, err)
	}
	created := wireCreated{Checkout: checkoutOnWire(checkout.Attempt), Description: order.Description}
	created.PaymentMethods, err = h.methods(request, checkout.AmountMsats)
	return http.StatusCreated, created, err
}

func (h *handler) check(request *call) (int, any, error) {
	if err := h.selected(request); err != nil {
		return 0, nil, err
	}
	found, err := h.engine.Lookup(request.ctx, request.Reference, request.PaymentHash)
	if err != nil {
		return 0, nil, err
	}
	answer := checkedOnWire(found, request.pass)
	answer.PaymentMethods, err = h.methods(request, found.AmountMsats)
	return http.StatusOK, answer, err
}

// selected reads which attempt a call is about, before any hook runs.
func (h *handler) selected(request *call) (err error) {
	if request.PaymentHash, err = request.body.paymentHash(); err != nil {
		return err
	}
	return h.guard(request)
}

func (h *handler) quoteSwap(request *call) (int, any, error) {
	asset, err := request.body.required("pay_in_asset")
	if err != nil {
		return 0, nil, err
	}
	if err := h.guard(request); err != nil {
		return 0, nil, err
	}
	order, err := h.order(request)
	if err != nil {
		return 0, nil, err
	}
	quote, err := h.engine.QuoteSwap(request.ctx, order.Amount, asset)
	if err != nil {
		return 0, nil, h.priced(request, err)
	}
	return http.StatusOK, swapQuoteOnWire(quote), nil
}

func (h *handler) createSwap(request *call) (int, any, error) {
	asset, err := request.body.required("pay_in_asset")
	if err != nil {
		return 0, nil, err
	}
	asked, _, err := h.lightning(request)
	if err != nil {
		return 0, nil, err
	}
	swap, err := h.engine.CreateSwap(request.ctx, openreceive.SwapRequest{Asset: asset, LightningRequest: asked})
	if err != nil {
		return 0, nil, h.priced(request, err)
	}
	created := swapOnWire(swap)
	checkout := checkoutOnWire(swap.Attempt)
	created.Checkout = &checkout
	return http.StatusCreated, wireSwapCreated{created}, nil
}

func (h *handler) readSwap(request *call) (int, any, error) {
	if err := h.selected(request); err != nil {
		return 0, nil, err
	}
	swap, err := h.engine.SwapStatus(request.ctx, request.Reference, request.PaymentHash)
	return http.StatusOK, swapOnWire(swap), err
}

func (h *handler) refundSwap(request *call) (int, any, error) {
	if err := h.selected(request); err != nil {
		return 0, nil, err
	}
	address, err := request.body.required("refund_address")
	if err != nil {
		return 0, nil, err
	}
	swap, err := h.engine.RefundSwap(request.ctx, request.Reference, request.PaymentHash, address)
	return http.StatusOK, swapOnWire(swap), err
}

func (h *handler) rates(r *http.Request) (int, any, error) {
	var currencies []string
	if query := r.URL.Query(); query.Has("currencies") {
		for currency := range strings.SplitSeq(query.Get("currencies"), ",") {
			if currency = strings.TrimSpace(currency); currency != "" {
				currencies = append(currencies, strings.ToUpper(currency))
			}
		}
		if len(currencies) == 0 || slices.ContainsFunc(currencies, func(currency string) bool {
			return len(currency) != 3 || strings.Trim(currency, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") != ""
		}) {
			return 0, nil, invalid("currencies must be a comma-separated list of three-letter currency codes.")
		}
	}
	rates, err := h.engine.Rates(r.Context(), currencies...)
	return http.StatusOK, ratesOnWire(rates), err
}

// fail answers with an error. One that is not the contract's own says nothing
// about itself to the payer, and the log has it under the request's id.
func (h *handler) fail(w http.ResponseWriter, r *http.Request, requestID string, err error) {
	failure, chosen := errors.AsType[*openreceive.Error](err)
	if !chosen || !slices.Contains(generated.ErrorCodes, string(failure.Code)) || failure.Message == "" {
		if r.Context().Err() == nil {
			h.log.ErrorContext(r.Context(), "openreceive: an unexpected error in a payment route", "request_id", requestID, "path", r.URL.Path, "error", redact.Line(err.Error()))
		}
		failure = &openreceive.Error{Code: openreceive.CodeInternal, Message: "Internal server error.", Status: http.StatusInternalServerError}
	}
	status, retryable := failure.Status, failure.Retryable
	if status < 400 || status > 599 {
		// An application wrote the error out by hand.
		usual := openreceive.NewError(failure.Code, failure.Message)
		status, retryable = usual.Status, retryable || usual.Retryable
	}
	if chosen && status >= 500 && r.Context().Err() == nil {
		// The payer reads a sentence. Whoever runs the shop needs the cause.
		h.log.WarnContext(r.Context(), "openreceive: a payment route could not answer", "request_id", requestID, "path", r.URL.Path,
			"code", failure.Code, "error", redact.Line(failure.Message), "detail", failure.Detail())
	}
	if failure.RetryAfter > 0 {
		seconds := int64((failure.RetryAfter + time.Second - 1) / time.Second)
		w.Header().Set("Retry-After", strconv.FormatInt(seconds, 10))
	}
	h.write(w, requestID, status, wireError{Code: failure.Code, Message: redact.Line(failure.Message), RequestID: requestID, Retryable: retryable})
}

func (h *handler) write(w http.ResponseWriter, requestID string, status int, body any) {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(body); err != nil {
		http.Error(w, "Internal server error.", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Request-Id", requestID)
	w.WriteHeader(status)
	_, _ = w.Write(bytes.TrimSuffix(encoded.Bytes(), []byte("\n")))
}

// newRequestID never repeats what a client sent.
func newRequestID() string {
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
	text := hex.EncodeToString(id[:])
	return "req_" + text[:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
}
