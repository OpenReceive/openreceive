package testkit

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
)

const (
	swapPayAmount     = "1.05"
	swapMinimum       = "1"
	swapMaximum       = "5000"
	swapDepositTime   = 15 * time.Minute
	swapInvoiceExpiry = 30 * time.Minute
)

// depositAddresses are the fixed addresses, by network.
var depositAddresses = map[string]string{
	"TRX": "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
	"SOL": "So11111111111111111111111111111111111111112",
	"ETH": "0x1111111111111111111111111111111111111111",
}

// SwapProvider is a swap provider that swaps nothing and always asks for 1.05 of
// an asset. Its orders wait for a deposit until a test moves them on. Pass it in
// openreceive.Options.SwapProviders.
//
// A provider's "completed" does not pay an order. Settle the swap's invoice in
// the [Wallet] for that, as a real provider would:
//
//	swap, err := engine.CreateSwap(ctx, request)
//	provider.Script(swap.ProviderOrderID, "confirming", "completed")
//	err = wallet.Settle(swap.PaymentHash)
//
// Methods that take a selector accept the id of an order or the id of an asset,
// such as USDT_TRON. An asset's script goes to its newest order, or to the next
// one when it has none yet.
type SwapProvider struct {
	now func() time.Time

	mu         sync.Mutex
	name       string
	orders     []*providerOrder
	upcoming   map[string][]step
	down       error
	failCreate error
	calls      map[string]int
	refunds    []SwapRefund
}

type providerOrder struct {
	openreceive.SwapOrder
	steps []step
}

type step struct{ state, reason string }

// SwapRefund is a refund somebody asked for.
type SwapRefund struct {
	ProviderOrderID string
	Address         string
}

var _ openreceive.SwapProvider = (*SwapProvider)(nil)

// NewSwapProvider returns a provider with no orders. A nil now uses time.Now.
func NewSwapProvider(now func() time.Time) *SwapProvider {
	if now == nil {
		now = time.Now
	}
	return &SwapProvider{now: now, name: "fixedfloat", upcoming: map[string][]step{}, calls: map[string]int{}}
}

// Named changes the provider's name, for a test with two of them. Call it before
// the provider is used.
func (p *SwapProvider) Named(name string) *SwapProvider {
	p.name = name
	return p
}

// SetDown makes every call fail with err until it is called with nil.
// [SwapFailure] makes a fitting error.
func (p *SwapProvider) SetDown(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.down = err
}

// FailNextCreate makes the next order fail. A nil err is a refusal.
func (p *SwapProvider) FailNextCreate(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.failCreate = cmp.Or(err, SwapFailure(openreceive.SwapRefused))
}

// SwapFailure is the error of a provider call that failed.
func SwapFailure(kind openreceive.SwapFailure) error {
	return &openreceive.SwapProviderError{Kind: kind, Message: "the test provider failed on purpose"}
}

// Script queues states, such as confirming, exchanging, paying_invoice and
// completed. Each status call moves one on and the last one stays.
func (p *SwapProvider) Script(selector string, states ...string) error {
	steps := make([]step, len(states))
	for i, state := range states {
		if !slices.ContainsFunc(generated.SwapStates, func(known generated.SwapState) bool { return known.State == state }) {
			return fmt.Errorf("testkit: %q is not a state of a swap", state)
		}
		steps[i] = step{state: state}
		if state == generated.SwapStateAttention {
			steps[i].reason = generated.SwapAttentionProviderReportedEmergency
		}
	}
	return p.apply(selector, steps, false)
}

// RequireRefund puts an order at refund_required at once, as after a deposit of
// the wrong amount.
func (p *SwapProvider) RequireRefund(selector string) error {
	return p.apply(selector, []step{{state: generated.SwapStateRefundRequired}}, true)
}

// RequireAttention puts an order at attention at once. An empty reason is
// provider_reported_emergency.
func (p *SwapProvider) RequireAttention(selector, reason string) error {
	reason = cmp.Or(reason, generated.SwapAttentionProviderReportedEmergency)
	return p.apply(selector, []step{{generated.SwapStateAttention, reason}}, true)
}

func (p *SwapProvider) apply(selector string, steps []step, now bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, order := range slices.Backward(p.orders) {
		if order.ID != selector && order.Asset != selector {
			continue
		}
		if order.steps = steps; now {
			order.advance()
		}
		return nil
	}
	if !slices.ContainsFunc(generated.SwapAssets, func(asset generated.SwapAsset) bool { return asset.PayInAsset == selector }) {
		return fmt.Errorf("testkit: %q is neither an order of this provider nor an asset", selector)
	}
	p.upcoming[selector] = steps
	return nil
}

var progress = []string{
	generated.SwapStateCreatingProviderOrder, generated.SwapStateAwaitingDeposit, generated.SwapStateConfirming,
	generated.SwapStateExchanging, generated.SwapStatePayingInvoice, generated.SwapStateCompleted,
}

func (o *providerOrder) advance() {
	if len(o.steps) == 0 {
		return
	}
	next := o.steps[0]
	o.steps = o.steps[1:]
	o.State, o.AttentionReason, o.Attention = next.state, next.reason, next.reason != ""
	if slices.Index(progress, o.State) >= slices.Index(progress, generated.SwapStateConfirming) {
		o.DepositTxID = "testkit-deposit-tx"
	}
	switch o.State {
	case generated.SwapStateCompleted:
		o.PayoutTxID = "testkit-payout-tx"
	case generated.SwapStateRefunded:
		o.RefundTxID = "testkit-refund-tx"
	}
}

// Calls counts the calls by name: create, quote, status and refund.
func (p *SwapProvider) Calls() map[string]int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return maps.Clone(p.calls)
}

// Refunds lists the refunds that were asked for.
func (p *SwapProvider) Refunds() []SwapRefund {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.refunds)
}

// enter starts one call. The caller unlocks p.mu when the error is nil.
func (p *SwapProvider) enter(ctx context.Context, call string) error {
	if err := ctx.Err(); err != nil {
		return &openreceive.SwapProviderError{Kind: openreceive.SwapUnreachable, Message: err.Error()}
	}
	p.mu.Lock()
	p.calls[call]++
	if p.down != nil {
		defer p.mu.Unlock()
		return p.down
	}
	return nil
}

// Name is fixedfloat, the name the other engines' test provider has too.
func (p *SwapProvider) Name() string { return p.name }

// InvoiceExpiry is 30 minutes.
func (p *SwapProvider) InvoiceExpiry() time.Duration { return swapInvoiceExpiry }

func limits(asset string) openreceive.SwapAsset {
	return openreceive.SwapAsset{Asset: asset, MinimumPayAmount: swapMinimum, MaximumPayAmount: swapMaximum}
}

// Assets lists every asset, each from 1 to 5000.
func (p *SwapProvider) Assets(ctx context.Context) ([]openreceive.SwapAsset, error) {
	if err := p.enter(ctx, "assets"); err != nil {
		return nil, err
	}
	defer p.mu.Unlock()
	assets := make([]openreceive.SwapAsset, len(generated.SwapAssets))
	for i, asset := range generated.SwapAssets {
		assets[i] = limits(asset.PayInAsset)
	}
	return assets, nil
}

// Quote is always 1.05.
func (p *SwapProvider) Quote(ctx context.Context, asset string, _ int64) (openreceive.SwapEstimate, error) {
	if err := p.enter(ctx, "quote"); err != nil {
		return openreceive.SwapEstimate{}, err
	}
	defer p.mu.Unlock()
	return openreceive.SwapEstimate{SwapAsset: limits(asset), PayAmount: swapPayAmount}, nil
}

// CreateOrder makes the next order. It expires after 15 minutes.
func (p *SwapProvider) CreateOrder(ctx context.Context, asset, bolt11 string, _ int64) (openreceive.SwapOrder, error) {
	if err := p.enter(ctx, "create"); err != nil {
		return openreceive.SwapOrder{}, err
	}
	defer p.mu.Unlock()
	if err := p.failCreate; err != nil {
		p.failCreate = nil
		return openreceive.SwapOrder{}, err
	}
	known := slices.IndexFunc(generated.SwapAssets, func(known generated.SwapAsset) bool { return known.PayInAsset == asset })
	if known < 0 || strings.TrimSpace(bolt11) == "" {
		return openreceive.SwapOrder{}, &openreceive.SwapProviderError{Kind: openreceive.SwapRefused, Message: "unknown asset or no invoice"}
	}
	number := p.calls["create"]
	order := &providerOrder{SwapOrder: openreceive.SwapOrder{
		Provider: p.name, ID: fmt.Sprintf("testkit-swap-%d", number), Token: fmt.Sprintf("testkit-token-%d", number), Asset: asset,
		DepositAddress: depositAddresses[generated.SwapAssets[known].Network], DepositAmount: swapPayAmount,
		ExpiresAt: p.now().Truncate(time.Second).Add(swapDepositTime), State: generated.SwapStateAwaitingDeposit,
	}, steps: p.upcoming[asset]}
	delete(p.upcoming, asset)
	if len(order.steps) == 1 && (order.steps[0].state == generated.SwapStateRefundRequired || order.steps[0].state == generated.SwapStateAttention) {
		order.advance()
	}
	p.orders = append(p.orders, order)
	return order.SwapOrder, nil
}

func (p *SwapProvider) find(order openreceive.SwapOrder) (*providerOrder, error) {
	for _, known := range p.orders {
		if known.ID == order.ID && known.Token == order.Token {
			return known, nil
		}
	}
	return nil, &openreceive.SwapProviderError{Kind: openreceive.SwapRefused, Message: "no order has this id and token"}
}

// OrderStatus moves the order one scripted state on and returns it.
func (p *SwapProvider) OrderStatus(ctx context.Context, order openreceive.SwapOrder) (openreceive.SwapOrder, error) {
	if err := p.enter(ctx, "status"); err != nil {
		return openreceive.SwapOrder{}, err
	}
	defer p.mu.Unlock()
	known, err := p.find(order)
	if err != nil {
		return openreceive.SwapOrder{}, err
	}
	known.advance()
	return known.SwapOrder, nil
}

// Refund records the address and moves the order to refund_pending.
func (p *SwapProvider) Refund(ctx context.Context, order openreceive.SwapOrder, address string) error {
	if err := p.enter(ctx, "refund"); err != nil {
		return err
	}
	defer p.mu.Unlock()
	known, err := p.find(order)
	if err != nil {
		return err
	}
	if address == "" {
		return errors.New("testkit: a refund needs an address")
	}
	p.refunds = append(p.refunds, SwapRefund{ProviderOrderID: known.ID, Address: address})
	known.steps = nil
	known.State, known.Attention, known.AttentionReason = generated.SwapStateRefundPending, false, ""
	return nil
}
