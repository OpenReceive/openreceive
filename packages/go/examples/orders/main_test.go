package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

func TestABuyerPaysAndOnlyTheBuyerSeesIt(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "orders.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	clock := testkit.NewClock(time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))
	wallet := testkit.NewWallet(clock.Now)
	shop, err := open(context.Background(), db, openreceive.Options{Wallet: wallet, Clock: clock.Now, PriceSource: testkit.Prices{}})
	if err != nil {
		t.Fatal(err)
	}
	defer shop.engine.Close()
	server := httptest.NewServer(shop.routes())
	defer server.Close()
	jar, _ := cookiejar.New(nil)
	buyer := &http.Client{Jar: jar}

	ask := func(client *http.Client, method, path string) (int, map[string]any) {
		t.Helper()
		request, _ := http.NewRequest(method, server.URL+path, nil)
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var body map[string]any
		_ = json.NewDecoder(response.Body).Decode(&body)
		return response.StatusCode, body
	}

	status, order := ask(buyer, "POST", "/orders")
	if status != http.StatusCreated || order["sats"] != 2000.0 {
		t.Fatalf("got %d %v", status, order)
	}
	if _, body := ask(buyer, "GET", "/orders/1"); body["paid"] != false {
		t.Fatalf("an unpaid order reads %v", body)
	}
	if err := wallet.Settle(order["payment_hash"].(string)); err != nil {
		t.Fatal(err)
	}
	if _, err := shop.engine.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, body := ask(buyer, "GET", "/orders/1"); body["paid"] != true {
		t.Fatalf("a paid order reads %v", body)
	}
	if status, _ := ask(&http.Client{}, "GET", "/orders/1"); status != http.StatusNotFound {
		t.Fatalf("a stranger got %d", status)
	}
	var delivered sql.NullInt64
	if err := db.QueryRow("SELECT delivered_at FROM orders WHERE id = 1").Scan(&delivered); err != nil || !delivered.Valid {
		t.Fatalf("the order was not delivered: %v", err)
	}
}
