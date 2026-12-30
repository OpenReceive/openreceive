package nwc

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func TestURIVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name     string `json:"name"`
			URI      string `json:"uri"`
			Expected *struct {
				WalletPubkey  string   `json:"wallet_pubkey"`
				Relays        []string `json:"relays"`
				SecretPresent bool     `json:"secret_present"`
				Lud16         *string  `json:"lud16"`
				Redacted      string   `json:"redacted"`
			} `json:"expected"`
			ExpectedError string `json:"expected_error"`
		} `json:"cases"`
	}
	vectors.Load(t, "nwc-uri-parse.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		connection, err := ParseURI(c.URI)
		if c.Expected == nil {
			var parse *URIError
			if !errors.As(err, &parse) || parse.Code != c.ExpectedError {
				t.Errorf("%s: %v, want %s", c.Name, err, c.ExpectedError)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		lud16 := ""
		if c.Expected.Lud16 != nil {
			lud16 = *c.Expected.Lud16
		}
		if connection.WalletPubkey != c.Expected.WalletPubkey || !slices.Equal(connection.Relays, c.Expected.Relays) ||
			(connection.secret != "") != c.Expected.SecretPresent || connection.Lud16 != lud16 || connection.Redacted != c.Expected.Redacted {
			t.Errorf("%s: %#v", c.Name, connection)
		}
		for _, printed := range []string{fmt.Sprint(connection), fmt.Sprintf("%+v", connection), fmt.Sprintf("%#v", connection)} {
			if strings.Contains(printed, connection.secret) {
				t.Errorf("%s: printing the connection shows its secret", c.Name)
			}
		}
	}
}

func TestURIRefusals(t *testing.T) {
	wallet, secret := strings.Repeat("a", 64), strings.Repeat("b", 64)
	relay := "relay=wss%3A%2F%2Frelay.example.com"
	for uri, code := range map[string]string{
		"":                     "invalid_uri",
		"   ":                  "invalid_uri",
		"https://example.com/": "invalid_scheme",
		"nostr+walletconnect://?" + relay + "&secret=" + secret:                                        "missing_wallet_pubkey",
		"nostr+walletconnect://abc?" + relay + "&secret=" + secret:                                     "invalid_wallet_pubkey",
		"nostr+walletconnect://" + wallet + "?secret=" + secret:                                        "missing_relay",
		"nostr+walletconnect://" + wallet + "?relay=ws%3A%2F%2Fexample.com&secret=" + secret:           "invalid_relay",
		"nostr+walletconnect://" + wallet + "?relay=wss%3A%2F%2F&secret=" + secret:                     "invalid_relay",
		"nostr+walletconnect://" + wallet + "?" + relay + "&secret=":                                   "missing_secret",
		"nostr+walletconnect://" + wallet + "?" + relay + "&secret=zz":                                 "invalid_secret",
		"nostr+walletconnect://" + wallet + "?" + relay + "&secret=" + secret + "&secret=" + secret:    "invalid_secret",
		"nostr+walletconnect://" + wallet + "?" + relay + "&" + relay + "&%73ecret=" + secret + "#x=1": "",
	} {
		_, err := ParseURI(uri)
		var parse *URIError
		if code == "" {
			if err != nil {
				t.Errorf("%s: %v", uri, err)
			}
			continue
		}
		if !errors.As(err, &parse) || parse.Code != code {
			t.Errorf("%s: got %v, want %s", uri, err, code)
			continue
		}
		if strings.Contains(parse.Error()+parse.Redacted, secret) {
			t.Errorf("%s: the error shows the secret", code)
		}
	}
}

// A public key is the same key in either case, and the wallet signs under the
// lowercase one. Nothing else of the code changes.
func TestAnUppercaseWalletKeyIsReadAsLowercase(t *testing.T) {
	wallet, rest := strings.Repeat("AB", 32), "?relay=wss%3A%2F%2Frelay.example.com&lud16=Me%40Example.com&secret="
	for _, prefix := range []string{"nostr+walletconnect://", "nostr+walletconnect:", "NOSTR+WALLETCONNECT:///"} {
		connection, err := ParseURI(prefix + wallet + rest + strings.Repeat("B", 64) + "#Top")
		want := prefix + strings.ToLower(wallet) + rest + "[REDACTED]#Top"
		if err != nil || connection.WalletPubkey != strings.ToLower(wallet) || connection.Redacted != want || connection.Lud16 != "Me@Example.com" {
			t.Errorf("%s: %#v, %v", prefix, connection, err)
		}
	}
}

func TestInfoVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name     string          `json:"name"`
			Raw      json.RawMessage `json:"raw_info"`
			Expected struct {
				Methods    []string `json:"methods"`
				Encryption string   `json:"encryption"`
				Spend      bool     `json:"spend_capability_advertised"`
				Ready      bool     `json:"receive_checkout_ready"`
				Warnings   []string `json:"warning_methods"`
			} `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "nwc-info.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		info, listed := ParseInfo(c.Raw)
		if !listed || !slices.Equal(info.Methods, c.Expected.Methods) || info.Mode() != c.Expected.Encryption ||
			(len(info.SpendMethods()) > 0) != c.Expected.Spend || info.CanReceive() != c.Expected.Ready ||
			!slices.Equal(info.SpendMethods(), c.Expected.Warnings) {
			t.Errorf("%s: %+v", c.Name, info)
		}
	}
	if mode := (Info{Encryption: []string{"nip99"}}).Mode(); mode != "" {
		t.Errorf("an unknown mode was read as %q", mode)
	}
}

func TestRequestResponseVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name             string          `json:"name"`
			Method           string          `json:"method"`
			Request          json.RawMessage `json:"openreceive_request"`
			ExpectedRequest  map[string]any  `json:"expected_nip47_request"`
			Response         json.RawMessage `json:"raw_response"`
			ExpectedResponse json.RawMessage `json:"expected_openreceive_response"`
			ExpectedError    bool            `json:"expected_error"`
			ExpectedSkipped  int             `json:"expected_skipped_rows"`
		} `json:"cases"`
	}
	vectors.Load(t, "nwc-request-response.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		var params map[string]any
		var response any
		var err error
		switch c.Method {
		case "make_invoice":
			var request struct {
				AmountMsats     int64          `json:"amount_msats"`
				Description     string         `json:"description"`
				DescriptionHash string         `json:"description_hash"`
				Expiry          int64          `json:"expiry"`
				Metadata        map[string]any `json:"metadata"`
			}
			decode(t, c.Request, &request)
			params, err = InvoiceRequest{request.AmountMsats, request.Description, request.DescriptionHash, request.Expiry, request.Metadata}.Params()
			if err != nil {
				t.Errorf("%s: %v", c.Name, err)
			}
			response, err = ParseInvoice(c.Response)
		case "list_transactions":
			var request struct {
				From   *int64 `json:"from"`
				Until  int64  `json:"until"`
				Limit  int    `json:"limit"`
				Offset int    `json:"offset"`
				Unpaid bool   `json:"unpaid"`
			}
			decode(t, c.Request, &request)
			history := HistoryRequest{Until: request.Until, Limit: request.Limit, Offset: request.Offset, Unpaid: request.Unpaid}
			if request.From != nil {
				history.From = *request.From
			}
			if params, err = history.Params(); err != nil {
				t.Errorf("%s: %v", c.Name, err)
			}
			if request.From == nil {
				delete(params, "from") // this engine always names its window's start
			}
			var page Page
			page, err = ParsePage(c.Response)
			if page.Skipped != c.ExpectedSkipped {
				t.Errorf("%s: skipped %d rows, want %d", c.Name, page.Skipped, c.ExpectedSkipped)
			}
			response = map[string]any{"transactions": page.Transactions}
		default:
			t.Fatalf("%s: no mapping for %s", c.Name, c.Method)
		}
		if got := normalized(t, params); !reflect.DeepEqual(got, normalized(t, c.ExpectedRequest)) {
			t.Errorf("%s: request %v, want %v", c.Name, got, c.ExpectedRequest)
		}
		if c.ExpectedError {
			if err == nil {
				t.Errorf("%s: the response was accepted", c.Name)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		var want any
		decode(t, c.ExpectedResponse, &want)
		if got := normalized(t, response); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: response %v, want %v", c.Name, got, want)
		}
	}
}

func TestInvoiceRequestVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name    string `json:"name"`
			Request struct {
				AmountMsats     int64  `json:"amount_msats"`
				Description     string `json:"description"`
				DescriptionHash string `json:"description_hash"`
				NoteLength      int    `json:"metadata_note_length"`
			} `json:"request"`
			Expected struct {
				Valid bool   `json:"valid"`
				Error string `json:"error"`
			} `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "make-invoice-validation.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	reasons := map[string]error{
		"description_conflict":     ErrDescriptionConflict,
		"invalid_description_hash": ErrDescriptionHash,
		"metadata_too_large":       ErrMetadataTooLarge,
	}
	for _, c := range file.Cases {
		request := InvoiceRequest{AmountMsats: c.Request.AmountMsats, Description: c.Request.Description, DescriptionHash: c.Request.DescriptionHash}
		if c.Request.NoteLength > 0 {
			request.Metadata = map[string]any{"note": strings.Repeat("x", c.Request.NoteLength)}
		}
		_, err := request.Params()
		if c.Expected.Valid != (err == nil) || (!c.Expected.Valid && !errors.Is(err, reasons[c.Expected.Error])) {
			t.Errorf("%s: %v", c.Name, err)
		}
	}
	// The limit counts bytes on the wire, so two-byte characters count twice.
	overhead, _ := EncodedSize(map[string]any{"note": ""})
	fits := strings.Repeat("é", (3900-overhead)/2)
	if _, err := (InvoiceRequest{AmountMsats: 1000, Metadata: map[string]any{"note": fits}}).Params(); err != nil {
		t.Errorf("metadata of exactly the limit was refused: %v", err)
	}
	if _, err := (InvoiceRequest{AmountMsats: 1000, Metadata: map[string]any{"note": fits + "é"}}).Params(); !errors.Is(err, ErrMetadataTooLarge) {
		t.Errorf("metadata over the limit: %v", err)
	}
}

func TestErrorVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name     string          `json:"name"`
			Raw      json.RawMessage `json:"raw_error"`
			Expected Error           `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "error-normalization.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		if got := ParseError(c.Raw); !reflect.DeepEqual(*got, c.Expected) {
			t.Errorf("%s: %+v, want %+v", c.Name, *got, c.Expected)
		}
	}
	if got := ParseError(json.RawMessage(`"UNAUTHORIZED"`)); got.Code != "UNAUTHORIZED" || got.Message == "UNAUTHORIZED" {
		t.Errorf("a bare code: %+v", got)
	}
	leaky := ParseError(json.RawMessage(`{"code":"INTERNAL","message":"bad nostr+walletconnect://x?secret=abc"}`))
	if strings.Contains(leaky.Error(), "abc") {
		t.Errorf("the error shows a connection code: %v", leaky)
	}
}

func TestIntegers(t *testing.T) {
	for text, want := range map[string]int64{
		`5`: 5, `"5"`: 5, `" 7 "`: 7, `1200.0`: 1200, `1.2e3`: 1200, `null`: 0, `-1`: -1, `9223372036854775807`: 9223372036854775807,
	} {
		if got, err := integer(first(map[string]any{"n": parse(t, text)}, "n")); err != nil || got != want {
			t.Errorf("%s: %d, %v", text, got, err)
		}
	}
	for _, text := range []string{`1.5`, `true`, `"x"`, `""`, `"1.0"`, `1e999999999`, `[1]`, `9223372036854775808`, `{}`} {
		if got, err := integer(parse(t, text)); err == nil {
			t.Errorf("%s was read as %d", text, got)
		}
	}
}

// A time may come with a fraction of a second and is read as its whole second.
// An amount with a fraction stays unreadable: money is exact.
func TestUnixSeconds(t *testing.T) {
	for text, want := range map[string]int64{
		`1717171717.5`: 1717171717, `1717175300.999`: 1717175300, `0.9`: 0, `17171717175e-1`: 1717171717, `1.7175e3`: 1717,
		`5`: 5, `"5"`: 5, `" 7 "`: 7, `1200.0`: 1200, `1.2e3`: 1200, `null`: 0, `9223372036854775807`: 9223372036854775807,
	} {
		if got, err := unixSeconds(parse(t, text)); err != nil || got != want {
			t.Errorf("%s: %d, %v", text, got, err)
		}
	}
	for _, text := range []string{
		`-1.5`, `-0.5`, `"1.5"`, `"1717171717.5"`, `true`, `"x"`, `""`, `[1]`, `{}`,
		`1e999999999`, `1.5e21`, `9223372036854775808`, `9223372036854775808.5`, `0.` + strings.Repeat("1", 40),
	} {
		if got, err := unixSeconds(parse(t, text)); err == nil {
			t.Errorf("%s was read as the time %d", text, got)
		}
	}

	hash := strings.Repeat("7a", 32)
	row := func(fields string) json.RawMessage {
		return json.RawMessage(`{"type":"incoming","payment_hash":"` + hash + `",` + fields + `}`)
	}
	times := `"created_at":1717171700.25,"expires_at":1717175300.999,"settled_at":1717171717.5`
	want := Transaction{Type: "incoming", PaymentHash: hash, AmountMsats: 150000, CreatedAt: 1717171700, ExpiresAt: 1717175300, SettledAt: 1717171717}
	// A row of the wallet's history, and the same row in a notification.
	page, err := ParsePage(json.RawMessage(`{"transactions":[` + string(row(`"amount":150000,`+times)) + `]}`))
	if err != nil || page.Skipped != 0 || len(page.Transactions) != 1 || page.Transactions[0] != want {
		t.Errorf("a history row: %+v, %v", page, err)
	}
	if got, err := ParseTransaction(row(`"amount":150000,` + times)); err != nil || got != want {
		t.Errorf("a notification: %+v, %v", got, err)
	}
	invoice, err := ParseInvoice(json.RawMessage(`{"invoice":"lnbc-fractional-times","payment_hash":"` + hash + `","amount":150000,"created_at":1717171700.25,"expires_at":1717175300.999}`))
	if err != nil || invoice.CreatedAt != 1717171700 || invoice.ExpiresAt != 1717175300 {
		t.Errorf("a new invoice: %+v, %v", invoice, err)
	}
	for _, amount := range []string{`"amount":150000.5`, `"amount_msats":150000.5`, `"amount":150000,"fees_paid":0.5`} {
		if got, err := ParseTransaction(row(amount + `,` + times)); err == nil {
			t.Errorf("%s was read as %+v", amount, got)
		}
		page, err := ParsePage(json.RawMessage(`{"transactions":[` + string(row(amount+`,`+times)) + `,` + string(row(`"amount":1,"settled_at":5`)) + `]}`))
		if err != nil || page.Skipped != 1 || !slices.Equal(page.SkippedHashes, []string{hash}) {
			t.Errorf("%s in a history row: %+v, %v", amount, page, err)
		}
	}
	if got, err := ParseInvoice(json.RawMessage(`{"invoice":"lnbc-fraction","payment_hash":"` + hash + `","amount":150000.5}`)); err == nil {
		t.Errorf("an invoice for a fraction of a millisat was read as %+v", got)
	}
}

func parse(t *testing.T, text string) any {
	t.Helper()
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

func decode(t *testing.T, raw json.RawMessage, target any) {
	t.Helper()
	if err := json.Unmarshal(raw, target); err != nil {
		t.Fatal(err)
	}
}

func normalized(t *testing.T, value any) any {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var plain any
	decode(t, encoded, &plain)
	return plain
}
