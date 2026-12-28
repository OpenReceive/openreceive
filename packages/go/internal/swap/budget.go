package swap

import (
	"fmt"
	"net/url"
	"strings"
	"sync"
)

const windowSeconds = 60

// Limits is how a provider's calls are held back.
type Limits struct {
	Profile string
	// Budget counts the calls of a minute. Without one the provider's own 429 is
	// the only limit.
	Budget *LocalBudget
	// BackoffSeconds is the rest after a 429 that names no time. One that does
	// is obeyed between Min and Max.
	BackoffSeconds    int64
	MinBackoffSeconds int64
	MaxBackoffSeconds int64
	// CreateBackoffOnly lets the status and refund calls of existing swaps go on
	// after a 429 to a create.
	CreateBackoffOnly bool
}

// LocalBudget is the weight one minute's calls may have. A create may use all of
// SoftCap, the other calls only NonCreateCap of it, so that open pages which
// poll a status never keep a new payer out.
type LocalBudget struct{ SoftCap, NonCreateCap, CreateWeight, DefaultWeight int }

var (
	fixedFloatLimits = Limits{
		Profile:        "fixedfloat",
		Budget:         &LocalBudget{SoftCap: 200, NonCreateCap: 50, CreateWeight: 50, DefaultWeight: 1},
		BackoffSeconds: 60, MinBackoffSeconds: 60, MaxBackoffSeconds: 3_600,
	}
	providerOnlyLimits = Limits{
		Profile:        "provider-only",
		BackoffSeconds: 60, MinBackoffSeconds: 1, MaxBackoffSeconds: 300, CreateBackoffOnly: true,
	}
)

// LimitsFor picks the limits by the provider's host. FixedFloat blocks a key
// that goes over its limit for longer each time, so its calls are counted here.
// Every other provider says so itself.
func LimitsFor(baseURL string) Limits {
	if parsed, err := url.Parse(baseURL); err == nil {
		if host := strings.ToLower(parsed.Hostname()); host == "ff.io" || strings.HasSuffix(host, ".ff.io") {
			return fixedFloatLimits
		}
	}
	return providerOnlyLimits
}

// Budget holds one provider's calls back. It belongs to one process: the
// provider's own count covers them all, and its 429 always wins.
type Budget struct {
	limits Limits
	now    func() int64

	mu             sync.Mutex
	windowStart    int64
	used           int
	usedByOthers   int
	restUntil      int64
	restCreateOnly int64
}

// NewBudget starts with nothing used.
func NewBudget(limits Limits, now func() int64) *Budget {
	return &Budget{limits: limits, now: now, windowStart: now()}
}

// Available reports whether a call would be let through, and uses nothing.
func (b *Budget) Available(path string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, err := b.check(path)
	return err
}

// Reserve counts a call that is about to be made, or refuses it.
func (b *Budget) Reserve(path string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	cost, err := b.check(path)
	if err != nil {
		return err
	}
	if b.used += cost; path != "create" {
		b.usedByOthers += cost
	}
	return nil
}

func (b *Budget) check(path string) (cost int, err error) {
	now := b.now()
	if now-b.windowStart >= windowSeconds {
		b.windowStart, b.used, b.usedByOthers = now, 0, 0
	}
	rest := b.restUntil
	if path == "create" {
		rest = max(rest, b.restCreateOnly)
	}
	if rest > now {
		return 0, &Error{Kind: RateLimited, Path: path, Local: true, RetryAfter: rest - now,
			Reason: fmt.Sprintf("no call before %d, because the provider answered 429", rest)}
	}
	budget := b.limits.Budget
	if budget == nil {
		return 0, nil
	}
	over := func(used, cost, limit int) error {
		return &Error{Kind: RateLimited, Path: path, Local: true, RetryAfter: max(b.windowStart+windowSeconds-now, 1),
			Reason: fmt.Sprintf("this process has used %d of the %d a minute it allows itself, and the call costs %d", used, limit, cost)}
	}
	cost = budget.DefaultWeight
	if path == "create" {
		cost = budget.CreateWeight
	}
	if b.used+cost > budget.SoftCap {
		return 0, over(b.used, cost, budget.SoftCap)
	}
	if path != "create" && b.usedByOthers+cost > budget.NonCreateCap {
		return 0, over(b.usedByOthers, cost, budget.NonCreateCap)
	}
	return cost, nil
}

// RateLimited notes a 429. seconds is the wait the provider named, or 0. A rest
// that is already running never gets shorter.
func (b *Budget) RateLimited(path string, seconds int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	wait := b.limits.BackoffSeconds
	if seconds > 0 {
		wait = min(max(seconds, b.limits.MinBackoffSeconds), b.limits.MaxBackoffSeconds)
	}
	until := b.now() + wait
	if b.limits.CreateBackoffOnly && path == "create" {
		b.restCreateOnly = max(b.restCreateOnly, until)
		return
	}
	b.restUntil = max(b.restUntil, until)
	// The provider's own minute is over by then, so this one starts there too.
	b.windowStart, b.used, b.usedByOthers = b.restUntil, 0, 0
}
