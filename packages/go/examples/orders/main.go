// Command orders is a small shop that takes Lightning payments through the
// direct Go API, with its own routes and its own order table.
//
//	NWC_URI='nostr+walletconnect://…' go run ./orders
//	curl -c jar -b jar -X POST localhost:8080/orders
//	curl -b jar localhost:8080/orders/1
//
// Without NWC_URI it uses a pretend wallet that pays every invoice after five
// seconds, so the whole flow can be seen with no wallet.
package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	_ "modernc.org/sqlite"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

// The shop's own table. The price is written when the order is made, and the
// payer never sends one.
const shopTables = `CREATE TABLE IF NOT EXISTS orders (
	id INTEGER PRIMARY KEY,
	owner TEXT NOT NULL,
	price_usd TEXT NOT NULL,
	delivered_at INTEGER
)`

type shop struct {
	db     *sql.DB
	engine *openreceive.Engine
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	file := "orders.db"
	if os.Getenv("NWC_URI") == "" {
		// The pretend wallet forgets its invoices when it stops, so its orders
		// are not kept either.
		folder, err := os.MkdirTemp("", "orders")
		if err != nil {
			return err
		}
		defer os.RemoveAll(folder)
		file = filepath.Join(folder, file)
	}
	db, err := sql.Open("sqlite", "file:"+file+"?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	defer db.Close()

	options := openreceive.Options{WalletURI: os.Getenv("NWC_URI")}
	if options.WalletURI == "" {
		log.Print("NWC_URI is not set: using a pretend wallet that pays by itself")
		options.Wallet, options.PriceSource = pretendWallet(ctx), testkit.Prices{}
	}
	shop, err := open(ctx, db, options)
	if err != nil {
		return err
	}
	defer shop.engine.Close()
	if options.WalletURI != "" {
		if _, err := shop.engine.Preflight(ctx); err != nil {
			return err // a wallet that cannot receive, or that could spend
		}
	}

	// The worker finds payments also when nobody is looking at a page.
	worker := make(chan error, 1)
	go func() { worker <- shop.engine.Run(ctx) }()

	address := cmp.Or(os.Getenv("ADDR"), "localhost:8080")
	server := &http.Server{Addr: address, Handler: shop.routes(), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		ending, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(ending)
	}()
	log.Printf("POST http://%s/orders", address)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return <-worker
}

// open applies the tables and connects the payments to the shop's orders.
func open(ctx context.Context, db *sql.DB, options openreceive.Options) (*shop, error) {
	// A real application gives these statements to its migration tool.
	statements, err := openreceive.Migration(openreceive.SQLite, "", "")
	if err != nil {
		return nil, err
	}
	for _, statement := range append(statements, shopTables) {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return nil, err
		}
	}
	options.OnPaid = deliver
	engine, err := openreceive.New(ctx, db, options)
	if err != nil {
		return nil, err
	}
	return &shop{db: db, engine: engine}, nil
}

// deliver runs inside the transaction that records the payment. The order is
// delivered and the payment recorded together, or neither.
func deliver(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
	var price string
	if err := tx.QueryRowContext(ctx, "SELECT price_usd FROM orders WHERE id = ?", paid.Reference).Scan(&price); err != nil {
		return err
	}
	if !paid.Original.Equal(openreceive.Fiat("USD", price)) {
		return errors.New("the payment is not for this order's price")
	}
	_, err := tx.ExecContext(ctx, "UPDATE orders SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL", paid.PaidAt.Unix(), paid.Reference)
	return err
}

func (s *shop) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /orders", s.buy)
	mux.HandleFunc("GET /orders/{id}", s.status)
	return mux
}

// buy makes an order and answers with its invoice.
func (s *shop) buy(w http.ResponseWriter, r *http.Request) {
	const price = "1.00"
	added, err := s.db.ExecContext(r.Context(), "INSERT INTO orders (owner, price_usd) VALUES (?, ?)", session(w, r), price)
	if err != nil {
		fail(w, err)
		return
	}
	id, err := added.LastInsertId()
	if err != nil {
		fail(w, err)
		return
	}
	checkout, err := s.engine.IssueLightning(r.Context(), openreceive.LightningRequest{
		Reference: strconv.FormatInt(id, 10), Amount: openreceive.Fiat("USD", price), Description: "One coffee",
	})
	if err != nil {
		fail(w, err)
		return
	}
	reply(w, http.StatusCreated, map[string]any{
		"order": id, "invoice": checkout.Bolt11, "payment_hash": checkout.PaymentHash,
		"sats": checkout.AmountMsats / 1000, "expires_at": checkout.ExpiresAt,
	})
}

// status answers from the database alone, and only to the buyer.
func (s *shop) status(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var owner string
	err := s.db.QueryRowContext(r.Context(), "SELECT owner FROM orders WHERE id = ?", id).Scan(&owner)
	if err != nil || subtle.ConstantTimeCompare([]byte(owner), []byte(session(w, r))) != 1 {
		http.NotFound(w, r)
		return
	}
	attempts, err := s.engine.Attempts(r.Context(), id)
	if err != nil {
		fail(w, err)
		return
	}
	paid := false
	for _, attempt := range attempts {
		paid = paid || attempt.Status == openreceive.Settled
	}
	reply(w, http.StatusOK, map[string]any{"order": id, "paid": paid})
}

// session gives each browser a random id. Whoever has it owns the order.
func session(w http.ResponseWriter, r *http.Request) string {
	if cookie, err := r.Cookie("session"); err == nil && cookie.Value != "" {
		return cookie.Value
	}
	id := rand.Text()
	http.SetCookie(w, &http.Cookie{Name: "session", Value: id, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
	return id
}

func fail(w http.ResponseWriter, err error) {
	known := openreceive.AsError(err)
	log.Printf("%v (%s)", known, known.Detail())
	reply(w, known.Status, map[string]any{"error": known.Message, "retry": known.Retryable})
}

func reply(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func pretendWallet(ctx context.Context) *testkit.Wallet {
	wallet := testkit.NewWallet(nil)
	go func() {
		for ctx.Err() == nil {
			time.Sleep(time.Second)
			for _, invoice := range wallet.Invoices() {
				if invoice.State == "pending" && time.Since(invoice.CreatedAt) > 5*time.Second {
					_ = wallet.Settle(invoice.PaymentHash)
					_, _ = wallet.Notify(invoice.PaymentHash)
				}
			}
		}
	}()
	return wallet
}
