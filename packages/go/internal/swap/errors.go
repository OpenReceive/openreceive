package swap

import "fmt"

// Kind says how a provider call failed.
type Kind string

// The kinds of failure.
const (
	Refused     Kind = "refused"
	RateLimited Kind = "rate_limited"
	Unreachable Kind = "unreachable"
)

// Error is a failed provider call. Its text may hold the provider's own words,
// so it is for the operator's log and never for a payer.
type Error struct {
	Kind Kind
	// Path is the call, such as "create".
	Path   string
	Reason string
	// Local reports that this process stopped the call and the provider was not
	// asked.
	Local bool
	// RetryAfter is how many seconds to wait, 0 when nobody said.
	RetryAfter int64
}

func (e *Error) Error() string { return e.Reason }

func refused(path, format string, args ...any) *Error {
	return &Error{Kind: Refused, Path: path, Reason: fmt.Sprintf(format, args...)}
}

func unreachable(path, format string, args ...any) *Error {
	return &Error{Kind: Unreachable, Path: path, Reason: fmt.Sprintf(format, args...)}
}
