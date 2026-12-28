package openreceivehttp

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
)

// FuzzRequestBody sends any body through the checks every route starts with.
// What passes them is bounded and clean.
func FuzzRequestBody(f *testing.F) {
	for _, body := range []string{
		`{"reference":"order","payment_hash":"` + strings.Repeat("A", 64) + `","memo":"hi","metadata":{"a":1}}`,
		`{"reference":" x ","memo":5,"metadata":null}`, `{"reference":"a","reference":"b"}`, `{"Reference":"a"}`,
		`{"amount_msats":1}`, `[]`, `null`, ``, "\xff", `{"reference":"\ud800"}`, `{"reference":"a"}{}`,
	} {
		f.Add(body)
	}
	allowed := []string{"reference", "payment_hash", "memo", "metadata"}
	f.Fuzz(func(t *testing.T, body string) {
		request := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		sent, err := readFields(httptest.NewRecorder(), request, allowed)
		if err == nil {
			var reference, hash, memo string
			if reference, err = sent.reference(); err == nil && (reference == "" || utf8.RuneCountInString(reference) > maxReference || reference != strings.TrimSpace(reference)) {
				t.Fatalf("reference %q", reference)
			}
			if hash, err = sent.paymentHash(); err == nil && (len(hash) != 64 || hash != strings.ToLower(hash)) {
				t.Fatalf("hash %q", hash)
			}
			if memo, err = sent.memo("shop"); err == nil && (memo == "" || utf8.RuneCountInString(memo) > maxMemo) {
				t.Fatalf("memo %q", memo)
			}
			_, err = sent.metadata()
		}
		if err != nil {
			if failure := openreceive.AsError(err); failure.Status < 400 || failure.Status > 499 || failure.Code != openreceive.CodeInvalidRequest {
				t.Fatalf("a bad body is answered with %d %s", failure.Status, failure.Code)
			}
		}
	})
}
