// Package testkit lets an application test its payment code with no wallet, no
// provider and no network.
//
//	clock := testkit.NewClock(time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))
//	wallet := testkit.NewWallet(clock.Now)
//	engine, err := openreceive.New(ctx, db, openreceive.Options{
//		Wallet: wallet, Clock: clock.Now, PriceSource: testkit.Prices{}, OnPaid: deliver,
//	})
//	checkout, err := engine.IssueLightning(ctx, request)
//	err = wallet.Settle(checkout.PaymentHash) // the payer pays
//	_, err = engine.Reconcile(ctx)            // deliver runs
//
// Every fake answers with fixed values: the same first invoice, the same deposit
// address. They are the ones the other OpenReceive engines use. Nothing here can
// receive money, so do not use it in production.
package testkit

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// Clock is a clock that stands still until a test moves it. It is safe for
// concurrent use.
type Clock struct {
	mu  sync.Mutex
	now time.Time
}

// NewClock returns a clock that shows start.
func NewClock(start time.Time) *Clock { return &Clock{now: start} }

// Now is what openreceive.Options.Clock and [NewWallet] take.
func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

// Advance moves the clock on, or back with a negative d.
func (c *Clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// Set moves the clock to a moment.
func (c *Clock) Set(now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = now
}

// Prices is a price source that never changes: one bitcoin is 50,000.00 USD or
// 80,000.00 AUD, so 1.00 USD is 2,000 satoshis. It has no other currency.
type Prices struct{}

// BTCPrice returns the fixed price.
func (Prices) BTCPrice(_ context.Context, currency string) (string, error) {
	switch currency {
	case "USD":
		return "50000.00", nil
	case "AUD":
		return "80000.00", nil
	default:
		return "", fmt.Errorf("the test price list has no %s", currency)
	}
}

// Source names the price in a quote.
func (Prices) Source() string { return "static_mock" }
