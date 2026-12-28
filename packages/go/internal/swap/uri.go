package swap

import (
	"errors"
	"net/url"
	"regexp"
	"strings"
)

const (
	uriScheme     = "lightning+swapconnect"
	maxURI        = 8192
	maxCredential = 2048
)

var (
	notInProviderID = regexp.MustCompile(`[^a-z0-9_-]+`)
	providerID      = regexp.MustCompile(`^[a-z0-9_][a-z0-9_-]{0,63}$`)
)

// ValidProviderID reports whether a name can be stored as a provider's id.
func ValidProviderID(name string) bool { return providerID.MatchString(name) }

// Connection is a parsed Lightning Swap Connect code. It holds credentials and
// prints without them.
type Connection struct {
	ProviderID string
	BaseURL    string
	key        string
	secret     string
}

// String names the provider.
func (c Connection) String() string { return "swap.Connection{" + c.ProviderID + "}" }

// GoString names the provider.
func (c Connection) GoString() string { return c.String() }

// ParseURI reads a lightning+swapconnect:// code. Its errors never repeat any
// part of the code.
func ParseURI(value string) (Connection, error) {
	text, err := credential(value, "LSC URI", maxURI)
	if err != nil {
		return Connection{}, err
	}
	parsed, err := url.Parse(text)
	if err != nil {
		return Connection{}, errors.New("LSC URI is not a valid absolute URI.")
	}
	host := strings.ToLower(parsed.Hostname())
	switch {
	case parsed.Scheme != uriScheme:
		return Connection{}, errors.New("LSC URI must use " + uriScheme + "://.")
	case parsed.User != nil:
		return Connection{}, errors.New("LSC URI must not use URI userinfo.")
	case host == "":
		return Connection{}, errors.New("LSC URI requires a provider hostname.")
	case strings.Contains(text, "#"):
		return Connection{}, errors.New("LSC URI must not contain a fragment.")
	}
	query, err := url.ParseQuery(parsed.RawQuery)
	if err != nil {
		return Connection{}, errors.New("LSC URI query encoding is invalid.")
	}
	for name := range query {
		if name != "key" && name != "secret" {
			return Connection{}, errors.New("LSC URI contains an unsupported query parameter.")
		}
	}
	var connection Connection
	for name, target := range map[string]*string{"key": &connection.key, "secret": &connection.secret} {
		if len(query[name]) != 1 {
			return Connection{}, errors.New("LSC URI requires exactly one " + name + " parameter.")
		}
		if *target, err = credential(query[name][0], "LSC URI "+name, maxCredential); err != nil {
			return Connection{}, err
		}
	}
	path := parsed.EscapedPath()
	if !strings.HasSuffix(path, "/") {
		path += "/"
	}
	address := host
	if strings.Contains(host, ":") {
		address = "[" + host + "]"
	}
	id := host
	if port := parsed.Port(); port != "" {
		address += ":" + port
		id += "-" + port
	}
	for segment := range strings.SplitSeq(path, "/") {
		if segment != "" {
			id += "-" + segment
		}
	}
	id = strings.Trim(notInProviderID.ReplaceAllString(strings.ToLower(id), "-"), "-")
	if connection.ProviderID = id[:min(len(id), 64)]; connection.ProviderID == "" {
		return Connection{}, errors.New("LSC URI could not derive a provider id.")
	}
	connection.BaseURL = "https://" + address + path
	return connection, nil
}

func credential(value, label string, longest int) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", errors.New(label + " must not be empty.")
	}
	if len(value) > longest {
		return "", errors.New(label + " is too long.")
	}
	return value, nil
}
