package nwc

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
)

// Error is any wallet or relay failure, under one of the contract's codes.
// Message is redacted; it is for the operator, not for a payer.
type Error struct {
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	Retryable bool           `json:"retryable"`
	RequestID string         `json:"request_id,omitempty"`
	Details   map[string]any `json:"details,omitempty"`
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// Unreachable reports whether the call failed before the wallet answered.
func (e *Error) Unreachable() bool {
	return e.Code == generated.ErrorCodeWalletUnavailable || e.Code == generated.ErrorCodeTimeout
}

func failure(code, message string) *Error {
	return &Error{
		Code:      code,
		Message:   redact.Line(message),
		Retryable: slices.Contains(generated.RetryableErrorCodes, code),
	}
}

func unavailable(message string) *Error {
	return failure(generated.ErrorCodeWalletUnavailable, message)
}

func protocolError(message string) *Error { return failure(generated.ErrorCodeOther, message) }

// contextError turns a finished context into a timeout. The context's own
// error stays reachable through errors.Is.
func contextError(ctx context.Context, doing string) error {
	return &interrupted{failure: failure(generated.ErrorCodeTimeout, doing+" ran out of time"), cause: context.Cause(ctx)}
}

type interrupted struct {
	failure *Error
	cause   error
}

func (e *interrupted) Error() string   { return e.failure.Error() }
func (e *interrupted) Unwrap() []error { return []error{e.failure, e.cause} }

// AsError returns err as an *Error, whatever it was.
func AsError(err error) *Error {
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return failure(generated.ErrorCodeTimeout, "the wallet call ran out of time")
	}
	return failure(generated.ErrorCodeOther, err.Error())
}

// codeAliases maps the spellings wallets and their libraries use.
var codeAliases = map[string]string{
	"ABORT_ERROR":                 generated.ErrorCodeTimeout,
	"BAD_REQUEST":                 generated.ErrorCodeInvalidRequest,
	"CONNECTION_ERROR":            generated.ErrorCodeWalletUnavailable,
	"EXPIRED":                     generated.ErrorCodeInvoiceExpired,
	"FETCH_ERROR":                 generated.ErrorCodeWalletUnavailable,
	"FORBIDDEN":                   generated.ErrorCodeRestricted,
	"INFO_UNAVAILABLE_ERROR":      generated.ErrorCodeWalletUnavailable,
	"INVOICE_NOT_FOUND":           generated.ErrorCodeNotFound,
	"INVALID_PARAMETER":           generated.ErrorCodeInvalidRequest,
	"INVALID_PARAMETERS":          generated.ErrorCodeInvalidRequest,
	"INVALID_PARAMS":              generated.ErrorCodeInvalidRequest,
	"METHOD_NOT_FOUND":            generated.ErrorCodeUnsupportedMethod,
	"NETWORK_ERROR":               generated.ErrorCodeWalletUnavailable,
	"NIP47_NETWORK_ERROR":         generated.ErrorCodeWalletUnavailable,
	"NOSTR_NETWORK_ERROR":         generated.ErrorCodeWalletUnavailable,
	"NOT_AUTHORIZED":              generated.ErrorCodeUnauthorized,
	"NOT_SENT_ERROR":              generated.ErrorCodeWalletUnavailable,
	"NOT_SUPPORTED":               generated.ErrorCodeUnsupportedMethod,
	"NOTFOUND":                    generated.ErrorCodeNotFound,
	"PERMISSION_DENIED":           generated.ErrorCodeRestricted,
	"RELAY_CONNECTION_ERROR":      generated.ErrorCodeWalletUnavailable,
	"REQUEST_TIMEOUT":             generated.ErrorCodeTimeout,
	"SERVICE_UNAVAILABLE":         generated.ErrorCodeWalletUnavailable,
	"TIMED_OUT":                   generated.ErrorCodeTimeout,
	"TIMEOUT_ERROR":               generated.ErrorCodeTimeout,
	"TRANSPORT_ERROR":             generated.ErrorCodeWalletUnavailable,
	"UNKNOWN_METHOD":              generated.ErrorCodeUnsupportedMethod,
	"UNSUPPORTED":                 generated.ErrorCodeUnsupportedMethod,
	"UNSUPPORTED_ENCRYPTION_MODE": generated.ErrorCodeUnsupportedEncryption,
	"WALLET_OFFLINE":              generated.ErrorCodeWalletUnavailable,
	"WALLET_UNREACHABLE":          generated.ErrorCodeWalletUnavailable,
}

var notAlnum = regexp.MustCompile(`[^a-zA-Z0-9]+`)

// canonicalCode maps one spelling to a contract code, or to "". Aliases come
// first: a wallet's own FORBIDDEN is a wallet restriction, and never the host
// application's FORBIDDEN.
func canonicalCode(value any) string {
	text, _ := value.(string)
	if strings.TrimSpace(text) == "" {
		return ""
	}
	text = camelBoundary.ReplaceAllString(strings.TrimSpace(text), "${1}_${2}")
	text = strings.ToUpper(strings.Trim(notAlnum.ReplaceAllString(text, "_"), "_"))
	if code, ok := codeAliases[text]; ok {
		return code
	}
	if slices.Contains(generated.ErrorCodes, text) {
		return text
	}
	return ""
}

// ParseError normalizes the error part of a wallet's reply.
func ParseError(raw json.RawMessage) *Error {
	var value any
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.UseNumber()
	if decoder.Decode(&value) != nil {
		return failure(generated.ErrorCodeOther, "the wallet returned an unreadable error")
	}
	records := errorRecords(value, 0)
	code := codeFrom(records)
	text, _ := value.(string)
	if code == "" {
		code = canonicalCode(text)
	}
	if code == "" {
		code = generated.ErrorCodeOther
	}
	result := failure(code, messageFrom(records, text, code))
	for _, record := range records {
		if retryable, ok := record["retryable"].(bool); ok {
			result.Retryable = retryable
			break
		}
	}
	result.RequestID = firstText(records, "request_id", "requestId")
	for _, record := range records {
		if details, ok := record["details"].(map[string]any); ok {
			result.Details, _ = redact.Value(details).(map[string]any)
			break
		}
	}
	return result
}

// errorRecords lists the nested error objects, outermost first.
func errorRecords(value any, depth int) []map[string]any {
	record, ok := value.(map[string]any)
	if !ok || depth > 8 {
		return nil
	}
	records := []map[string]any{record}
	for _, key := range []string{"error", "cause", "data"} {
		records = append(records, errorRecords(record[key], depth+1)...)
	}
	return records
}

func codeFrom(records []map[string]any) string {
	for _, record := range records {
		direct := ""
		for _, key := range []string{"code", "error_code", "errorCode", "type"} {
			if direct = canonicalCode(record[key]); direct != "" {
				break
			}
		}
		if direct != "" && direct != generated.ErrorCodeOther {
			return direct
		}
		if name := canonicalCode(record["name"]); name != "" && name != generated.ErrorCodeOther {
			return name
		}
		if direct != "" {
			return direct
		}
	}
	return ""
}

func messageFrom(records []map[string]any, text, code string) string {
	message := firstText(records, "message", "description", "reason")
	if message != "" && canonicalCode(message) != code {
		return message
	}
	if canonicalCode(text) == "" && strings.TrimSpace(text) != "" {
		return strings.TrimSpace(text)
	}
	return Message(code)
}

func firstText(records []map[string]any, keys ...string) string {
	for _, record := range records {
		for _, key := range keys {
			if text, ok := record[key].(string); ok && text != "" {
				return text
			}
		}
	}
	return ""
}

var messages = map[string]string{
	generated.ErrorCodeNotImplemented:        "NWC wallet service does not implement this method.",
	generated.ErrorCodeRestricted:            "NWC wallet service restricted this request.",
	generated.ErrorCodeUnauthorized:          "NWC wallet service rejected authorization.",
	generated.ErrorCodeForbidden:             "The host application did not authorize this request.",
	generated.ErrorCodeRateLimited:           "NWC wallet service rate limited this request.",
	generated.ErrorCodeQuotaExceeded:         "NWC wallet service quota was exceeded.",
	generated.ErrorCodeInternal:              "NWC wallet service returned an internal error.",
	generated.ErrorCodeUnsupportedEncryption: "NWC wallet service does not support the required encryption mode.",
	generated.ErrorCodeOther:                 "NWC wallet service returned an unknown error.",
	generated.ErrorCodeNotFound:              "NWC wallet service could not find the requested resource.",
	generated.ErrorCodeTimeout:               "NWC wallet service request timed out.",
	generated.ErrorCodeInvalidRequest:        "OpenReceive sent an invalid NWC wallet request.",
	generated.ErrorCodeWalletUnavailable:     "NWC wallet service is unavailable.",
	generated.ErrorCodeInvoiceExpired:        "NWC wallet reported that the invoice is expired.",
	generated.ErrorCodeUnsupportedMethod:     "NWC wallet service does not support the requested method.",
	generated.ErrorCodeConflict:              "NWC wallet service reported a conflicting request.",
}

// Message is the fixed sentence for a code. It is safe to show to a payer.
func Message(code string) string { return messages[code] }
