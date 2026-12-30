// Package clientip turns a client address into the value attempts are counted
// by. The same address gives the same value in every OpenReceive engine.
package clientip

import (
	"net/netip"
	"strconv"
	"strings"
)

// Bucket is the value stored beside an attempt. An IPv4 address stands for
// itself, an IPv6 address for its /64, since one client moves freely inside
// that. Anything else, such as an account id a host uses instead, is kept.
func Bucket(client string) string {
	value := strings.ToLower(strings.TrimSpace(client))
	if rest, mapped := strings.CutPrefix(value, "::ffff:"); mapped && strings.Contains(rest, ".") {
		value = rest
	}
	if !strings.Contains(value, ":") || strings.HasSuffix(value, "/64") {
		return value
	}
	address, ok := parseV6(value)
	if !ok {
		return value
	}
	if address.Is4In6() {
		// ::ffff:cb00:7109 is 203.0.113.9 too, with its last groups in hex.
		return address.Unmap().String()
	}
	groups := address.As16()
	parts := make([]string, 4)
	for i := range parts {
		parts[i] = strconv.FormatUint(uint64(groups[2*i])<<8|uint64(groups[2*i+1]), 16)
	}
	return strings.Join(parts, ":") + "::/64"
}

// IsPayer reports whether a value can stand for one payer. A private, loopback,
// link-local or carrier-shared address is the host's own proxy or network:
// every payer shares it, so counting it would stop the whole site.
func IsPayer(client string) bool {
	value := strings.ToLower(strings.TrimSpace(client))
	if rest, mapped := strings.CutPrefix(value, "::ffff:"); mapped && strings.Contains(rest, ".") {
		value = rest
	}
	if !strings.Contains(value, ":") {
		address, ok := parseV4(value)
		return !ok || payerV4(address)
	}
	address, ok := parseV6(strings.TrimSuffix(value, "/64"))
	if !ok {
		return true
	}
	if address.Is4In6() {
		return payerV4(address.Unmap())
	}
	b := address.As16()
	local := address.IsUnspecified() || address.IsLoopback()
	return !local && b[0]&0xfe != 0xfc && !(b[0] == 0xfe && b[1]&0xc0 == 0x80)
}

func payerV4(address netip.Addr) bool {
	b := address.As4()
	return b[0] != 0 && b[0] != 10 && b[0] != 127 &&
		!(b[0] == 100 && b[1]&0xc0 == 64) && !(b[0] == 169 && b[1] == 254) &&
		!(b[0] == 172 && b[1]&0xf0 == 16) && !(b[0] == 192 && b[1] == 168)
}

func parseV6(value string) (netip.Addr, bool) {
	value, _, _ = strings.Cut(value, "%")
	address, err := netip.ParseAddr(value)
	return address, err == nil && address.Is6()
}

// parseV4 also reads groups with leading zeros, which netip refuses and other
// engines take as decimal.
func parseV4(value string) (netip.Addr, bool) {
	groups := strings.Split(value, ".")
	if len(groups) != 4 {
		return netip.Addr{}, false
	}
	var bytes [4]byte
	for i, group := range groups {
		number, err := strconv.ParseUint(group, 10, 8)
		if err != nil || len(group) > 3 {
			return netip.Addr{}, false
		}
		bytes[i] = byte(number)
	}
	return netip.AddrFrom4(bytes), true
}
