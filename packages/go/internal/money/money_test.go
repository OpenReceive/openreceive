package money

import (
	"math/big"
	"strings"
	"testing"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

func TestFiatVectors(t *testing.T) {
	var file struct {
		Price string `json:"btc_fiat_price"`
		Cases []struct {
			Name  string `json:"name"`
			Price string `json:"btc_fiat_price"`
			Fiat  struct {
				Value string `json:"value"`
			} `json:"fiat"`
			Expected struct {
				Sats  int64 `json:"amount_sats"`
				Msats int64 `json:"amount_msats"`
			} `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "fiat-to-msats.usd.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		price := file.Price
		if c.Price != "" {
			price = c.Price
		}
		msats, err := FiatToMsats(c.Fiat.Value, price)
		if err != nil || msats != c.Expected.Msats || msats != c.Expected.Sats*MsatsPerSat {
			t.Errorf("%s: %d, %v, want %d", c.Name, msats, err, c.Expected.Msats)
		}
	}
}

func TestAmountBoundaryVectors(t *testing.T) {
	var file struct {
		Sats struct {
			Minimum int64 `json:"minimum"`
			Maximum int64 `json:"maximum"`
		} `json:"amount_sats"`
		Cases []struct {
			Name  string `json:"name"`
			Msats int64  `json:"amount_msats"`
			Valid bool   `json:"valid"`
		} `json:"cases"`
	}
	vectors.Load(t, "amount-boundaries.json", &file)
	if len(file.Cases) == 0 || file.Sats.Minimum != MinSats || file.Sats.Maximum != MaxSats {
		t.Fatalf("the sat bounds are %d and %d, the vectors say %+v", int64(MinSats), int64(MaxSats), file.Sats)
	}
	for _, c := range file.Cases {
		if err := CheckMsats(c.Msats); (err == nil) != c.Valid {
			t.Errorf("%s: %v", c.Name, err)
		}
	}
	for sats, valid := range map[int64]bool{0: false, -1: false, 1: true, MaxSats: true, MaxSats + 1: false, 1 << 62: false} {
		if _, err := SatsToMsats(sats); (err == nil) != valid {
			t.Errorf("%d sats: %v", sats, err)
		}
	}
}

func TestDecimals(t *testing.T) {
	for _, bad := range []string{"", ".", "1.", ".5", "-1", "+1", "1e3", " 1", "1 ", "1,000", "0", "0.00", "٣", "0x10", "1_000", strings.Repeat("9", 101)} {
		if _, err := ParseDecimal(bad, "value"); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	five, _ := ParseDecimal("5", "value")
	exact, _ := ParseDecimal("5.00", "value")
	more, _ := ParseDecimal("5.01", "value")
	if !five.Equal(exact) || five.Equal(more) {
		t.Error("decimals compare by value")
	}
}

func TestBitcoinUnits(t *testing.T) {
	for _, c := range []struct {
		currency, value string
		msats           int64
	}{{"BTC", "0.00001", 1_000_000}, {"SAT", "1000", 1_000_000}, {"SATS", "7.0", 7000}, {"BTC", "90071.99254740", 9_007_199_254_740_000}} {
		if got, err := BitcoinToMsats(c.currency, c.value); err != nil || got != c.msats {
			t.Errorf("%s %s: %d, %v", c.value, c.currency, got, err)
		}
	}
	for _, c := range [][2]string{{"BTC", "0.000000001"}, {"SATS", "0.5"}, {"USD", "1"}, {"BTC", "90071.99254741"}} {
		if got, err := BitcoinToMsats(c[0], c[1]); err == nil {
			t.Errorf("%s %s was read as %d msats", c[1], c[0], got)
		}
	}
}

// The result is the smallest whole number of sats worth at least the price.
func FuzzFiatToMsats(f *testing.F) {
	f.Add("1.23", "50000.00")
	f.Add("0.07", "50000")
	f.Add("99999999999", "0.01")
	f.Fuzz(func(t *testing.T, fiat, price string) {
		msats, err := FiatToMsats(fiat, price)
		if err != nil {
			return
		}
		value, _ := new(big.Rat).SetString(fiat)
		rate, _ := new(big.Rat).SetString(price)
		worth := func(sats int64) *big.Rat {
			return new(big.Rat).Mul(big.NewRat(sats, satsPerBTC), rate)
		}
		sats := msats / MsatsPerSat
		if msats%MsatsPerSat != 0 || worth(sats).Cmp(value) < 0 || worth(sats-1).Cmp(value) >= 0 {
			t.Errorf("%s at %s gave %d sats", fiat, price, sats)
		}
	})
}

func TestPlainDecimalNeverWritesAnExponent(t *testing.T) {
	for number, want := range map[string]string{
		"5": "5", "5.10": "5.10", "1.2e5": "120000", "1.25E+1": "12.5", "1e-7": "0.0000001",
		"12.5e-2": "0.125", "-3e2": "-300", "0e5": "0",
	} {
		if got, err := PlainDecimal(number); err != nil || got != want {
			t.Errorf("PlainDecimal(%s) = %q, %v; want %q", number, got, err, want)
		}
	}
	for _, number := range []string{"1e999999999", "1e-41", "1ex"} {
		if got, err := PlainDecimal(number); err == nil {
			t.Errorf("PlainDecimal(%s) = %q, want an error", number, got)
		}
	}
}
