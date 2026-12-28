package swap

import (
	"context"
	"sync"
)

const retryFetchSeconds = 60

// cache keeps one answer of a provider. Callers that need it at the same moment
// share one fetch, and the caller that makes it finishes it for the others.
type cache[T any] struct {
	now func() int64
	// fresh is how long an answer is used, and stale how long an old one still
	// stands in for a fetch that failed. A stale of 0 allows none.
	fresh, stale int64
	fetch        func(context.Context) (T, error)

	mu       sync.Mutex
	value    T
	has      bool
	at       int64
	failure  error
	failedAt int64
	running  chan struct{}
}

func (c *cache[T]) get(ctx context.Context) (T, error) {
	var none T
	for {
		c.mu.Lock()
		now := c.now()
		if c.has && now-c.at < c.fresh && now >= c.at-windowSeconds {
			defer c.mu.Unlock()
			return c.value, nil
		}
		if c.failure != nil && now-c.failedAt < retryFetchSeconds && now >= c.failedAt-windowSeconds {
			defer c.mu.Unlock()
			if c.has && now-c.at < c.stale {
				return c.value, nil
			}
			return none, c.failure
		}
		running := c.running
		if running == nil {
			c.running = make(chan struct{})
			c.mu.Unlock()
			c.refresh(context.WithoutCancel(ctx), now)
			continue
		}
		c.mu.Unlock()
		select {
		case <-running:
		case <-ctx.Done():
			return none, unreachable("", "the caller stopped waiting: %v", ctx.Err())
		}
	}
}

func (c *cache[T]) refresh(ctx context.Context, now int64) {
	value, err := c.fetch(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err == nil {
		c.value, c.has, c.at, c.failure = value, true, now, nil
	} else {
		c.failure, c.failedAt = err, now
	}
	close(c.running)
	c.running = nil
}
