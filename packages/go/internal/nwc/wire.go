package nwc

import (
	"bytes"
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/money"
)

// What is wrong with an invoice request, for errors.Is.
var (
	ErrDescriptionConflict = errors.New("description and description_hash cannot both be set")
	ErrDescriptionHash     = errors.New("description_hash must be 64 hex characters")
	ErrMetadataTooLarge    = errors.New("metadata is too large")
)

// The transaction states OpenReceive reads.
const (
	StatePending  = "pending"
	StateSettled  = "settled"
	StateExpired  = "expired"
	StateFailed   = "failed"
	StateAccepted = "accepted"
)

// InvoiceRequest asks the wallet for one invoice.
type InvoiceRequest struct {
	AmountMsats     int64
	Description     string
	DescriptionHash string
	ExpirySeconds   int64
	Metadata        map[string]any
}

// Params checks the request and maps it to the NIP-47 make_invoice params.
func (r InvoiceRequest) Params() (map[string]any, error) {
	if r.Description != "" && r.DescriptionHash != "" {
		return nil, ErrDescriptionConflict
	}
	if err := money.CheckMsats(r.AmountMsats); err != nil {
		return nil, err
	}
	params := map[string]any{"amount": r.AmountMsats}
	if r.Description != "" {
		params["description"] = r.Description
	}
	if r.DescriptionHash != "" {
		if !isHex64(r.DescriptionHash) {
			return nil, ErrDescriptionHash
		}
		params["description_hash"] = r.DescriptionHash
	}
	if r.ExpirySeconds > 0 {
		params["expiry"] = r.ExpirySeconds
	}
	if r.Metadata != nil {
		size, err := EncodedSize(r.Metadata)
		if err != nil {
			return nil, errors.New("metadata must be plain JSON values")
		}
		if size > generated.NWCMetadataMaxBytes {
			return nil, ErrMetadataTooLarge
		}
		params["metadata"] = r.Metadata
	}
	return params, nil
}

// EncodedSize is the number of bytes value takes on the wire. It counts UTF-8
// bytes, and it does not escape <, > and &, which other engines do not either.
func EncodedSize(value any) (int, error) {
	encoded, err := encodeJSON(value)
	return len(encoded), err
}

func encodeJSON(value any) ([]byte, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(out.Bytes(), []byte("\n")), nil
}

// Invoice is the wallet's answer to an InvoiceRequest. A zero time means the
// wallet did not report one.
type Invoice struct {
	Invoice     string `json:"invoice"`
	PaymentHash string `json:"payment_hash"`
	AmountMsats int64  `json:"amount_msats"`
	CreatedAt   int64  `json:"created_at,omitempty"`
	ExpiresAt   int64  `json:"expires_at,omitempty"`
}

// ParseInvoice normalizes a make_invoice result. Any missing or malformed part
// is an error: an invoice this engine cannot track is never shown to a payer.
func ParseInvoice(raw json.RawMessage) (Invoice, error) {
	fields, ok := decodeObject(unwrapResult(raw))
	if !ok {
		return Invoice{}, errors.New("make_invoice did not return an object")
	}
	invoice := Invoice{}
	if invoice.Invoice, ok = fields["invoice"].(string); !ok || invoice.Invoice == "" {
		return Invoice{}, errors.New("make_invoice returned no invoice")
	}
	hash, _ := first(fields, "payment_hash", "paymentHash").(string)
	invoice.PaymentHash = strings.ToLower(hash)
	if !IsPaymentHash(invoice.PaymentHash) {
		return Invoice{}, errors.New("make_invoice returned no valid payment hash")
	}
	amount := first(fields, "amount_msats", "amount")
	if amount == nil {
		return Invoice{}, errors.New("make_invoice returned no amount")
	}
	var err error
	if invoice.AmountMsats, err = integer(amount); err != nil {
		return Invoice{}, errors.New("make_invoice returned an unreadable amount")
	}
	if invoice.CreatedAt, err = unixSeconds(first(fields, "created_at", "createdAt")); err != nil {
		return Invoice{}, errors.New("make_invoice returned an unreadable created_at")
	}
	if invoice.ExpiresAt, err = unixSeconds(first(fields, "expires_at", "expiresAt")); err != nil {
		return Invoice{}, errors.New("make_invoice returned an unreadable expires_at")
	}
	return invoice, nil
}

// HistoryRequest asks for one page of the wallet's incoming payments. Zero
// From and Until leave that side open.
type HistoryRequest struct {
	From   int64
	Until  int64
	Limit  int
	Offset int
	Unpaid bool
}

// Params maps the request to the NIP-47 list_transactions params.
func (r HistoryRequest) Params() (map[string]any, error) {
	if r.Limit <= 0 {
		return nil, errors.New("limit must be a positive integer")
	}
	params := map[string]any{"type": "incoming", "limit": r.Limit, "offset": r.Offset, "from": r.From}
	if r.Until > 0 {
		params["until"] = r.Until
	}
	if r.Unpaid {
		params["unpaid"] = true
	}
	return params, nil
}

// Transaction is one normalized row of the wallet's history. A zero number
// means the wallet did not report that field.
type Transaction struct {
	Type          string `json:"type,omitempty"`
	Invoice       string `json:"invoice,omitempty"`
	PaymentHash   string `json:"payment_hash,omitempty"`
	AmountMsats   int64  `json:"amount_msats,omitempty"`
	State         string `json:"transaction_state,omitempty"`
	CreatedAt     int64  `json:"created_at,omitempty"`
	ExpiresAt     int64  `json:"expires_at,omitempty"`
	SettledAt     int64  `json:"settled_at,omitempty"`
	FeesPaidMsats int64  `json:"fees_paid_msats,omitempty"`
	Preimage      string `json:"preimage,omitempty"`
}

// Page is one page of history. Skipped counts rows that could not be read, and
// SkippedHashes holds the payment hashes that were still readable in them.
type Page struct {
	Transactions  []Transaction
	Skipped       int
	SkippedHashes []string
}

// Rows is how many rows the wallet sent, readable or not.
func (p Page) Rows() int { return len(p.Transactions) + p.Skipped }

// MayHide reports whether a skipped row could be one of the payments the
// caller is looking for. A page like that settles what it shows, and proves
// nothing absent.
func (p Page) MayHide(expected func(paymentHash string) bool) bool {
	if p.Skipped > len(p.SkippedHashes) {
		return true
	}
	for _, hash := range p.SkippedHashes {
		if expected(hash) {
			return true
		}
	}
	return false
}

// ParsePage normalizes a list_transactions result. A shape it does not know is
// an error and not an empty page: an empty history closes unpaid attempts.
func ParsePage(raw json.RawMessage) (Page, error) {
	unwrapped := unwrapResult(raw)
	rows, err := historyRows(unwrapped)
	if err != nil {
		return Page{}, err
	}
	page := Page{Transactions: make([]Transaction, 0, len(rows))}
	for _, row := range rows {
		fields, isObject := decodeObject(row)
		if isObject {
			if transaction, err := parseTransaction(fields); err == nil {
				page.Transactions = append(page.Transactions, transaction)
				continue
			}
			if hash, ok := first(fields, "payment_hash", "paymentHash").(string); ok {
				if hash = strings.ToLower(strings.TrimSpace(hash)); IsPaymentHash(hash) {
					page.SkippedHashes = append(page.SkippedHashes, hash)
				}
			}
		}
		page.Skipped++
	}
	if len(page.Transactions) == 0 && page.Skipped > 0 {
		return Page{}, errors.New("list_transactions returned no usable rows")
	}
	return page, nil
}

func historyRows(raw json.RawMessage) ([]json.RawMessage, error) {
	text := bytes.TrimSpace(raw)
	var rows []json.RawMessage
	switch {
	case len(text) == 0, bytes.Equal(text, []byte("null")):
		return nil, nil
	case text[0] == '[':
		if json.Unmarshal(text, &rows) == nil {
			return rows, nil
		}
	case text[0] == '{':
		var fields map[string]json.RawMessage
		if json.Unmarshal(text, &fields) != nil {
			break
		}
		if len(fields) == 0 {
			return nil, nil
		}
		list := bytes.TrimSpace(fields["transactions"])
		if len(list) > 0 && list[0] == '[' && json.Unmarshal(list, &rows) == nil {
			return rows, nil
		}
	}
	return nil, errors.New("list_transactions returned an unrecognized result shape")
}

// ParseTransaction normalizes the transaction inside a notification.
func ParseTransaction(raw json.RawMessage) (Transaction, error) {
	fields, ok := decodeObject(raw)
	if !ok {
		return Transaction{}, errors.New("the transaction is not an object")
	}
	return parseTransaction(fields)
}

func parseTransaction(fields map[string]any) (Transaction, error) {
	var transaction Transaction
	var err error
	if transaction.Type, err = optionalString(fields["type"]); err != nil {
		return Transaction{}, err
	}
	if transaction.Invoice, err = optionalString(fields["invoice"]); err != nil {
		return Transaction{}, err
	}
	if transaction.Preimage, err = optionalString(fields["preimage"]); err != nil {
		return Transaction{}, err
	}
	// No hash is fine: another app of the same wallet may have made this row.
	// A hash that is not 64 hex characters is a row this engine cannot read.
	hash, err := optionalString(first(fields, "payment_hash", "paymentHash"))
	if err != nil {
		return Transaction{}, err
	}
	if transaction.PaymentHash = strings.ToLower(hash); hash != "" && !IsPaymentHash(transaction.PaymentHash) {
		return Transaction{}, errors.New("payment_hash must be 64 hexadecimal characters")
	}
	for _, field := range []struct {
		target *int64
		read   func(any) (int64, error)
		names  []string
	}{
		{&transaction.AmountMsats, integer, []string{"amount_msats", "amount"}},
		{&transaction.CreatedAt, unixSeconds, []string{"created_at", "createdAt"}},
		{&transaction.ExpiresAt, unixSeconds, []string{"expires_at", "expiresAt"}},
		{&transaction.SettledAt, unixSeconds, []string{"settled_at", "settledAt"}},
		{&transaction.FeesPaidMsats, integer, []string{"fees_paid", "feesPaid"}},
	} {
		if *field.target, err = field.read(first(fields, field.names...)); err != nil {
			return Transaction{}, err
		}
	}
	transaction.State = transactionState(fields)
	return transaction, nil
}

// transactionState lowercases a known state. A wallet that says "paid" only
// with a boolean gives "settled". Anything else is no state.
func transactionState(fields map[string]any) string {
	if raw, ok := first(fields, "transaction_state", "transactionState", "state").(string); ok {
		switch state := strings.ToLower(raw); state {
		case StatePending, StateSettled, StateExpired, StateFailed, StateAccepted:
			return state
		}
	}
	if fields["settled"] == true || fields["paid"] == true {
		return StateSettled
	}
	return ""
}

// unwrapResult strips one {"result": …} envelope.
func unwrapResult(raw json.RawMessage) json.RawMessage {
	var envelope map[string]json.RawMessage
	if json.Unmarshal(raw, &envelope) == nil {
		if result, ok := envelope["result"]; ok {
			return result
		}
	}
	return raw
}

// decodeObject reads a JSON object and keeps numbers as text, so no amount
// passes through a float.
func decodeObject(raw json.RawMessage) (map[string]any, bool) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var fields map[string]any
	if decoder.Decode(&fields) != nil || fields == nil {
		return nil, false
	}
	return fields, true
}

func first(fields map[string]any, names ...string) any {
	for _, name := range names {
		if value := fields[name]; value != nil {
			return value
		}
	}
	return nil
}

func optionalString(value any) (string, error) {
	switch typed := value.(type) {
	case nil:
		return "", nil
	case string:
		return typed, nil
	default:
		return "", errors.New("expected text")
	}
}

var errNotInteger = errors.New("expected a whole number")

// integer reads a whole number written as a number or as text. Nothing is 0.
// Every amount is read with it: 1500.5 is no amount, because money is exact.
func integer(value any) (int64, error) {
	var text string
	switch typed := value.(type) {
	case nil:
		return 0, nil
	case json.Number:
		text = typed.String()
	case string:
		text = strings.TrimPrefix(strings.TrimSpace(typed), "+")
		if strings.ContainsAny(text, ".eE") {
			return 0, errNotInteger
		}
	default:
		return 0, errNotInteger
	}
	if number, err := strconv.ParseInt(text, 10, 64); err == nil {
		return number, nil
	}
	// 1200.0 and 1.2e3 are whole numbers too.
	number, ok := exact(text)
	if !ok || !number.IsInt() || !number.Num().IsInt64() {
		return 0, errNotInteger
	}
	return number.Num().Int64(), nil
}

// unixSeconds reads a time the wallet sent, in seconds. Some wallets count in
// fractions of a second: 1717171717.5 is the second 1717171717. Everything else
// is read as integer reads it, so text must still be a whole number.
func unixSeconds(value any) (int64, error) {
	seconds, err := integer(value)
	number, isNumber := value.(json.Number)
	if err == nil || !isNumber {
		return seconds, err
	}
	fraction, ok := exact(number.String())
	if !ok || fraction.Sign() < 0 {
		return 0, errNotInteger
	}
	whole := new(big.Int).Quo(fraction.Num(), fraction.Denom())
	if !whole.IsInt64() {
		return 0, errNotInteger
	}
	return whole.Int64(), nil
}

// exact reads a number without rounding it. The length and exponent limits stop
// 1e999999999 from asking for a gigabyte of zeros.
func exact(text string) (*big.Rat, bool) {
	mantissa, exponent, scientific := strings.Cut(strings.ToLower(text), "e")
	if len(mantissa) > 40 {
		return nil, false
	}
	if scientific {
		if power, err := strconv.Atoi(exponent); err != nil || power < -20 || power > 20 {
			return nil, false
		}
	}
	return new(big.Rat).SetString(text)
}
