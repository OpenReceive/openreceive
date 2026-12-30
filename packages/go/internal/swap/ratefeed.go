package swap

import (
	"encoding/xml"
	"io"
	"math/big"
	"regexp"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/money"
)

const (
	ratesPath  = "rates/fixed.xml"
	maxRates   = 64 << 20
	maxDecimal = 60
)

// pair is a provider's public rate for one way of paying a Lightning invoice.
type pair struct {
	from, to               string
	in, out                *big.Rat // send in, receive out
	minimum, maximum       string   // of what the payer sends
	minimumRat, maximumRat *big.Rat
	feeSats                *big.Int
}

func pairKey(from, to string) string {
	return strings.ToUpper(strings.TrimSpace(from)) + ":" + strings.ToUpper(strings.TrimSpace(to))
}

// readRates reads the public list of rates and keeps the wanted pairs. The list
// has every pair a provider knows, so it is read as it arrives. Broken XML ends
// the list where it breaks. items counts the rates it had, wanted or not: an
// answer with none, such as a page, is no list of rates.
func readRates(body io.Reader, wanted map[string]bool) (pairs map[string]pair, items int) {
	pairs = map[string]pair{}
	decoder := xml.NewDecoder(body)
	decoder.Strict = false
	decoder.CharsetReader = func(_ string, input io.Reader) (io.Reader, error) { return input, nil }
	var fields map[string]string
	var name string
	var text strings.Builder
	for {
		token, err := decoder.RawToken()
		if err != nil {
			return pairs, items
		}
		switch element := token.(type) {
		case xml.StartElement:
			name = strings.ToLower(element.Name.Local)
			text.Reset()
			if name == "item" {
				fields = map[string]string{}
			}
		case xml.CharData:
			if fields != nil && text.Len() < 4*maxDecimal {
				text.Write(element)
			}
		case xml.EndElement:
			ended := strings.ToLower(element.Name.Local)
			if fields == nil {
				continue
			}
			if ended != "item" {
				if _, seen := fields[ended]; !seen && ended == name {
					fields[ended] = strings.TrimSpace(text.String())
				}
				continue
			}
			if key := pairKey(fields["from"], fields["to"]); wanted[key] {
				if read, ok := readPair(fields); ok {
					pairs[key] = read
				}
			}
			fields = nil
			items++
		}
	}
}

var amountWithUnit = regexp.MustCompile(`^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]*)`)

func readPair(fields map[string]string) (pair, bool) {
	for _, name := range []string{"in", "out", "amount", "minamount", "maxamount"} {
		if fields[name] == "" {
			return pair{}, false
		}
	}
	// "0.5 BTC" is 0.5.
	number := func(name string) string {
		if match := amountWithUnit.FindStringSubmatch(fields[name]); match != nil {
			return match[1]
		}
		return fields[name]
	}
	read := pair{
		from: fields["from"], to: fields["to"], minimum: number("minamount"), maximum: number("maxamount"),
		in: positive(number("in")), out: positive(number("out")), feeSats: new(big.Int),
	}
	read.minimumRat, read.maximumRat = positive(read.minimum), positive(read.maximum)
	if match := amountWithUnit.FindStringSubmatch(fields["tofee"]); match != nil && match[0] == fields["tofee"] {
		if unit := strings.ToUpper(match[2]); unit == "" || unit == "BTC" || unit == "BTCLN" {
			if fee := positive(match[1]); fee != nil {
				read.feeSats = roundUp(fee.Mul(fee, satsPerBTC))
			}
		}
	}
	return read, read.in != nil && read.out != nil
}

var (
	satsPerBTC    = big.NewRat(100_000_000, 1)
	decimalNumber = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?$`)
)

// positive reads a plain decimal above zero, or returns nil.
func positive(text string) *big.Rat {
	if len(text) > maxDecimal || !decimalNumber.MatchString(text) {
		return nil
	}
	number, ok := new(big.Rat).SetString(text)
	if !ok || number.Sign() <= 0 {
		return nil
	}
	return number
}

// PositiveAmount reports whether text is a plain decimal above zero.
func PositiveAmount(text string) bool { return positive(text) != nil }

func roundUp(number *big.Rat) *big.Int {
	quotient, rest := new(big.Int).QuoRem(number.Num(), number.Denom(), new(big.Int))
	if rest.Sign() > 0 {
		quotient.Add(quotient, big.NewInt(1))
	}
	return quotient
}

func roundDown(number *big.Rat) *big.Int { return new(big.Int).Quo(number.Num(), number.Denom()) }

// Terms is what a provider offers for one asset now.
type Terms struct {
	Unavailable      string // why it cannot be used, or empty
	MinimumPayAmount string
	MaximumPayAmount string
	MinimumMsats     int64 // 0 when there is none
	MaximumMsats     int64
	PayAmount        string // only in a quote
}

// limits turns the payer's limits into limits of the invoice. The lower one
// rounds up and the upper one down, so that no amount between them is refused.
func (p pair) limits() Terms {
	terms := Terms{MinimumPayAmount: p.minimum, MaximumPayAmount: p.maximum}
	msats := func(pay *big.Rat, round func(*big.Rat) *big.Int) int64 {
		if pay == nil {
			return 0
		}
		received := new(big.Rat).Mul(pay, p.out)
		received.Mul(received.Quo(received, p.in), satsPerBTC)
		sats := round(received)
		if sats.Sign() <= 0 || !sats.IsInt64() || sats.Int64() > generated.MaxAmountMsats/money.MsatsPerSat {
			return 0
		}
		return sats.Int64() * money.MsatsPerSat
	}
	terms.MinimumMsats, terms.MaximumMsats = msats(p.minimumRat, roundUp), msats(p.maximumRat, roundDown)
	return terms
}

// quote estimates what a payer has to send for an invoice, rounded up, so that
// the real order never asks for more only because of rounding.
func (p pair) quote(msats int64) Terms {
	terms := p.limits()
	sats := new(big.Int).Add(big.NewInt((msats+money.MsatsPerSat-1)/money.MsatsPerSat), p.feeSats)
	units := new(big.Rat).Mul(new(big.Rat).SetInt(sats), p.in)
	pay := roundUp(units.Quo(units, p.out))
	amount := new(big.Rat).SetFrac(pay, satsPerBTC.Num())
	switch {
	case (p.minimumRat != nil && amount.Cmp(p.minimumRat) < 0) || (terms.MinimumMsats > 0 && msats < terms.MinimumMsats):
		terms.Unavailable = generated.SwapUnavailableAmountTooSmall
	case (p.maximumRat != nil && amount.Cmp(p.maximumRat) > 0) || (terms.MaximumMsats > 0 && msats > terms.MaximumMsats):
		terms.Unavailable = generated.SwapUnavailableAmountTooLarge
	default:
		terms.PayAmount = eightDecimals(pay)
	}
	return terms
}

// eightDecimals writes a number of hundred-millionths without trailing zeros.
func eightDecimals(units *big.Int) string {
	digits := units.String()
	digits = strings.Repeat("0", max(0, 9-len(digits))) + digits
	whole, fraction := digits[:len(digits)-8], strings.TrimRight(digits[len(digits)-8:], "0")
	if fraction == "" {
		return whole
	}
	return whole + "." + fraction
}
