// Package redact removes credentials from text that leaves the engine: error
// messages, log lines and diagnostic values.
package redact

import (
	"regexp"
	"strings"
)

var (
	walletURI = regexp.MustCompile("(?i)nostr\\+walletconnect:[^\\s\"'`<>]+")
	swapURI   = regexp.MustCompile("(?i)lightning\\+swapconnect:[^\\s\"'`<>]+")
	queryPair = regexp.MustCompile(`(?i)((?:key|secret|client_secret|provider_token|api_key|apikey|token|preimage)=)[^&\s"'<>]+`)
	notAlnum  = regexp.MustCompile(`[^a-z0-9]`)
)

// sensitiveKeys names the fields whose whole value is a secret, or is enough
// to pay or recover someone else's payment.
var sensitiveKeys = map[string]bool{
	"secret": true, "clientsecret": true, "providertoken": true, "apikey": true,
	"key": true, "token": true, "preimage": true, "invoice": true, "bolt11": true,
	"swapdata": true, "authorization": true, "password": true, "nwc": true,
	"nwcuri": true, "lscuri": true,
}

// Text replaces connection codes and credential query pairs inside a string.
func Text(text string) string {
	text = walletURI.ReplaceAllString(text, "[REDACTED_NWC]")
	text = swapURI.ReplaceAllString(text, "[REDACTED_LSC]")
	return queryPair.ReplaceAllString(text, "${1}[REDACTED]")
}

// Line is Text on one log line, cut to a readable length.
func Line(text string) string {
	line := strings.Join(strings.Fields(Text(text)), " ")
	const longest = 500
	if len(line) > longest {
		line = strings.ToValidUTF8(line[:longest], "") + "..."
	}
	return line
}

// Value returns a copy of decoded JSON with every sensitive field replaced.
func Value(value any) any {
	switch typed := value.(type) {
	case string:
		return Text(typed)
	case []any:
		items := make([]any, len(typed))
		for i, item := range typed {
			items[i] = Value(item)
		}
		return items
	case map[string]any:
		fields := make(map[string]any, len(typed))
		for key, item := range typed {
			if sensitiveKeys[notAlnum.ReplaceAllString(strings.ToLower(key), "")] {
				fields[key] = "[REDACTED]"
			} else {
				fields[key] = Value(item)
			}
		}
		return fields
	default:
		return value
	}
}
