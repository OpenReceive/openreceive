package testkit_test

import (
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

var newYear = time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)

// The values every OpenReceive engine's test provider has, so that one browser
// suite can drive them all.
func TestSwapProviderFixtures(t *testing.T) {
	provider := testkit.NewSwapProvider(func() time.Time { return newYear })
	assets, err := provider.Assets(t.Context())
	if err != nil || len(assets) != 7 || provider.Name() != "fixedfloat" || provider.InvoiceExpiry() != 1800*time.Second {
		t.Fatalf("%v %v", assets, err)
	}
	for _, asset := range assets {
		if asset.Unavailable != "" || asset.MinimumPayAmount != "1" || asset.MaximumPayAmount != "5000" {
			t.Errorf("%+v", asset)
		}
		quote, err := provider.Quote(t.Context(), asset.Asset, 1000)
		if err != nil || quote.PayAmount != "1.05" || quote.SwapAsset != asset {
			t.Errorf("%+v %v", quote, err)
		}
	}
	for i, want := range []struct{ asset, id, token, address string }{
		{"USDT_TRON", "testkit-swap-1", "testkit-token-1", "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"},
		{"USDC_SOL", "testkit-swap-2", "testkit-token-2", "So11111111111111111111111111111111111111112"},
		{"ETH_ETH", "testkit-swap-3", "testkit-token-3", "0x1111111111111111111111111111111111111111"},
	} {
		order, err := provider.CreateOrder(t.Context(), want.asset, "lnbcopenreceive000001", 1000)
		if err != nil || order.ID != want.id || order.Token != want.token || order.DepositAddress != want.address || order.DepositAmount != "1.05" ||
			order.State != "awaiting_deposit" || !order.ExpiresAt.Equal(newYear.Add(900*time.Second)) {
			t.Errorf("order %d: %+v %v", i, order, err)
		}
	}
}

func TestSwapProviderScripts(t *testing.T) {
	provider := testkit.NewSwapProvider(func() time.Time { return newYear })
	if err := provider.Script("USDT_TRON", "confirming", "completed"); err != nil {
		t.Fatal(err)
	}
	order, err := provider.CreateOrder(t.Context(), "USDT_TRON", "lnbc", 1000)
	if err != nil || order.State != "awaiting_deposit" {
		t.Fatalf("%+v %v", order, err)
	}
	for _, want := range []string{"confirming", "completed", "completed"} {
		if order, err = provider.OrderStatus(t.Context(), order); err != nil || order.State != want || order.DepositTxID != "testkit-deposit-tx" {
			t.Fatalf("%+v %v, want %s", order, err, want)
		}
	}
	if order.PayoutTxID != "testkit-payout-tx" {
		t.Errorf("%+v", order)
	}
	if err := provider.RequireAttention(order.ID, ""); err != nil {
		t.Fatal(err)
	}
	if order, err = provider.OrderStatus(t.Context(), order); err != nil || !order.Attention || order.AttentionReason != "provider_reported_emergency" {
		t.Errorf("%+v %v", order, err)
	}
	for name, err := range map[string]error{"a wrong state": provider.Script("USDT_TRON", "paid"), "a wrong selector": provider.Script("order-1", "completed")} {
		if err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	provider.FailNextCreate(nil)
	if _, err := provider.CreateOrder(t.Context(), "SOL_SOL", "lnbc", 1000); err == nil {
		t.Error("the create did not fail")
	}
	if err := provider.RequireRefund("SOL_SOL"); err != nil {
		t.Fatal(err)
	}
	if order, err := provider.CreateOrder(t.Context(), "SOL_SOL", "lnbc", 1000); err != nil || order.State != "refund_required" {
		t.Errorf("%+v %v", order, err)
	}
}

func TestWalletFixtures(t *testing.T) {
	wallet := testkit.NewWallet(func() time.Time { return newYear })
	made, err := wallet.MakeInvoice(t.Context(), openreceive.InvoiceRequest{AmountMsats: 2_000_000})
	if err != nil || made.Bolt11 != "lnbcopenreceive000001" || made.PaymentHash != "0000000000000000000000000000000000000000000000000000000000000001" ||
		made.AmountMsats != 2_000_000 || !made.CreatedAt.Equal(newYear) || !made.ExpiresAt.Equal(newYear.Add(600*time.Second)) {
		t.Errorf("%+v %v", made, err)
	}
	if price, err := (testkit.Prices{}).BTCPrice(t.Context(), "USD"); err != nil || price != "50000.00" {
		t.Errorf("USD %s %v", price, err)
	}
	if price, err := (testkit.Prices{}).BTCPrice(t.Context(), "AUD"); err != nil || price != "80000.00" {
		t.Errorf("AUD %s %v", price, err)
	}
}
