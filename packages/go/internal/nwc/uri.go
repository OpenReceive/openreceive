// Package nwc is the receive-only wallet client: Nostr Wallet Connect (NIP-47)
// over a Nostr relay. It has no method that can spend.
//
// The cryptography is not written here. secp256k1 and BIP-340 signatures come
// from the btcsuite and decred packages, ChaCha20 from golang.org/x/crypto, and
// AES, HMAC and HKDF from the standard library. This package adds the framing
// of NIP-01, NIP-04 and NIP-44.
package nwc

import (
	"net/url"
	"regexp"
	"strings"
)

// CodeHelpURL is where a merchant gets a receive-only connection code.
const CodeHelpURL = "https://openreceive.org/get_a_nwc_code_to_receive_payments"

const uriScheme = "nostr+walletconnect"

// Connection is a parsed connection code. Its secret is reachable only inside
// this package, and no way of printing a Connection shows it.
type Connection struct {
	WalletPubkey string
	Relays       []string
	Lud16        string
	// Redacted is the code with the secret replaced.
	Redacted string

	secret string
}

// String never shows the secret.
func (c Connection) String() string { return c.Redacted }

// GoString never shows the secret.
func (c Connection) GoString() string { return "nwc.Connection{" + c.Redacted + "}" }

// URIError says what is wrong with a connection code without repeating it.
type URIError struct {
	Code     string
	Message  string
	Redacted string
}

func (e *URIError) Error() string { return e.Message }

// NewConnection builds a Connection from parts. Tests use it to reach a relay
// on this machine without TLS; a code from a merchant goes through ParseURI.
func NewConnection(walletPubkey, secret string, relays ...string) Connection {
	return Connection{WalletPubkey: walletPubkey, Relays: relays, secret: secret, Redacted: "nwc:test"}
}

// ParseURI reads a connection code. Both nostr+walletconnect://<pubkey>?… and
// nostr+walletconnect:<pubkey>?… are accepted.
func ParseURI(uri string) (Connection, error) {
	fail := func(code, message string) (Connection, error) {
		return Connection{}, &URIError{Code: code, Message: message, Redacted: RedactURI(uri)}
	}
	if strings.TrimSpace(uri) == "" {
		return Connection{}, &URIError{Code: "invalid_uri", Message: "Invalid NWC URI."}
	}
	scheme, rest, found := strings.Cut(uri, ":")
	if !found || !strings.EqualFold(scheme, uriScheme) {
		return fail("invalid_scheme", "NWC URI must use nostr+walletconnect.")
	}
	rest, _, _ = strings.Cut(rest, "#")
	written, query, _ := strings.Cut(rest, "?")
	wallet := strings.TrimLeft(written, "/")
	if wallet == "" {
		return fail("missing_wallet_pubkey", "NWC URI is missing the wallet public key.")
	}
	if !isHex64(wallet) {
		return fail("invalid_wallet_pubkey", "NWC wallet public key must be 64 hex characters.")
	}
	values := parseQuery(query)
	relays := values["relay"]
	if len(relays) == 0 {
		return fail("missing_relay", "NWC URI must include at least one relay.")
	}
	for _, relay := range relays {
		if !isRelayURL(relay) {
			return fail("invalid_relay", "NWC relay URLs must be valid wss URLs.")
		}
	}
	secrets := values["secret"]
	if len(secrets) == 0 || secrets[0] == "" {
		return fail("missing_secret", "NWC URI is missing the client secret.")
	}
	if len(secrets) != 1 || !isHex64(secrets[0]) {
		return fail("invalid_secret", "NWC client secret must be 64 hex characters.")
	}
	// A public key is the same key in either case. The wallet signs under the
	// lowercase one, and that is the one a reply's author is compared with.
	start := len(scheme) + 1 + len(written) - len(wallet)
	connection := Connection{
		WalletPubkey: strings.ToLower(wallet),
		Relays:       relays,
		Redacted:     RedactURI(uri[:start] + strings.ToLower(wallet) + uri[start+len(wallet):]),
		secret:       secrets[0],
	}
	for _, address := range values["lud16"] {
		if address != "" {
			connection.Lud16 = address
			break
		}
	}
	return connection, nil
}

// plainSecret finds the secret of a code that was pasted broken, such as one
// that lost its question mark.
var plainSecret = regexp.MustCompile(`(?i)(secret=)[^&#\s]*`)

// RedactURI replaces the value of every query pair whose decoded key is
// "secret". Every other byte stays as it was.
func RedactURI(uri string) string {
	return plainSecret.ReplaceAllString(redactQuery(uri), "${1}[REDACTED]")
}

func redactQuery(uri string) string {
	start := strings.IndexByte(uri, '?')
	if start < 0 {
		return uri
	}
	end := len(uri)
	if fragment := strings.IndexByte(uri[start:], '#'); fragment >= 0 {
		end = start + fragment
	}
	pairs := strings.Split(uri[start+1:end], "&")
	for i, pair := range pairs {
		key, _, found := strings.Cut(pair, "=")
		if found && strings.EqualFold(lenientUnescape(key), "secret") {
			pairs[i] = key + "=[REDACTED]"
		}
	}
	return uri[:start+1] + strings.Join(pairs, "&") + uri[end:]
}

// parseQuery keeps every pair it can read. Unlike url.ParseQuery it does not
// drop a pair for a stray percent sign or a semicolon.
func parseQuery(query string) map[string][]string {
	values := map[string][]string{}
	for _, pair := range strings.Split(query, "&") {
		if pair == "" {
			continue
		}
		key, value, _ := strings.Cut(pair, "=")
		key = lenientUnescape(key)
		values[key] = append(values[key], lenientUnescape(value))
	}
	return values
}

func lenientUnescape(text string) string {
	if plain, err := url.QueryUnescape(text); err == nil {
		return plain
	}
	return text
}

func isRelayURL(relay string) bool {
	parsed, err := url.Parse(relay)
	return err == nil && parsed.Scheme == "wss" && parsed.Hostname() != ""
}

func isHex64(text string) bool {
	if len(text) != 64 {
		return false
	}
	for i := 0; i < len(text); i++ {
		c := text[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') && (c < 'A' || c > 'F') {
			return false
		}
	}
	return true
}

// IsPaymentHash reports whether text is 64 lowercase hex characters.
func IsPaymentHash(text string) bool {
	return isHex64(text) && text == strings.ToLower(text)
}
