package main

import (
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

func TestABuyerPaysOnTheOrderPage(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "shop.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	clock := testkit.NewClock(time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))
	wallet := testkit.NewWallet(clock.Now)
	shop, err := open(t.Context(), db, openreceive.Options{Wallet: wallet, Clock: clock.Now, PriceSource: testkit.Prices{}})
	if err != nil {
		t.Fatal(err)
	}
	defer shop.engine.Close()
	server := httptest.NewServer(shop.routes())
	defer server.Close()
	jar, _ := cookiejar.New(nil)
	buyer := &http.Client{Jar: jar}

	response, err := buyer.PostForm(server.URL+"/orders", nil)
	if err != nil {
		t.Fatal(err)
	}
	html, _ := io.ReadAll(response.Body)
	response.Body.Close()
	id := strings.TrimPrefix(response.Request.URL.Path, "/orders/")
	if !strings.Contains(string(html), `reference="`+id+`"`) {
		t.Fatalf("the order page shows no checkout: %s", html)
	}
	post := func(client *http.Client, path, body string) (int, map[string]any) {
		t.Helper()
		response, err := client.Post(server.URL+"/openreceive"+path, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var answer map[string]any
		_ = json.NewDecoder(response.Body).Decode(&answer)
		return response.StatusCode, answer
	}
	if status, _ := post(&http.Client{}, "/checkouts", `{"reference":"`+id+`"}`); status != http.StatusForbidden {
		t.Fatalf("a stranger got %d", status)
	}
	status, answer := post(buyer, "/checkouts", `{"reference":"`+id+`"}`)
	if status != http.StatusCreated {
		t.Fatalf("got %d %v", status, answer)
	}
	hash := answer["checkout"].(map[string]any)["payment_hash"].(string)
	if err := wallet.Settle(hash); err != nil {
		t.Fatal(err)
	}
	if _, answer = post(buyer, "/payments/check", `{"reference":"`+id+`","payment_hash":"`+hash+`"}`); answer["status"] != "settled" {
		t.Fatalf("a paid order reads %v", answer)
	}
	response, err = buyer.Get(server.URL + "/orders/" + id)
	if err != nil {
		t.Fatal(err)
	}
	html, _ = io.ReadAll(response.Body)
	response.Body.Close()
	if !strings.Contains(string(html), "Paid, thank you.") || strings.Contains(string(html), "<openreceive-checkout") {
		t.Fatalf("the page of a paid order: %s", html)
	}
}
