package openreceive

import (
	"context"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/clientip"
)

const (
	hourSeconds = 3_600
	daySeconds  = 86_400
	guideLimits = "https://openreceive.org/guides/rate-limiting.md"
)

// limiter counts the attempts each client address made, and keeps its own
// warnings from filling the log.
type limiter struct {
	noAddress, notPayer sync.Once
	mu                  sync.Mutex
	warnedAt            int64
	warned              bool
}

// allowMint refuses a client address that asked for too many invoices.
func (e *Engine) allowMint(ctx context.Context, clientIP string) error {
	limit := e.options.MintLimit
	if limit.PerHour == 0 && limit.PerDay == 0 {
		return nil
	}
	address := clientip.Bucket(clientIP)
	if address == "" {
		e.limits.noAddress.Do(func() {
			e.log.WarnContext(ctx, "openreceive: a payment limit is set, but this request has no client address, so it was not counted", "guide", guideLimits)
		})
		return nil
	}
	if !clientip.IsPayer(address) {
		// Counting it would put every payer in one bucket.
		e.limits.notPayer.Do(func() {
			e.log.WarnContext(ctx, "openreceive: a payment limit is set, but this client address is private: it is your own proxy or network and not the payer. Such requests are not limited. Pass the payer's own address",
				"address", address, "guide", guideLimits)
		})
		return nil
	}
	now := e.now()
	for _, window := range []struct {
		limit   int
		seconds int64
	}{{limit.PerHour, hourSeconds}, {limit.PerDay, daySeconds}} {
		if window.limit == 0 {
			continue
		}
		made, err := e.store.CountFrom(ctx, address, now-window.seconds)
		if err != nil {
			return storageError(err)
		}
		if made >= window.limit {
			if e.limits.shouldWarn(now) {
				e.log.WarnContext(ctx, "openreceive: a new payment was refused by the limit for its address. If the address is a proxy or CDN, all payers share it: pass the payer's own address",
					"address", address, "made", made, "limit", window.limit, "window", (time.Duration(window.seconds) * time.Second).String(), "guide", guideLimits)
			}
			return RateLimited("Too many payment attempts. Please try again later.", time.Minute)
		}
	}
	return nil
}

func (l *limiter) shouldWarn(now int64) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.warned && now-l.warnedAt < 60 {
		return false
	}
	l.warned, l.warnedAt = true, now
	return true
}

// RateLimited is the error an application's own limiter returns from a hook. The
// payer reads the message.
func RateLimited(message string, retryAfter time.Duration) *Error {
	refused := newError(CodeRateLimited, message, ErrRateLimited)
	refused.Retryable, refused.RetryAfter = true, retryAfter
	return refused
}
