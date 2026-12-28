package openreceive

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/money"
)

// Amount is what an order costs: whole satoshis, or an exact decimal in a
// currency. Make one with [Sats] or [Fiat]. The zero Amount is invalid.
//
// Amounts are comparable, but [Amount.Equal] is what an application wants when
// it checks a payment against its order: it reads 5.00 and 5 as one price.
type Amount struct {
	sats     int64
	currency string
	value    string
}

// Sats is a price in whole satoshis, from 1 to 9,007,199,254,740.
func Sats(sats int64) Amount { return Amount{sats: sats} }

// Fiat is a price in a currency, such as Fiat("USD", "5.00"). The value is a
// plain decimal string: no sign, no exponent, no grouping. It is never held as
// a floating-point number. BTC, SAT and SATS are accepted as currencies and
// need no exchange rate.
//
// A mistake in either argument is reported by the call that uses the amount.
func Fiat(currency, value string) Amount {
	return Amount{currency: strings.ToUpper(strings.TrimSpace(currency)), value: strings.TrimSpace(value)}
}

// Sats returns the price in satoshis, and false for a price in a currency.
func (a Amount) Sats() (int64, bool) { return a.sats, a.currency == "" && a.sats != 0 }

// Fiat returns the currency and exact value, and false for a price in sats.
func (a Amount) Fiat() (currency, value string, ok bool) {
	return a.currency, a.value, a.currency != ""
}

// IsZero reports whether a is the zero Amount, which no price can be.
func (a Amount) IsZero() bool { return a == Amount{} }

// Equal reports whether two amounts are the same price. Decimal values compare
// by value, so 5 USD equals 5.00 USD. BTC, SAT, SATS and [Sats] are one unit, so
// 0.00001 BTC equals Sats(1000). A price in bitcoin never equals a price in a
// currency.
func (a Amount) Equal(b Amount) bool {
	a, b = inSats(a), inSats(b)
	if a == b {
		return true
	}
	if a.currency == "" || a.currency != b.currency {
		return false
	}
	left, err := money.ParseDecimal(a.value, "value")
	if err != nil {
		return false
	}
	right, err := money.ParseDecimal(b.value, "value")
	return err == nil && left.Equal(right)
}

// inSats rewrites a price in BTC, SAT or SATS the way it is stored.
func inSats(amount Amount) Amount {
	if currency, value, fiat := amount.Fiat(); fiat && money.IsBitcoinUnit(currency) {
		if msats, err := money.BitcoinToMsats(currency, value); err == nil {
			return Sats(msats / money.MsatsPerSat)
		}
	}
	return amount
}

// String formats the amount for a log, as "1000 sats" or "5.00 USD".
func (a Amount) String() string {
	if a.currency != "" {
		return a.value + " " + a.currency
	}
	return strconv.FormatInt(a.sats, 10) + " sats"
}

type amountJSON struct {
	Sats     *int64  `json:"sats,omitempty"`
	Currency *string `json:"currency,omitempty"`
	Value    *string `json:"value,omitempty"`
}

// MarshalJSON writes {"sats":1000} or {"currency":"USD","value":"5.00"}.
func (a Amount) MarshalJSON() ([]byte, error) {
	if a.currency != "" {
		return json.Marshal(amountJSON{Currency: &a.currency, Value: &a.value})
	}
	return json.Marshal(amountJSON{Sats: &a.sats})
}

// UnmarshalJSON reads either form MarshalJSON writes, and refuses a mix.
func (a *Amount) UnmarshalJSON(data []byte) error {
	var wire amountJSON
	if err := json.Unmarshal(data, &wire); err != nil {
		return errors.New("openreceive: an amount is {\"sats\": n} or {\"currency\": \"USD\", \"value\": \"5.00\"}")
	}
	var read Amount
	switch {
	case wire.Sats != nil && wire.Currency == nil && wire.Value == nil:
		read = Sats(*wire.Sats)
	case wire.Sats == nil && wire.Currency != nil && wire.Value != nil:
		read = Fiat(*wire.Currency, *wire.Value)
	default:
		return errors.New("openreceive: an amount has either sats, or a currency and a value")
	}
	if err := read.Validate(); err != nil {
		return err
	}
	*a = read
	return nil
}

// Validate reports whether the amount can be a price: in range, and for a
// currency a three-letter code with a positive decimal value. It does not say
// whether an exchange rate for the currency is available.
func (a Amount) Validate() error {
	if a.currency == "" {
		if a.value != "" {
			return invalidAmount("a price with a value needs a currency")
		}
		if _, err := money.SatsToMsats(a.sats); err != nil {
			return invalidAmount(err.Error())
		}
		return nil
	}
	if a.sats != 0 {
		return invalidAmount("a price is in sats or in a currency, not both")
	}
	if money.IsBitcoinUnit(a.currency) {
		if _, err := money.BitcoinToMsats(a.currency, a.value); err != nil {
			return invalidAmount(err.Error())
		}
		return nil
	}
	if !isCurrencyCode(a.currency) {
		return invalidAmount(fmt.Sprintf("%.20q is not a three-letter currency code", a.currency))
	}
	if _, err := money.ParseDecimal(a.value, "the value"); err != nil {
		return invalidAmount(err.Error())
	}
	return nil
}

func invalidAmount(reason string) *Error {
	return newError(CodeInvalidRequest, "Invalid payment amount: "+reason+".", ErrInvalidAmount)
}

func isCurrencyCode(currency string) bool {
	if len(currency) != 3 {
		return false
	}
	for i := 0; i < len(currency); i++ {
		if currency[i] < 'A' || currency[i] > 'Z' {
			return false
		}
	}
	return true
}
