package openreceive

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/hook"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
)

const (
	defaultWorkerInterval = 15 * time.Second
	subscribeRetryFirst   = time.Second
	subscribeRetryMax     = time.Minute
)

// Run records payments in the background until ctx ends or the Engine is
// closed, and then returns nil. It listens to the wallet's payment messages, so
// an order is paid within a second or so, and it calls [Engine.Reconcile] every
// few seconds for the messages it missed.
//
// Run is optional and starts no goroutine that outlives it. Any number of
// processes can run it over one database. An application without it has to call
// Reconcile or [Engine.Check], or serve the openreceivehttp handler, which looks
// at the wallet when a payment page asks.
func (e *Engine) Run(ctx context.Context) error {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return err
	}
	defer done()
	// Recording a payment must not hold up the connection the next message comes
	// on. What does not fit in the queue is found by the regular look.
	messages := make(chan notice, 64)
	var workers sync.WaitGroup
	defer workers.Wait()
	workers.Go(func() {
		e.listen(ctx, func(message notice) {
			select {
			case messages <- message:
			default:
			}
		})
	})
	workers.Go(func() {
		for {
			select {
			case message := <-messages:
				e.notified(ctx, message)
			case <-ctx.Done():
				return
			}
		}
	})
	interval := e.options.WorkerInterval
	if interval == 0 {
		interval = defaultWorkerInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		_, _ = e.pass(ctx) // logged there
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

// listen keeps a subscription to the wallet's messages open. The wait after a
// lost one doubles up to a minute, and starts over after one that lasted.
func (e *Engine) listen(ctx context.Context, handle func(notice)) {
	wait := time.Duration(0)
	for ctx.Err() == nil {
		started := time.Now()
		err := e.wallet.ensure(ctx)
		if err == nil {
			err = e.wallet.port.subscribe(ctx, handle)
		}
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, errNoNotifications) {
			e.log.InfoContext(ctx, "openreceive: this wallet sends no payment messages; payments are found by the regular look at its history")
			return
		}
		if wait == 0 || time.Since(started) >= subscribeRetryMax {
			wait = subscribeRetryFirst
		} else {
			wait = min(2*wait, subscribeRetryMax)
		}
		reason := "the subscription ended"
		if err != nil {
			reason = redacted(walletError(err))
		}
		e.log.WarnContext(ctx, "openreceive: the wallet's payment messages stopped; payments are still found by the regular look at its history",
			"reason", reason, "next_try_in", wait.String())
		pause := time.NewTimer(wait)
		select {
		case <-pause.C:
		case <-ctx.Done():
			pause.Stop()
		}
	}
}

// notified handles one message. A message that proves a payment records it at
// once. Anything less only makes the Engine look at the wallet.
func (e *Engine) notified(ctx context.Context, message notice) {
	if message.authenticated && payments.IsSettled(message.transaction) && nwc.IsPaymentHash(message.transaction.PaymentHash) {
		known, err := e.store.Attempt(ctx, message.transaction.PaymentHash)
		if err == nil && known != nil && known.Status == payments.Pending {
			check := payments.Check{PaymentHash: known.PaymentHash, Status: payments.Settled, Transaction: &message.transaction, State: message.transaction.State, ObservedAt: e.now()}
			var result Pass
			if e.record(ctx, check, &result) {
				return
			}
		}
	}
	_, _ = e.pass(ctx) // logged there
}

func init() {
	hook.Notify = func(ctx context.Context, engine any, message nwc.Notification) {
		if received, ok := noticeOf(message); ok {
			engine.(*Engine).notified(ctx, received)
		}
	}
}
