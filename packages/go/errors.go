package openreceive

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
)

// ErrorCode is one of the closed set of codes every OpenReceive engine uses on
// the wire and in its errors.
type ErrorCode string

// The error codes. [ErrorCode.Retryable] says which of them a caller may retry.
const (
	CodeNotImplemented        ErrorCode = generated.ErrorCodeNotImplemented
	CodeRestricted            ErrorCode = generated.ErrorCodeRestricted
	CodeUnauthorized          ErrorCode = generated.ErrorCodeUnauthorized
	CodeForbidden             ErrorCode = generated.ErrorCodeForbidden
	CodeRateLimited           ErrorCode = generated.ErrorCodeRateLimited
	CodeQuotaExceeded         ErrorCode = generated.ErrorCodeQuotaExceeded
	CodeInternal              ErrorCode = generated.ErrorCodeInternal
	CodeUnsupportedEncryption ErrorCode = generated.ErrorCodeUnsupportedEncryption
	CodeOther                 ErrorCode = generated.ErrorCodeOther
	CodeNotFound              ErrorCode = generated.ErrorCodeNotFound
	CodeTimeout               ErrorCode = generated.ErrorCodeTimeout
	CodeInvalidRequest        ErrorCode = generated.ErrorCodeInvalidRequest
	CodeWalletUnavailable     ErrorCode = generated.ErrorCodeWalletUnavailable
	CodeInvoiceExpired        ErrorCode = generated.ErrorCodeInvoiceExpired
	CodeUnsupportedMethod     ErrorCode = generated.ErrorCodeUnsupportedMethod
	CodeConflict              ErrorCode = generated.ErrorCodeConflict
)

// Retryable reports whether the contract lets a caller retry this code. A
// particular [Error] can be stricter: INTERNAL covers both a storage outage,
// which is worth retrying, and a bug, which is not.
func (c ErrorCode) Retryable() bool {
	return slices.Contains(generated.RetryableErrorCodes, string(c))
}

// What went wrong, for errors.Is. An application that only needs to decide
// whether to try again reads [Error.Retryable] instead.
var (
	// ErrInvalidAmount reports a price no invoice can hold.
	ErrInvalidAmount = errors.New("openreceive: invalid amount")
	// ErrAlreadyPaid refuses a new invoice for an order that is paid.
	ErrAlreadyPaid = errors.New("openreceive: the reference is already paid")
	// ErrAmountChanged refuses an order whose unpaid invoice has another price.
	ErrAmountChanged = errors.New("openreceive: an unpaid attempt for another amount is in progress")
	// ErrAttemptNotFound means no attempt has this reference and hash together.
	ErrAttemptNotFound = errors.New("openreceive: attempt not found for this reference")
	// ErrUnknownReference is what a host returns for an order it does not have.
	ErrUnknownReference = errors.New("openreceive: unknown reference")
	// ErrEarlierAttempt means an earlier invoice of the same order could not be
	// checked in the wallet, so no second one was made. Retry in a moment.
	ErrEarlierAttempt = errors.New("openreceive: an earlier attempt could not be confirmed")
	// ErrWalletUnavailable means the wallet or its relay did not answer.
	ErrWalletUnavailable = errors.New("openreceive: the wallet is unavailable")
	// ErrWalletRejected means the wallet answered and refused, or answered with
	// something an invoice cannot be built on.
	ErrWalletRejected = errors.New("openreceive: the wallet refused the request")
	// ErrWalletCannotReceive means the connection lacks a method or an
	// encryption mode this module needs.
	ErrWalletCannotReceive = errors.New("openreceive: the wallet connection cannot receive")
	// ErrWalletCanSpend means the connection could spend the wallet's money.
	// Such a code is refused: use a receive-only one.
	ErrWalletCanSpend = errors.New("openreceive: the wallet connection can spend")
	// ErrRatesUnavailable means no fresh exchange rate could be read.
	ErrRatesUnavailable = errors.New("openreceive: exchange rates are unavailable")
	// ErrCurrencyUnsupported means the currency is not configured or not quoted.
	ErrCurrencyUnsupported = errors.New("openreceive: unsupported currency")
	// ErrSwapUnavailable means no configured provider can serve this swap now.
	ErrSwapUnavailable = errors.New("openreceive: the swap is unavailable")
	// ErrRateLimited means the caller made too many attempts.
	ErrRateLimited = errors.New("openreceive: too many attempts")
	// ErrStorage means the database failed; nothing was shown to the payer.
	ErrStorage = errors.New("openreceive: payment storage failed")
	// ErrNotMigrated means the openreceive tables do not exist in the database.
	ErrNotMigrated = errors.New("openreceive: the tables have not been migrated")
	// ErrSchemaTooNew means a newer OpenReceive release wrote the tables.
	ErrSchemaTooNew = errors.New("openreceive: the tables belong to a newer release")
	// ErrConfig means [New] was given options it cannot work with.
	ErrConfig = errors.New("openreceive: invalid configuration")
	// ErrClosed means the Engine was closed.
	ErrClosed = errors.New("openreceive: the engine is closed")
)

// Error is the error every Engine method returns. Message is safe to show to a
// payer and to log: it never holds a connection code, an invoice, a preimage or
// a provider's own words.
//
// An application's own hooks can return an *Error too, to choose the answer the
// payer gets. Make one with [NewError].
type Error struct {
	Code    ErrorCode
	Message string
	// Status is the HTTP status that goes with the error.
	Status int
	// Retryable says that the same call can succeed later.
	Retryable bool
	// RetryAfter is how long to wait first, when that is known.
	RetryAfter time.Duration

	kind   error
	cause  error
	detail string
}

// Error returns the safe message.
func (e *Error) Error() string { return "openreceive: " + e.Message }

// Detail says more for an operator's log, such as the wallet's own words or a
// database error. Connection codes and credentials are taken out of it. Do not
// show it to a payer.
func (e *Error) Detail() string { return e.detail }

func (e *Error) because(cause error) *Error {
	if cause != nil {
		e.cause, e.detail = cause, redact.Line(cause.Error())
	}
	return e
}

// GoString keeps a private cause out of a %#v print.
func (e *Error) GoString() string {
	return fmt.Sprintf("&openreceive.Error{Code:%q, Message:%q, Status:%d, Retryable:%t}", string(e.Code), e.Message, e.Status, e.Retryable)
}

// Unwrap gives errors.Is and errors.As the kind of failure, and the cause where
// it is the application's own error or a context's.
func (e *Error) Unwrap() []error {
	causes := make([]error, 0, 2)
	if e.kind != nil {
		causes = append(causes, e.kind)
	}
	if e.cause != nil {
		causes = append(causes, e.cause)
	}
	return causes
}

// NewError returns an error for an application's own hook, with the HTTP status
// that goes with the code. A payer reads the message. See [RateLimited] for a
// refusal with a time to wait.
func NewError(code ErrorCode, message string) *Error {
	made := newError(code, message, nil)
	made.Retryable = code.Retryable()
	return made
}

// AsError returns err as an *Error. An error this module did not make becomes
// the generic INTERNAL one, which says nothing about it.
func AsError(err error) *Error {
	if err == nil {
		return nil
	}
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	return newError(CodeInternal, "Internal server error.", nil).because(err)
}

var statusByCode = map[ErrorCode]int{
	CodeInvalidRequest:    http.StatusBadRequest,
	CodeForbidden:         http.StatusForbidden,
	CodeNotFound:          http.StatusNotFound,
	CodeConflict:          http.StatusConflict,
	CodeRateLimited:       http.StatusTooManyRequests,
	CodeNotImplemented:    http.StatusNotImplemented,
	CodeWalletUnavailable: http.StatusServiceUnavailable,
	CodeTimeout:           http.StatusServiceUnavailable,
}

func newError(code ErrorCode, message string, kind error) *Error {
	status, ok := statusByCode[code]
	if !ok {
		status = http.StatusInternalServerError
	}
	return &Error{Code: code, Message: message, Status: status, kind: kind}
}

// retryableOutage is the 503 for something that is down rather than wrong.
func retryableOutage(message string, kind, cause error) *Error {
	outage := &Error{Code: CodeInternal, Message: message, Status: http.StatusServiceUnavailable, Retryable: true, kind: kind}
	return outage.because(cause)
}
