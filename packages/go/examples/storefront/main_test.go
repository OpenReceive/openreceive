package main

import (
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

// site is a running shop, one visitor's browser and that visitor's order.
type site struct {
	*testing.T
	url, order string
	wallet     *testkit.Wallet
	buyer      *http.Client
}

func newSite(t *testing.T) *site {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "shop.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	clock := testkit.NewClock(time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))
	wallet := testkit.NewWallet(clock.Now)
	shop, err := open(t.Context(), db, openreceive.Options{
		Wallet: wallet, Clock: clock.Now, PriceSource: testkit.Prices{},
		SwapProviders: []openreceive.SwapProvider{testkit.NewSwapProvider(clock.Now)},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { shop.engine.Close() })
	server := httptest.NewServer(shop.routes())
	t.Cleanup(server.Close)
	jar, _ := cookiejar.New(nil)
	s := &site{T: t, url: server.URL, wallet: wallet, buyer: &http.Client{Jar: jar}}
	response, err := s.buyer.PostForm(server.URL+"/orders", nil)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	s.order = strings.TrimPrefix(response.Request.URL.Path, "/orders/")
	return s
}

// page is the order's own page.
func (s *site) page() string {
	s.Helper()
	response, err := s.buyer.Get(s.url + "/orders/" + s.order)
	if err != nil {
		s.Fatal(err)
	}
	defer response.Body.Close()
	html, _ := io.ReadAll(response.Body)
	return string(html)
}

// pay calls a payment route about the order. extra is more JSON members.
func (s *site) pay(client *http.Client, path, extra string) (int, map[string]any) {
	s.Helper()
	response, err := client.Post(s.url+"/openreceive"+path, "application/json", strings.NewReader(`{"reference":"`+s.order+`"`+extra+`}`))
	if err != nil {
		s.Fatal(err)
	}
	defer response.Body.Close()
	var answer map[string]any
	_ = json.NewDecoder(response.Body).Decode(&answer)
	return response.StatusCode, answer
}

func TestABuyerPaysOnTheOrderPage(t *testing.T) {
	s := newSite(t)
	if html := s.page(); !strings.Contains(html, `reference="`+s.order+`"`) {
		t.Fatalf("the order page shows no checkout: %s", html)
	}
	if status, _ := s.pay(&http.Client{}, "/checkouts", ""); status != http.StatusForbidden {
		t.Fatalf("a stranger got %d", status)
	}
	status, answer := s.pay(s.buyer, "/checkouts", "")
	if status != http.StatusCreated {
		t.Fatalf("got %d %v", status, answer)
	}
	hash := answer["checkout"].(map[string]any)["payment_hash"].(string)
	if err := s.wallet.Settle(hash); err != nil {
		t.Fatal(err)
	}
	if _, answer = s.pay(s.buyer, "/payments/check", `,"payment_hash":"`+hash+`"`); answer["status"] != "settled" {
		t.Fatalf("a paid order reads %v", answer)
	}
	if html := s.page(); !strings.Contains(html, "Paid, thank you.") || strings.Contains(html, "<openreceive-checkout") {
		t.Fatalf("the page of a paid order: %s", html)
	}
}

func TestAPayerComesBackToASwap(t *testing.T) {
	s := newSite(t)
	status, answer := s.pay(s.buyer, "/swaps", `,"pay_in_asset":"USDT_TRON"`)
	if status != http.StatusCreated {
		t.Fatalf("got %d %v", status, answer)
	}
	hash := answer["swap"].(map[string]any)["payment_hash"].(string)
	remember := func(client *http.Client, hash string) int {
		t.Helper()
		response, err := client.PostForm(s.url+"/orders/"+s.order+"/swap", url.Values{"payment_hash": {hash}})
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		return response.StatusCode
	}
	if got := remember(&http.Client{}, hash); got != http.StatusNotFound {
		t.Errorf("a stranger got %d", got)
	}
	if got := remember(s.buyer, strings.Repeat("a", 64)); got != http.StatusNotFound {
		t.Errorf("another order's payment got %d", got)
	}
	if strings.Contains(s.page(), hash) {
		t.Error("the page has the swap already")
	}
	if got := remember(s.buyer, hash); got != http.StatusNoContent {
		t.Errorf("got %d", got)
	}
	if html := s.page(); !strings.Contains(html, `resume-payment-hash="`+hash+`"`) {
		t.Errorf("the page does not lead back to the swap: %s", html)
	}
}
