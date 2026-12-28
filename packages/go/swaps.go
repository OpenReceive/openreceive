package openreceive

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
	"github.com/OpenReceive/openreceive/packages/go/internal/swap"
)

const (
	// swapLease outlives the calls it takes to make one swap: the invoice, the
	// provider's lists, the order and its fee.
	swapLease = 60 * time.Second
	// rateLimitLogSeconds keeps a page that polls from filling the log.
	rateLimitLogSeconds = 60
	maxRefundAddress    = 300
)

// Texts a payer can see. A provider's own words are never among them.
const (
	providerRefused     = "The swap provider refused this request."
	providerRateLimited = "The swap provider is rate limited. Please try again shortly."
	providerUnreachable = "The swap provider is temporarily unreachable. Please try again shortly."
)

// swaps holds the configured providers in the order they are asked.
type swaps struct {
	providers []SwapProvider
	now       func() int64
	log       *slog.Logger

	mu     sync.Mutex
	logged map[string]int64
}

func newSwaps(options Options, now func() int64, log *slog.Logger) (*swaps, error) {
	made := &swaps{providers: slices.Clone(options.SwapProviders), now: now, log: log, logged: map[string]int64{}}
	if len(options.SwapURIs) > 0 && len(options.SwapProviders) > 0 {
		return nil, errors.New("set Options.SwapURIs or Options.SwapProviders, not both")
	}
	for i, uri := range options.SwapURIs {
		connection, err := swap.ParseURI(uri)
		if err != nil {
			return nil, fmt.Errorf("Options.SwapURIs[%d]: %w", i, err)
		}
		made.providers = append(made.providers, lscProvider{swap.NewClient(connection, options.HTTPClient, now)})
	}
	names := map[string]bool{}
	for i, provider := range made.providers {
		if provider == nil {
			return nil, fmt.Errorf("Options.SwapProviders[%d] is nil", i)
		}
		name := provider.Name()
		if !swap.ValidProviderID(name) {
			return nil, fmt.Errorf("%.80q is not a usable name for a swap provider: use lowercase letters, digits, - and _", name)
		}
		if names[name] {
			return nil, fmt.Errorf("the swap provider %s is configured twice", name)
		}
		names[name] = true
	}
	return made, nil
}

// PaymentMethods lists what a payer can send instead of Lightning for an amount,
// and why an asset cannot be used now. It creates nothing and needs no order.
// The list is empty when no swap provider is configured; paying over Lightning
// works either way.
//
// The assets come from the first provider that answers. When none does, every
// asset is listed as unreachable and there is no error.
func (e *Engine) PaymentMethods(ctx context.Context, amount Amount) ([]PaymentMethod, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer done()
	if len(e.swaps.providers) == 0 {
		return nil, amount.Validate()
	}
	msats, err := e.msats(ctx, amount)
	if err != nil {
		return nil, err
	}
	provider, offers := e.swaps.catalog(ctx)
	methods := make([]PaymentMethod, 0, len(generated.SwapAssets))
	for _, asset := range generated.SwapAssets {
		offer := SwapAsset{Asset: asset.PayInAsset, Unavailable: generated.SwapUnavailableProviderUnconfigured}
		name := ""
		if provider == nil {
			offer.Unavailable = generated.SwapUnavailableProviderUnreachable
		} else if known := slices.IndexFunc(offers, func(o SwapAsset) bool { return o.Asset == asset.PayInAsset }); known >= 0 {
			offer, name = offers[known], provider.Name()
		}
		methods = append(methods, paymentMethod(asset, name, offer, msats))
	}
	return methods, nil
}

func (e *Engine) msats(ctx context.Context, amount Amount) (int64, error) {
	quoted, err := e.Quote(ctx, amount)
	return quoted.AmountMsats, err
}

func paymentMethod(asset generated.SwapAsset, provider string, offer SwapAsset, msats int64) PaymentMethod {
	switch {
	case offer.MinimumMsats > 0 && msats < offer.MinimumMsats:
		offer.Unavailable = generated.SwapUnavailableAmountTooSmall
	case offer.MaximumMsats > 0 && msats > offer.MaximumMsats:
		offer.Unavailable = generated.SwapUnavailableAmountTooLarge
	}
	return PaymentMethod{
		Asset: asset.PayInAsset, Label: asset.Label, Network: asset.NetworkLabel, Provider: provider,
		Available: offer.Unavailable == "", Reason: offer.Unavailable, Message: unavailableMessage(offer.Unavailable),
		MinimumPayAmount: offer.MinimumPayAmount, MaximumPayAmount: offer.MaximumPayAmount,
		MinimumMsats: offer.MinimumMsats, MaximumMsats: offer.MaximumMsats,
	}
}

func unavailableMessage(reason string) string {
	switch reason {
	case "":
		return ""
	case generated.SwapUnavailableAmountTooSmall:
		return "This invoice is below the provider minimum."
	case generated.SwapUnavailableAmountTooLarge:
		return "This invoice is above the provider maximum."
	case generated.SwapUnavailableProviderRateLimited:
		return "The swap provider is rate limited."
	case generated.SwapUnavailableProviderUnreachable:
		return "The swap provider is temporarily unreachable."
	case generated.SwapUnavailableProviderUnconfigured:
		return "Automated swaps are not configured for this asset."
	default:
		return "This payment route is temporarily unavailable."
	}
}

// QuoteSwap estimates what a payer would send in one asset. An amount outside
// the provider's limits is an answer with a Reason, not an error.
func (e *Engine) QuoteSwap(ctx context.Context, amount Amount, asset string) (SwapQuote, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return SwapQuote{}, err
	}
	defer done()
	known, err := payInAsset(asset)
	if err != nil {
		return SwapQuote{}, err
	}
	msats, err := e.msats(ctx, amount)
	if err != nil {
		return SwapQuote{}, err
	}
	provider, err := e.swaps.choose(ctx, asset)
	if err != nil {
		return SwapQuote{}, err
	}
	estimate, err := provider.Quote(ctx, asset, msats)
	if err != nil {
		return SwapQuote{}, e.swaps.failed(ctx, provider, "quote", err)
	}
	quote := SwapQuote{PaymentMethod: paymentMethod(known, provider.Name(), estimate.SwapAsset, msats), AmountMsats: msats}
	if quote.Available {
		quote.PayAmount = estimate.PayAmount
	}
	return quote, nil
}

// CreateSwap returns an address a payer can send another asset to, and saves the
// attempt before returning it. Asking again for the same order and asset returns
// the same deposit address while there is time left to use it, with the
// provider's current view of it.
//
// The refusals of [Engine.IssueLightning] apply. An order can have one unpaid
// attempt for each asset beside its Lightning invoice, and the first one paid
// pays it.
func (e *Engine) CreateSwap(ctx context.Context, request SwapRequest) (Swap, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return Swap{}, err
	}
	defer done()
	if _, err := payInAsset(request.Asset); err != nil {
		return Swap{}, err
	}
	record, reused, err := e.issue(ctx, issuing{
		reference: request.Reference, rail: request.Asset, amount: request.Amount, anyAmount: request.ReuseAtOldAmount,
		clientIP: request.ClientIP, beforeMint: request.BeforeMint, lease: swapLease,
		mint: func(ctx context.Context) (storage.Insert, error) { return e.order(ctx, request) },
	})
	if err != nil {
		return Swap{}, err
	}
	if reused {
		made, err := e.current(ctx, record)
		made.Reused = true
		return made, err
	}
	return swapOf(record, publicOrder(record.Swap.ProviderOrder)), nil
}

// order makes the invoice and then the provider's order that pays it. An invoice
// whose order fails is shown to nobody.
func (e *Engine) order(ctx context.Context, request SwapRequest) (storage.Insert, error) {
	provider, err := e.swaps.choose(ctx, request.Asset)
	if err != nil {
		return storage.Insert{}, err
	}
	if held, ok := provider.(interface{ canCreate() error }); ok {
		if err := held.canCreate(); err != nil {
			return storage.Insert{}, e.swaps.failed(ctx, provider, "create", err)
		}
	}
	checkout, err := e.invoice(ctx, request.LightningRequest, int64(provider.InvoiceExpiry()/time.Second))
	if err != nil {
		return storage.Insert{}, err
	}
	made, err := provider.CreateOrder(ctx, request.Asset, checkout.Bolt11, checkout.AmountMsats)
	if err != nil {
		return storage.Insert{}, e.swaps.failed(ctx, provider, "create", err)
	}
	made.Provider, made.Asset = provider.Name(), request.Asset
	if err := checkOrder(made, e.now()); err != nil {
		return storage.Insert{}, e.swaps.failed(ctx, provider, "create", &SwapProviderError{Kind: SwapRefused, Message: err.Error()})
	}
	return storage.Insert{Checkout: checkout, Swap: &swap.Recovery{Version: swap.RecoveryVersion, ProviderOrder: storedOrder(made)}}, nil
}

// checkOrder refuses an order a payer could not use or could not get a refund
// from.
func checkOrder(order SwapOrder, now int64) error {
	switch {
	case order.ID == "" || order.State == "":
		return errors.New("the new order has no id or no state")
	case !swap.ValidAddressFor(order.Asset, order.DepositAddress):
		return errors.New("the new order's deposit address is not valid on its network")
	case !swap.PositiveAmount(order.DepositAmount):
		return errors.New("the new order has no amount to send")
	case seconds(order.ExpiresAt) <= now:
		return errors.New("the new order is already over")
	}
	return nil
}

// SwapStatus asks the provider about a saved swap. ProviderState is for the
// payer's screen: it never says that the order is paid. Read Status, or use
// [Engine.Check], for that. An attempt that did not go through a swap is
// [ErrAttemptNotFound].
func (e *Engine) SwapStatus(ctx context.Context, reference, paymentHash string) (Swap, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return Swap{}, err
	}
	defer done()
	record, err := e.swapRecord(ctx, reference, paymentHash)
	if err != nil {
		return Swap{}, err
	}
	return e.current(ctx, *record)
}

// RefundSwap asks the provider to send a deposit back to an address the payer
// gives, and returns the swap as it is then. The provider allows it only while
// ProviderState is refund_required, which this checks first. The address is
// checked with its network's checksum.
//
// Only the payer knows the right address. Let nobody else call this for them.
func (e *Engine) RefundSwap(ctx context.Context, reference, paymentHash, address string) (Swap, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return Swap{}, err
	}
	defer done()
	record, err := e.swapRecord(ctx, reference, paymentHash)
	if err != nil {
		return Swap{}, err
	}
	saved := record.Swap.ProviderOrder
	switch address = strings.TrimSpace(address); {
	case address == "" || len(address) > maxRefundAddress:
		return Swap{}, newError(CodeInvalidRequest, "refundAddress is invalid.", nil)
	case !swap.ValidAddressFor(saved.PayInAsset, address):
		return Swap{}, newError(CodeInvalidRequest, "refundAddress is not a valid "+saved.PayInAsset+" address.", nil)
	}
	provider, err := e.swaps.named(saved.Provider)
	if err != nil {
		return Swap{}, err
	}
	order, err := e.swaps.status(ctx, provider, publicOrder(saved))
	if err != nil {
		return Swap{}, err
	}
	if order.State != generated.SwapStateRefundRequired {
		return Swap{}, newError(CodeConflict, "Swap cannot be refunded from provider state "+order.State+".", nil)
	}
	if err := provider.Refund(ctx, order, address); err != nil {
		return Swap{}, e.swaps.failed(ctx, provider, "refund", err)
	}
	if order, err = e.swaps.status(ctx, provider, order); err != nil {
		// The provider took the request, so a failed look at it is no failure.
		order = publicOrder(saved)
		order.State = generated.SwapStateRefundPending
	}
	return swapOf(*record, order), nil
}

func (e *Engine) swapRecord(ctx context.Context, reference, paymentHash string) (*payments.Record, error) {
	records, err := e.records(ctx, reference)
	if err != nil {
		return nil, err
	}
	record := payments.Find(records, paymentHash)
	if record == nil {
		return nil, attemptNotFound()
	}
	if record.Swap == nil {
		return nil, newError(CodeNotFound, "The host order has no swap data.", ErrAttemptNotFound)
	}
	return record, nil
}

// current is a saved swap with the provider's present view of it.
func (e *Engine) current(ctx context.Context, record payments.Record) (Swap, error) {
	provider, err := e.swaps.named(record.Swap.ProviderOrder.Provider)
	if err != nil {
		return Swap{}, err
	}
	order, err := e.swaps.status(ctx, provider, publicOrder(record.Swap.ProviderOrder))
	if err != nil {
		return Swap{}, err
	}
	return swapOf(record, order), nil
}

func payInAsset(id string) (generated.SwapAsset, error) {
	asset, ok := swap.Asset(id)
	if !ok {
		return asset, newError(CodeInvalidRequest, "payInAsset is not supported.", nil)
	}
	return asset, nil
}

// catalog is what one provider offers: the first one that answers. Two lists are
// never merged, so a payer never meets two providers on one screen.
func (s *swaps) catalog(ctx context.Context) (SwapProvider, []SwapAsset) {
	for _, provider := range s.providers {
		offers, err := provider.Assets(ctx)
		if err == nil {
			return provider, offers
		}
		s.logFailure(ctx, provider, "catalog", err)
	}
	return nil, nil
}

// choose picks the provider for a new swap. The backup stands in for a primary
// that is down, and not for one that does not take the asset.
func (s *swaps) choose(ctx context.Context, asset string) (SwapProvider, error) {
	if len(s.providers) > 0 {
		provider, offers := s.catalog(ctx)
		if provider == nil {
			return nil, &Error{Code: CodeInternal, Message: providerUnreachable, Status: http.StatusServiceUnavailable, Retryable: true, kind: ErrSwapUnavailable}
		}
		if slices.ContainsFunc(offers, func(o SwapAsset) bool { return o.Asset == asset }) {
			return provider, nil
		}
	}
	return nil, &Error{Code: CodeInternal, Message: "No configured swap provider supports " + asset + ".", Status: http.StatusServiceUnavailable, kind: ErrSwapUnavailable}
}

// named finds the provider a saved swap belongs to. Another one could not find
// the order.
func (s *swaps) named(name string) (SwapProvider, error) {
	for _, provider := range s.providers {
		if provider.Name() == name {
			return provider, nil
		}
	}
	return nil, &Error{Code: CodeInternal, Message: "Swap provider " + name + " is not configured.", Status: http.StatusServiceUnavailable, kind: ErrSwapUnavailable}
}

func (s *swaps) status(ctx context.Context, provider SwapProvider, saved SwapOrder) (SwapOrder, error) {
	order, err := provider.OrderStatus(ctx, saved)
	if err != nil {
		return SwapOrder{}, s.failed(ctx, provider, "status", err)
	}
	// Whatever a provider returns, this is still the saved order.
	order.Provider, order.ID, order.Token, order.Asset = saved.Provider, saved.ID, saved.Token, saved.Asset
	order.State = cmp.Or(order.State, saved.State)
	return order, nil
}

func asProviderError(err error) *SwapProviderError {
	if failure, ok := errors.AsType[*SwapProviderError](err); ok {
		return failure
	}
	return &SwapProviderError{Kind: SwapUnreachable, Message: err.Error()}
}

// failed logs why a provider call failed and returns what a payer may read.
func (s *swaps) failed(ctx context.Context, provider SwapProvider, call string, err error) *Error {
	s.logFailure(ctx, provider, call, err)
	failure := asProviderError(err)
	public := &Error{Code: CodeInternal, Status: http.StatusServiceUnavailable, Retryable: true, RetryAfter: failure.RetryAfter, kind: ErrSwapUnavailable}
	switch failure.Kind {
	case SwapRefused:
		public.Message, public.Status, public.Retryable, public.RetryAfter = providerRefused, http.StatusBadGateway, false, 0
	case SwapRateLimited:
		public.Message = providerRateLimited
	default:
		public.Message = providerUnreachable
	}
	return public.because(failure)
}

func (s *swaps) logFailure(ctx context.Context, provider SwapProvider, call string, err error) {
	failure := asProviderError(err)
	name := provider.Name()
	if failure.Kind == SwapRateLimited || call == "catalog" {
		// Open pages ask again and again. One line a minute says it.
		cause, now := fmt.Sprint(name, " ", call, " ", failure.Kind, " ", failure.local), s.now()
		s.mu.Lock()
		last, said := s.logged[cause]
		if quiet := said && now-last < rateLimitLogSeconds && now >= last; quiet {
			s.mu.Unlock()
			return
		}
		s.logged[cause] = now
		s.mu.Unlock()
	}
	message := "openreceive: swap.provider." + string(failure.Kind) + ": a call to the swap provider failed"
	if failure.local {
		message = "openreceive: swap.provider.rate_limited: this process held back a call to the swap provider"
	}
	s.log.WarnContext(ctx, message, "provider", name, "call", call, "error", redact.Line(failure.Message))
}

func swapOf(record payments.Record, order SwapOrder) Swap {
	attempt := attemptOf(record)
	return Swap{
		Attempt: attempt, Provider: order.Provider, ProviderOrderID: order.ID,
		DepositAddress: order.DepositAddress, DepositMemo: order.DepositMemo, DepositAmount: order.DepositAmount, DepositExpiresAt: order.ExpiresAt,
		ProviderState: order.State, Attention: order.Attention, AttentionReason: order.AttentionReason,
		DepositTxID: order.DepositTxID, PayoutTxID: order.PayoutTxID, RefundTxID: order.RefundTxID,
		RefundReason: order.RefundReason, RefundAmount: order.RefundAmount, DepositReceivedAmount: order.DepositReceivedAmount,
		Fee: order.Fee, EmergencyRepeat: order.EmergencyRepeat,
	}
}

func publicOrder(order swap.Order) SwapOrder {
	return SwapOrder{
		Provider: order.Provider, ID: order.ProviderOrderID, Token: order.ProviderToken, Asset: order.PayInAsset,
		DepositAddress: order.DepositAddress, DepositMemo: order.DepositMemo, DepositAmount: order.DepositAmount,
		ExpiresAt: instant(order.ExpiresAt), State: order.State, Attention: order.Attention, AttentionReason: order.AttentionReason,
		DepositTxID: order.DepositTxID, PayoutTxID: order.PayoutTxID, RefundTxID: order.RefundTxID,
		RefundReason: order.RefundReason, RefundAmount: order.RefundAmount, DepositReceivedAmount: order.DepositReceivedAmount,
		EmergencyRepeat: order.EmergencyRepeat, Fee: (*SwapFee)(order.Fee),
	}
}

func storedOrder(order SwapOrder) swap.Order {
	return swap.Order{
		Provider: order.Provider, ProviderOrderID: order.ID, ProviderToken: order.Token, PayInAsset: order.Asset,
		DepositAddress: order.DepositAddress, DepositMemo: order.DepositMemo, DepositAmount: order.DepositAmount,
		ExpiresAt: seconds(order.ExpiresAt), State: order.State, Attention: order.Attention, AttentionReason: order.AttentionReason,
		DepositTxID: order.DepositTxID, PayoutTxID: order.PayoutTxID, RefundTxID: order.RefundTxID,
		RefundReason: order.RefundReason, RefundAmount: order.RefundAmount, DepositReceivedAmount: order.DepositReceivedAmount,
		EmergencyRepeat: order.EmergencyRepeat, Fee: (*swap.Fee)(order.Fee),
	}
}

// lscProvider is the built-in client for a Lightning Swap Connect code.
type lscProvider struct{ client *swap.Client }

func providerError(err error) error {
	failure, ok := errors.AsType[*swap.Error](err)
	if !ok {
		return err
	}
	return &SwapProviderError{
		Kind: SwapFailure(failure.Kind), Message: failure.Reason, RetryAfter: time.Duration(failure.RetryAfter) * time.Second, local: failure.Local,
	}
}

func (p lscProvider) Name() string { return p.client.Name() }

func (p lscProvider) InvoiceExpiry() time.Duration { return swap.InvoiceSeconds * time.Second }

func (p lscProvider) canCreate() error {
	if err := p.client.CanCreate(); err != nil {
		return providerError(err)
	}
	return nil
}

func swapAsset(asset string, terms swap.Terms) SwapAsset {
	return SwapAsset{
		Asset: asset, Unavailable: terms.Unavailable, MinimumPayAmount: terms.MinimumPayAmount, MaximumPayAmount: terms.MaximumPayAmount,
		MinimumMsats: terms.MinimumMsats, MaximumMsats: terms.MaximumMsats,
	}
}

func (p lscProvider) Assets(ctx context.Context) ([]SwapAsset, error) {
	offers, err := p.client.Offers(ctx)
	if err != nil {
		return nil, providerError(err)
	}
	assets := make([]SwapAsset, len(offers))
	for i, offer := range offers {
		assets[i] = swapAsset(offer.Asset, offer.Terms)
	}
	return assets, nil
}

func (p lscProvider) Quote(ctx context.Context, asset string, amountMsats int64) (SwapEstimate, error) {
	terms, err := p.client.Quote(ctx, asset, amountMsats)
	if err != nil {
		return SwapEstimate{}, providerError(err)
	}
	return SwapEstimate{SwapAsset: swapAsset(asset, terms), PayAmount: terms.PayAmount}, nil
}

func (p lscProvider) CreateOrder(ctx context.Context, asset, bolt11 string, amountMsats int64) (SwapOrder, error) {
	order, err := p.client.Create(ctx, asset, bolt11, amountMsats)
	if err != nil {
		return SwapOrder{}, providerError(err)
	}
	return publicOrder(order), nil
}

func (p lscProvider) OrderStatus(ctx context.Context, order SwapOrder) (SwapOrder, error) {
	current, err := p.client.Status(ctx, storedOrder(order))
	if err != nil {
		return SwapOrder{}, providerError(err)
	}
	return publicOrder(current), nil
}

func (p lscProvider) Refund(ctx context.Context, order SwapOrder, address string) error {
	if err := p.client.Refund(ctx, storedOrder(order), address); err != nil {
		return providerError(err)
	}
	return nil
}
