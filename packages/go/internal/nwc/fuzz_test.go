package nwc

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func FuzzParseURI(f *testing.F) {
	wallet, secret := strings.Repeat("a", 64), strings.Repeat("b", 64)
	f.Add("nostr+walletconnect://" + wallet + "?relay=wss%3A%2F%2Frelay.example.com&secret=" + secret)
	f.Add("nostr+walletconnect://" + wallet + "?secret=" + secret + "&relay=wss://a&relay=wss://b&lud16=a%40b.c")
	f.Add("nostr+walletconnect:" + wallet + "?relay=%zz&secret=")
	f.Add("NOSTR+WALLETCONNECT://%FF?&&=&secret")
	f.Fuzz(func(t *testing.T, uri string) {
		connection, err := ParseURI(uri)
		if err != nil {
			// A secret in a code that is refused must not come back out.
			refusal, ours := errors.AsType[*URIError](err)
			if !ours || refusal.Code == "" {
				t.Fatalf("%v", err)
			}
			if _, value, found := strings.Cut(uri, "secret="); found && isHex64(value) && strings.Count(uri, value) == 1 && strings.Contains(refusal.Error()+refusal.Redacted, value) {
				t.Fatalf("the refusal repeats the secret: %q %q", refusal, refusal.Redacted)
			}
			return
		}
		if !isHex64(connection.WalletPubkey) || !isHex64(connection.secret) || len(connection.Relays) == 0 {
			t.Fatalf("an incomplete code was accepted: %#v", connection)
		}
		if connection.WalletPubkey != connection.secret && strings.Contains(strings.ToLower(fmt.Sprintf("%v %+v %#v", connection, connection, connection)), strings.ToLower(connection.secret)) &&
			strings.Count(strings.ToLower(uri), strings.ToLower(connection.secret)) == 1 {
			t.Fatalf("printing the code shows its secret: %#v", connection)
		}
	})
}

// FuzzWalletReplies feeds the decoders what a wallet might send. They may refuse
// it. They may not panic, or pass on a row that the engine could misread.
func FuzzWalletReplies(f *testing.F) {
	for _, name := range []string{"nwc-request-response.json", "settlement-detection.json", "wallet-scan-truncation.json"} {
		var file struct {
			Cases []map[string]json.RawMessage `json:"cases"`
		}
		if data, err := os.ReadFile(vectors.Path(f, name)); err != nil || json.Unmarshal(data, &file) != nil {
			f.Fatal(name, err)
		}
		for _, c := range file.Cases {
			for _, field := range []string{"raw_response", "transaction", "wallet_transaction"} {
				if raw, found := c[field]; found {
					f.Add([]byte(raw))
				}
			}
		}
	}
	f.Add([]byte(`{"transactions":[{"payment_hash":5},{"amount":1e400},null,[]]}`))
	f.Add([]byte(`{"result":{"result":{"invoice":"","amount":-1}}}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		if !json.Valid(data) {
			return // the transport hands on valid JSON only
		}
		if invoice, err := ParseInvoice(data); err == nil && (!IsPaymentHash(invoice.PaymentHash) || invoice.Invoice == "" || invoice.AmountMsats < 0) {
			t.Fatalf("an unusable invoice was accepted: %+v", invoice)
		}
		page, err := ParsePage(data)
		if err != nil {
			return
		}
		for _, row := range page.Transactions {
			// A row of another app may have no hash. It matches no attempt.
			if row.PaymentHash != "" && !IsPaymentHash(row.PaymentHash) || row.AmountMsats < 0 || row.CreatedAt < 0 || row.SettledAt < 0 || !utf8.ValidString(row.State) {
				t.Fatalf("an unusable row was accepted: %+v", row)
			}
		}
	})
}
