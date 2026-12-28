package openreceive

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/money"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/rates"
)

// PriceSource says what one bitcoin costs. The Engine has one built in, which
// reads two public feeds and keeps each answer for a minute.
//
// A quote names its source as "primary", "fallback" or "static_mock". Another
// PriceSource counts as "primary" unless it has a method Source() string that
// returns one of the three.
type PriceSource interface {
	// BTCPrice returns the price in a currency such as USD, as a plain decimal
	// string. It must return an error rather than an old price. An error counts
	// as an outage, and the payer is asked to try again, unless it is
	// ErrCurrencyUnsupported.
	BTCPrice(ctx context.Context, currency string) (string, error)
}

// prices turns the application's prices into satoshis.
type prices struct {
	currencies []string
	custom     PriceSource
	feed       *rates.Feed // nil with a custom source, and when prices are off
	now        func() int64
}

// errCurrencyNotConfigured is a mistake of the application, not of the payer.
var errCurrencyNotConfigured = fmt.Errorf("%w, %w", ErrCurrencyUnsupported, ErrInvalidAmount)

func newPrices(options Options, now func() int64) (*prices, error) {
	codes, err := currencies(options.PriceCurrencies)
	if err != nil {
		return nil, err
	}
	p := &prices{currencies: codes, custom: options.PriceSource, now: now}
	if options.DisablePrices {
		p.currencies, p.custom = nil, nil
	} else if p.custom == nil {
		p.feed = rates.NewFeed(options.HTTPClient, now, options.PriceFeedPrimaryURL, options.PriceFeedFallbackURL)
	}
	return p, nil
}

func (p *prices) off() bool { return p.feed == nil && p.custom == nil }

// msats converts a price at the current rate, rounding up to a whole satoshi.
func (p *prices) msats(ctx context.Context, amount Amount) (int64, *payments.Quote, error) {
	if err := amount.Validate(); err != nil {
		return 0, nil, err
	}
	currency, value, fiat := amount.Fiat()
	if !fiat {
		msats, err := money.SatsToMsats(amount.sats)
		if err != nil {
			return 0, nil, invalidAmount(err.Error())
		}
		return msats, nil, nil
	}
	if money.IsBitcoinUnit(currency) {
		msats, err := money.BitcoinToMsats(currency, value)
		if err != nil {
			return 0, nil, invalidAmount(err.Error())
		}
		return msats, nil, nil
	}
	price, err := p.price(ctx, currency)
	if err != nil {
		return 0, nil, err
	}
	msats, err := money.FiatToMsats(value, price.Value)
	if err != nil {
		return 0, nil, invalidAmount(err.Error())
	}
	now := p.now()
	quote := &payments.Quote{
		BTCFiatPrice: price.Value, AmountSats: msats / money.MsatsPerSat, AmountMsats: msats,
		Source: price.Source, AsOf: now, ExpiresAt: now + rates.QuoteSeconds,
	}
	quote.Fiat.Currency, quote.Fiat.Value = currency, value
	return msats, quote, nil
}

func (p *prices) price(ctx context.Context, currency string) (rates.Price, error) {
	if p.off() {
		return rates.Price{}, newError(CodeInvalidRequest, "Exchange rates are turned off, so a price has to be in satoshis.", errCurrencyNotConfigured)
	}
	if !slices.Contains(p.currencies, currency) {
		return rates.Price{}, newError(CodeInvalidRequest,
			"fiat.currency must be one of the configured priceCurrencies: "+strings.Join(p.currencies, ", ")+".", errCurrencyNotConfigured)
	}
	var price rates.Price
	var err error
	if p.custom != nil {
		price.Source = "primary"
		if named, ok := p.custom.(interface{ Source() string }); ok && slices.Contains([]string{"primary", "fallback", "static_mock"}, named.Source()) {
			price.Source = named.Source()
		}
		price.Value, err = p.custom.BTCPrice(ctx, currency)
	} else {
		price, err = p.feed.Price(ctx, currency)
	}
	if err == nil {
		_, err = money.ParseDecimal(price.Value, "the bitcoin price")
	}
	switch {
	case err == nil:
		return price, nil
	case p.custom == nil && !rates.IsQuoted(currency), errors.Is(err, ErrCurrencyUnsupported):
		// Trying again cannot help here.
		return rates.Price{}, newError(CodeInvalidRequest, "The price feeds do not quote "+currency+
			", so OpenReceive cannot price an amount in it. Supported currencies: https://openreceive.org/guides/currencies", ErrCurrencyUnsupported).because(err)
	default:
		return rates.Price{}, retryableOutage("Exchange rates are temporarily unavailable — please try again in a moment.", ErrRatesUnavailable, err)
	}
}

// Quote converts a price at the current exchange rate and makes nothing. A price
// in satoshis or BTC comes back without a currency and a rate.
func (e *Engine) Quote(ctx context.Context, amount Amount) (Quote, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return Quote{}, err
	}
	defer done()
	msats, quote, err := e.prices.msats(ctx, amount)
	if err != nil {
		return Quote{}, err
	}
	if quote == nil {
		return Quote{AmountMsats: msats}, nil
	}
	return *quoteOf(quote), nil
}

// Rates returns the price of one bitcoin in some of the configured currencies,
// or in all of them, by currency code.
func (e *Engine) Rates(ctx context.Context, currencies ...string) (map[string]string, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer done()
	if e.prices.off() {
		return nil, newError(CodeNotImplemented, "No price provider is configured for rates.", ErrCurrencyUnsupported)
	}
	if len(currencies) == 0 {
		currencies = e.prices.currencies
	}
	found := map[string]string{}
	for _, currency := range currencies {
		currency = strings.ToUpper(strings.TrimSpace(currency))
		price, err := e.prices.price(ctx, currency)
		if err != nil {
			return nil, err
		}
		found[currency] = price.Value
	}
	return found, nil
}
