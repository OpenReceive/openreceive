package swap

import (
	"bytes"
	"crypto/sha256"
	"math/big"
	"regexp"
	"strings"
	"unicode"

	"golang.org/x/crypto/sha3"
)

const (
	base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	maxAddress     = 200
	tronPrefix     = 0x41
)

var (
	ethereumShape = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	tronShape     = regexp.MustCompile(`^T[1-9A-HJ-NP-Za-km-z]{33}$`)
	solanaShape   = regexp.MustCompile(`^[1-9A-HJ-NP-Za-km-z]{32,44}$`)
)

// ValidAddress checks an address with its network's own checksum. A refund goes
// wherever the payer says, so one wrong character has to be found here.
func ValidAddress(network, address string) bool {
	if len(address) > maxAddress {
		return false
	}
	switch network {
	case "ETH":
		return validEthereum(address)
	case "SOL":
		return solanaShape.MatchString(address) && len(base58Decode(address)) == 32
	case "TRX", "TRON":
		return validTron(address)
	}
	// There is no rule to check an unknown network with, so nothing passes.
	return false
}

// ValidAddressFor checks an address for a pay-in asset such as USDT_TRON.
func ValidAddressFor(asset, address string) bool {
	_, network, _ := cutLast(asset, "_")
	switch strings.ToUpper(network) {
	case "ETH", "SOL", "TRON", "TRX":
		return ValidAddress(strings.ToUpper(network), address)
	}
	return len(address) >= 5 && len(address) <= maxAddress && !strings.ContainsFunc(address, unicode.IsSpace)
}

func cutLast(text, separator string) (before, after string, found bool) {
	if i := strings.LastIndex(text, separator); i >= 0 {
		return text[:i], text[i+len(separator):], true
	}
	return "", text, false
}

// validTron checks Base58Check: 21 bytes and the start of their double SHA-256.
func validTron(address string) bool {
	if !tronShape.MatchString(address) {
		return false
	}
	decoded := base58Decode(address)
	if len(decoded) != 25 || decoded[0] != tronPrefix {
		return false
	}
	once := sha256.Sum256(decoded[:21])
	twice := sha256.Sum256(once[:])
	return bytes.Equal(decoded[21:], twice[:4])
}

// validEthereum checks EIP-55, where the case of each letter is the checksum.
// An address in one case carries none.
func validEthereum(address string) bool {
	if !ethereumShape.MatchString(address) {
		return false
	}
	body := address[2:]
	lower := strings.ToLower(body)
	if body == lower || body == strings.ToUpper(body) {
		return true
	}
	hash := sha3.NewLegacyKeccak256()
	hash.Write([]byte(lower))
	digest := hash.Sum(nil)
	for i := range len(body) {
		if lower[i] < 'a' {
			continue
		}
		nibble := digest[i/2] >> 4
		if i%2 == 1 {
			nibble = digest[i/2] & 0xf
		}
		if (nibble >= 8) != (body[i] < 'a') {
			return false
		}
	}
	return true
}

// base58Decode returns nil for text that is not Base58.
func base58Decode(text string) []byte {
	number, base := new(big.Int), big.NewInt(58)
	zeros := 0
	for i, char := range text {
		digit := strings.IndexRune(base58Alphabet, char)
		if digit < 0 {
			return nil
		}
		if digit == 0 && zeros == i {
			zeros++
		}
		number.Add(number.Mul(number, base), big.NewInt(int64(digit)))
	}
	return append(make([]byte, zeros), number.Bytes()...)
}
