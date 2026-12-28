package openreceivehttp

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
)

const (
	maxBody      = 64 << 10
	maxReference = 200
	maxMemo      = 500
)

// refuse is a refusal whose status is not the usual one of its code.
func refuse(status int, code openreceive.ErrorCode, message string) *openreceive.Error {
	return &openreceive.Error{Code: code, Message: message, Status: status}
}

func invalid(message string) *openreceive.Error {
	return refuse(http.StatusBadRequest, openreceive.CodeInvalidRequest, message)
}

type fields map[string]json.RawMessage

// readFields reads a request body and refuses, before anything asks the database
// or the wallet, whatever no checkout sends.
func readFields(w http.ResponseWriter, r *http.Request, allowed []string) (fields, error) {
	tooLarge := refuse(http.StatusRequestEntityTooLarge, openreceive.CodeInvalidRequest, "Request body is too large.")
	if r.ContentLength > maxBody {
		return nil, tooLarge
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if _, over := errors.AsType[*http.MaxBytesError](err); over {
		return nil, tooLarge
	}
	// A browser says when another site sent the request. A form on such a site
	// cannot send JSON, and a script there needs a permission this API never
	// gives.
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
		return nil, refuse(http.StatusForbidden, openreceive.CodeForbidden, "Cross-site requests are not accepted.")
	}
	media, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	if !strings.EqualFold(strings.TrimSpace(media), "application/json") {
		return nil, refuse(http.StatusUnsupportedMediaType, openreceive.CodeInvalidRequest, "Request content type must be application/json.")
	}
	body := fields{}
	if len(strings.TrimSpace(string(raw))) > 0 || err != nil {
		if err != nil || json.Unmarshal(raw, &body) != nil || body == nil {
			return nil, invalid("Request body must be a JSON object.")
		}
	}
	for _, price := range []string{"amount", "amount_msats"} {
		if _, sent := body[price]; sent {
			return nil, invalid("This route does not accept a payer-supplied amount; the host resolves its order price.")
		}
	}
	for name := range body {
		if !slices.Contains(allowed, name) {
			return nil, invalid("Unexpected request field for this route: " + name + ".")
		}
	}
	return body, nil
}

// text is a trimmed text field, or "" for one that is missing or not text.
func (f fields) text(name string) string {
	var value string
	if json.Unmarshal(f[name], &value) != nil {
		return ""
	}
	return strings.TrimSpace(value)
}

func (f fields) required(name string) (string, error) {
	value := f.text(name)
	if value == "" {
		return "", invalid(name + " is required.")
	}
	return value, nil
}

func (f fields) reference() (string, error) {
	reference, err := f.required("reference")
	if err == nil && utf8.RuneCountInString(reference) > maxReference {
		return "", invalid("reference must be " + strconv.Itoa(maxReference) + " characters or fewer.")
	}
	return reference, err
}

func (f fields) paymentHash() (string, error) {
	hash, err := f.required("payment_hash")
	if err != nil {
		return "", err
	}
	hash = strings.ToLower(hash)
	if len(hash) != 64 || strings.Trim(hash, "0123456789abcdef") != "" {
		return "", invalid("payment_hash must be 64 hexadecimal characters.")
	}
	return hash, nil
}

// memo is what the invoice says: the payer's page may write it, and otherwise
// the application's description stands.
func (f fields) memo(description string) (string, error) {
	memo := f.text("memo")
	if memo == "" {
		return description, nil
	}
	if utf8.RuneCountInString(memo) > maxMemo {
		return "", invalid("memo must be " + strconv.Itoa(maxMemo) + " characters or fewer.")
	}
	return memo, nil
}

func (f fields) metadata() (map[string]any, error) {
	raw, sent := f["metadata"]
	if !sent {
		return nil, nil
	}
	var metadata map[string]any
	if json.Unmarshal(raw, &metadata) != nil || metadata == nil {
		return nil, invalid("metadata must be an object.")
	}
	return metadata, nil
}
