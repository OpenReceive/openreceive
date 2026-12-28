package nwc

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
)

// Info is what a wallet connection says it can do.
type Info struct {
	Methods       []string
	Encryption    []string
	Notifications []string
}

// Mode is the encryption this engine uses with the wallet, or "" when the
// wallet lists modes and none of them is one this engine speaks. A wallet that
// lists nothing gets the NIP-47 baseline, NIP-04.
func (i Info) Mode() string { return chooseMode(i.Encryption) }

// SpendMethods lists the advertised methods that could move money out.
func (i Info) SpendMethods() []string {
	var spend []string
	for _, method := range i.Methods {
		if slices.Contains(generated.NWCSpendMethods, method) {
			spend = append(spend, method)
		}
	}
	return spend
}

// CanReceive reports whether every method a checkout needs is advertised.
func (i Info) CanReceive() bool {
	for _, method := range generated.NWCRequiredReceiveMethods {
		if !slices.Contains(i.Methods, method) {
			return false
		}
	}
	return true
}

// ParseInfo normalizes the spellings wallets use for an info answer. Listed
// says whether the answer had a list of methods at all.
func ParseInfo(raw json.RawMessage) (info Info, listed bool) {
	fields, ok := decodeObject(unwrapResult(raw))
	if !ok {
		return Info{}, false
	}
	methods := first(fields, "methods", "capabilities", "supported_methods", "supportedMethods")
	for _, name := range stringList(methods) {
		info.Methods = append(info.Methods, methodName(name))
	}
	info.Encryption = stringList(first(fields, "encryption", "encryptions"))
	info.Notifications = stringList(fields["notifications"])
	return info, methods != nil
}

func chooseMode(modes []string) string {
	if len(modes) == 0 {
		return ModeNIP04
	}
	canonical := make([]string, len(modes))
	for i, mode := range modes {
		canonical[i] = strings.NewReplacer("-", "_", " ", "_").Replace(strings.ToLower(mode))
		switch canonical[i] {
		case "nip44", "nip_44":
			canonical[i] = ModeNIP44
		case "nip_04":
			canonical[i] = ModeNIP04
		}
	}
	for _, mode := range generated.NWCEncryptionModes {
		if slices.Contains(canonical, mode) {
			return mode
		}
	}
	return ""
}

// stringList reads ["a", "b"], "a b" and "a,b".
func stringList(value any) []string {
	var items []string
	switch typed := value.(type) {
	case string:
		items = strings.FieldsFunc(typed, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' || r == '\n' || r == '\r' })
	case []any:
		for _, item := range typed {
			if text, ok := item.(string); ok && strings.TrimSpace(text) != "" {
				items = append(items, strings.TrimSpace(text))
			}
		}
	}
	return items
}

var (
	camelBoundary = regexp.MustCompile(`([a-z0-9])([A-Z])`)
	separators    = regexp.MustCompile(`[-\s]+`)
)

func methodName(name string) string {
	name = camelBoundary.ReplaceAllString(strings.TrimSpace(name), "${1}_${2}")
	return strings.ToLower(separators.ReplaceAllString(name, "_"))
}
