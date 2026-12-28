// Package money converts prices to millisatoshis exactly. It uses integers
// only: a decimal string becomes a whole number and a scale, and the one
// rounding step is the last one, up to a whole satoshi.
package money

import (
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
)

const (
	// MsatsPerSat is the number of millisatoshis in one satoshi.
	MsatsPerSat = 1000
	// MinSats and MaxSats bound every amount this module accepts.
	MinSats = generated.MinAmountMsats / MsatsPerSat
	MaxSats = generated.MaxAmountMsats / MsatsPerSat

	satsPerBTC = 100_000_000
	// maxDecimalLength bounds the work one price string can cause. A real
	// price is under 30 characters.
	maxDecimalLength = 100
)

// ErrRange reports an amount outside MinSats..MaxSats.
var ErrRange = errors.New("the amount is outside the range an invoice can hold")

// Decimal is a positive decimal number: units / 10^scale.
type Decimal struct {
	units *big.Int
	scale int
}

// ParseDecimal reads digits with an optional fraction: no sign, no exponent,
// no spaces, and greater than zero.
func ParseDecimal(text, field string) (Decimal, error) {
	if len(text) > maxDecimalLength {
		return Decimal{}, fmt.Errorf("%s is longer than %d characters", field, maxDecimalLength)
	}
	whole, fraction, dotted := strings.Cut(text, ".")
	if !digits(whole) || (dotted && !digits(fraction)) {
		return Decimal{}, fmt.Errorf("%s must be a positive decimal string", field)
	}
	units, ok := new(big.Int).SetString(whole+fraction, 10)
	if !ok {
		return Decimal{}, fmt.Errorf("%s must be a positive decimal string", field)
	}
	if units.Sign() <= 0 {
		return Decimal{}, fmt.Errorf("%s must be greater than zero", field)
	}
	return Decimal{units: units, scale: len(fraction)}, nil
}

// Equal compares two decimals by value: 5, 5.0 and 5.00 are equal.
func (d Decimal) Equal(other Decimal) bool {
	left := new(big.Int).Mul(d.units, pow10(other.scale))
	right := new(big.Int).Mul(other.units, pow10(d.scale))
	return left.Cmp(right) == 0
}

// SatsToMsats checks the range before it multiplies.
func SatsToMsats(sats int64) (int64, error) {
	if sats < MinSats || sats > MaxSats {
		return 0, fmt.Errorf("%w: %d sats is not within %d and %d", ErrRange, sats, int64(MinSats), int64(MaxSats))
	}
	return sats * MsatsPerSat, nil
}

// CheckMsats reports whether an invoice can hold this many millisatoshis.
func CheckMsats(msats int64) error {
	if msats < generated.MinAmountMsats || msats > generated.MaxAmountMsats {
		return fmt.Errorf("%w: %d msats is not within %d and %d", ErrRange, msats, int64(generated.MinAmountMsats), int64(generated.MaxAmountMsats))
	}
	return nil
}

// FiatToMsats is ceil(fiat * 100,000,000 / price) whole sats, in msats.
func FiatToMsats(fiat, pricePerBTC string) (int64, error) {
	value, err := ParseDecimal(fiat, "fiat.value")
	if err != nil {
		return 0, err
	}
	price, err := ParseDecimal(pricePerBTC, "btc_fiat_price")
	if err != nil {
		return 0, err
	}
	numerator := new(big.Int).Mul(value.units, pow10(price.scale))
	numerator.Mul(numerator, big.NewInt(satsPerBTC))
	denominator := new(big.Int).Mul(price.units, pow10(value.scale))
	sats, rest := new(big.Int).QuoRem(numerator, denominator, new(big.Int))
	if rest.Sign() != 0 {
		sats.Add(sats, big.NewInt(1))
	}
	return boundedSats(sats)
}

// IsBitcoinUnit reports whether a currency code names Bitcoin itself, which
// needs no exchange rate.
func IsBitcoinUnit(currency string) bool {
	return currency == "BTC" || currency == "SAT" || currency == "SATS"
}

// BitcoinToMsats converts an amount in BTC, SAT or SATS. It must come to whole
// sats: nothing is rounded.
func BitcoinToMsats(currency, value string) (int64, error) {
	amount, err := ParseDecimal(value, "amount.value")
	if err != nil {
		return 0, err
	}
	units := new(big.Int).Set(amount.units)
	switch currency {
	case "BTC":
		units.Mul(units, big.NewInt(satsPerBTC))
	case "SAT", "SATS":
	default:
		return 0, errors.New("amount.currency must be BTC, SAT, or SATS")
	}
	sats, rest := units.QuoRem(units, pow10(amount.scale), new(big.Int))
	if rest.Sign() != 0 {
		return 0, errors.New("amount must resolve to whole satoshis")
	}
	return boundedSats(sats)
}

func boundedSats(sats *big.Int) (int64, error) {
	if !sats.IsInt64() {
		return 0, ErrRange
	}
	return SatsToMsats(sats.Int64())
}

func digits(text string) bool {
	if text == "" {
		return false
	}
	for i := 0; i < len(text); i++ {
		if text[i] < '0' || text[i] > '9' {
			return false
		}
	}
	return true
}

func pow10(exponent int) *big.Int {
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exponent)), nil)
}

// PlainDecimal rewrites a JSON number without an exponent, so that 1.2e5 reads
// 120000. It refuses exponents no price or amount has.
func PlainDecimal(number string) (string, error) {
	mantissa, exponent, scientific := strings.Cut(strings.ToLower(number), "e")
	if len(mantissa) > maxDecimalLength {
		return "", fmt.Errorf("%w: the number is too long", ErrRange)
	}
	if !scientific {
		return mantissa, nil
	}
	shift, err := strconv.Atoi(exponent)
	if err != nil || shift < -40 || shift > 40 {
		return "", fmt.Errorf("%w: the exponent is too large", ErrRange)
	}
	sign := ""
	if strings.HasPrefix(mantissa, "-") {
		sign, mantissa = "-", mantissa[1:]
	}
	whole, fraction, _ := strings.Cut(mantissa, ".")
	if shift >= 0 {
		fraction += strings.Repeat("0", max(0, shift-len(fraction)))
		whole, fraction = whole+fraction[:shift], fraction[shift:]
	} else {
		whole = strings.Repeat("0", max(0, -shift-len(whole)+1)) + whole
		cut := len(whole) + shift
		whole, fraction = whole[:cut], whole[cut:]+fraction
	}
	if whole = strings.TrimLeft(whole, "0"); whole == "" {
		whole = "0"
	}
	if fraction = strings.TrimRight(fraction, "0"); fraction == "" {
		return sign + whole, nil
	}
	return sign + whole + "." + fraction, nil
}
