package payments

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
)

const (
	// BatchSize is how many attempts one window holds, and MaxWindows how many
	// windows wait their turn.
	BatchSize  = 200
	MaxWindows = 2
	// LeaseSeconds is how long a pass's claim holds the gate. A pass may ask the
	// wallet for ScanSeconds, and the gate counts whole seconds: claimed late in
	// a second, a pass that ends inside its bound reads one second more. The
	// lease covers both, with a second for the storage calls on either side, or
	// the last checkpoint of a pass that used its whole time would find the
	// lease over.
	LeaseSeconds = ScanSeconds + 2
	// MinIntervalSeconds is the least time between two scans.
	MinIntervalSeconds = 3
	// ClockSkewSeconds is how far ahead another worker's clock may run. A stamp
	// further in the future is a clock that stepped back, and it is ignored.
	ClockSkewSeconds = 60

	maxGateBytes = 128 * 1024
	gateVersion  = 1
)

// ErrGateVersion means a newer release wrote the scan state.
var ErrGateVersion = errors.New("the scan state belongs to a newer OpenReceive release")

// Cursor is a place in the list of pending attempts, oldest first.
type Cursor struct {
	CreatedAt   int64  `json:"created_at"`
	PaymentHash string `json:"payment_hash"`
}

// Scheduler is the progress that passes hand to each other.
type Scheduler struct {
	Cursor  *Cursor  `json:"cursor"`
	Windows []Window `json:"windows"`
}

// Gate is the one durable row that every process scanning for this database
// shares. It limits how often the wallet is asked, and lets one pass at a time
// change the scheduler.
type Gate struct {
	Version         int       `json:"version"`
	ClaimedAt       int64     `json:"claimed_at"`
	Token           string    `json:"token"`
	LeaseUntil      int64     `json:"lease_until"`
	IntervalSeconds int64     `json:"interval_seconds"`
	Scheduler       Scheduler `json:"scheduler"`
	FinishedAt      *int64    `json:"finished_at,omitempty"`
}

// ParseGate reads the stored row. An unreadable or older one starts the
// scheduler over: what it held can be derived again.
func ParseGate(value string) (Gate, error) {
	var version struct {
		Version json.Number `json:"version"`
	}
	if json.Unmarshal([]byte(value), &version) != nil {
		return Gate{}, nil
	}
	if number, err := version.Version.Int64(); err == nil && number > gateVersion {
		return Gate{}, ErrGateVersion
	}
	var gate Gate
	if json.Unmarshal([]byte(value), &gate) != nil || gate.Version != gateVersion {
		return Gate{}, nil
	}
	return gate, nil
}

// Claim takes the gate for one pass, or reports false while another pass holds
// it or the wallet was asked too recently. The interval runs from the later of
// the last claim and the end of the last pass, so a slow wallet is not asked
// again the moment it has answered. lease is how many seconds the claim holds
// the gate when the pass never gives it back.
func (g Gate) Claim(now, interval, lease int64, token string) (Gate, bool) {
	if g.Version != 0 {
		if fresh(now, g.ClaimedAt, interval) || (g.FinishedAt != nil && fresh(now, *g.FinishedAt, interval)) {
			return Gate{}, false
		}
		if g.LeaseUntil > now && g.ClaimedAt <= now+ClockSkewSeconds {
			return Gate{}, false
		}
	}
	return Gate{
		Version: gateVersion, ClaimedAt: now, Token: token, LeaseUntil: now + lease,
		IntervalSeconds: interval, Scheduler: g.Scheduler,
	}, true
}

// Checkpoint stores progress, and with release ends the pass. It reports false
// when the pass no longer holds the gate.
func (g Gate) Checkpoint(token string, scheduler Scheduler, now int64, release bool) (Gate, bool) {
	if g.Token != token || g.LeaseUntil <= now {
		return Gate{}, false
	}
	g.Scheduler = scheduler
	if release {
		g.LeaseUntil, g.FinishedAt = 0, &now
	}
	return g, true
}

// Encode writes the gate for storage, within the bounds the row may have.
func (g Gate) Encode() (string, error) {
	if g.Scheduler.Windows == nil {
		g.Scheduler.Windows = []Window{}
	}
	if len(g.Scheduler.Windows) > MaxWindows || slices.ContainsFunc(g.Scheduler.Windows, func(w Window) bool { return len(w.Attempts) > BatchSize }) {
		return "", errors.New("the scan state holds more attempts than it may")
	}
	encoded, err := json.Marshal(g)
	if err != nil {
		return "", err
	}
	if len(encoded) > maxGateBytes {
		return "", fmt.Errorf("the scan state takes %d bytes, more than it may", len(encoded))
	}
	return string(encoded), nil
}

func fresh(now, stamp, window int64) bool {
	age := now - stamp
	return age >= -ClockSkewSeconds && age < window
}

// Interval is how long to leave the wallet alone after a scan: 3 seconds while
// any unpaid invoice is under two minutes old, 6 under five, 12 after that.
func Interval(attempts []Target, now, floor int64) int64 {
	floor = max(floor, MinIntervalSeconds)
	if len(attempts) == 0 {
		return floor
	}
	youngest := slices.MaxFunc(attempts, byCreation)
	switch age := now - youngest.CreatedAt; {
	case age < 120:
		return floor
	case age < 300:
		return max(floor, 6)
	default:
		return max(floor, 12)
	}
}

// Admit adds the next pending attempts to the scheduler as new windows and moves
// the cursor past them. candidates come in keyset order from the cursor, last
// tells that there are none after them.
//
// An attempt timed by the host's clock needs the wallet's whole history, so it
// gets a window apart from the wallet-timed ones. When no window is free for a
// candidate the cursor stops before it: it is read again, never skipped.
func (s *Scheduler) Admit(candidates []Target, last bool, now int64) {
	if len(candidates) == 0 || len(s.Windows) >= MaxWindows {
		return
	}
	queued := map[string]bool{}
	for _, window := range s.Windows {
		for _, attempt := range window.Attempts {
			queued[attempt.PaymentHash] = true
		}
	}
	cohorts, taken := map[bool][]Target{}, 0
	for _, candidate := range candidates {
		if !queued[candidate.PaymentHash] {
			timed := candidate.walletTimed()
			if _, open := cohorts[timed]; !open && len(s.Windows)+len(cohorts) >= MaxWindows {
				break
			}
			cohorts[timed] = append(cohorts[timed], candidate)
		}
		taken++
	}
	if taken == len(candidates) && last {
		s.Cursor = nil
	} else if taken > 0 {
		s.Cursor = &Cursor{CreatedAt: candidates[taken-1].CreatedAt, PaymentHash: candidates[taken-1].PaymentHash}
	}
	for _, timed := range []bool{true, false} {
		if attempts := cohorts[timed]; len(attempts) > 0 {
			s.Windows = append(s.Windows, NewWindow(attempts, now))
		}
	}
}

// Next takes the first window out of the queue. The caller stores the queue
// without it before it asks the wallet, so a window that always fails cannot
// hold a place: its attempts are still pending and come round again.
func (s *Scheduler) Next() *Window {
	if len(s.Windows) == 0 {
		return nil
	}
	window := s.Windows[0]
	s.Windows = slices.Clone(s.Windows[1:])
	return &window
}

// Return queues an unfinished window again. A window over attempts of different
// ages is cut in two where there is room, which shortens the next walks.
func (s *Scheduler) Return(window Window, now int64) {
	times := make([]int64, 0, len(window.Attempts))
	for _, attempt := range window.Attempts {
		times = append(times, attempt.CreatedAt)
	}
	slices.Sort(times)
	times = slices.Compact(times)
	if len(s.Windows) > 0 || len(times) < 2 || slices.ContainsFunc(window.Attempts, func(a Target) bool { return !a.walletTimed() }) {
		s.Windows = append(s.Windows, window)
		return
	}
	middle := times[len(times)/2]
	var older, newer []Target
	for _, attempt := range window.Attempts {
		if attempt.CreatedAt < middle {
			older = append(older, attempt)
		} else {
			newer = append(newer, attempt)
		}
	}
	s.Windows = append(s.Windows, NewWindow(older, now), NewWindow(newer, now))
}

// Copy returns a scheduler that shares nothing with s.
func (s Scheduler) Copy() Scheduler {
	copied := Scheduler{Cursor: s.Cursor, Windows: make([]Window, len(s.Windows))}
	for i, window := range s.Windows {
		copied.Windows[i] = window.Copy()
	}
	return copied
}

// Copy returns a window whose observations can change without changing w's.
func (w Window) Copy() Window {
	observations := make(map[string]Observation, len(w.Observations))
	for hash, observation := range w.Observations {
		observations[hash] = observation
	}
	w.Observations = observations
	w.Attempts = slices.Clone(w.Attempts)
	return w
}
