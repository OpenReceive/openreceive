// Command storefront is a one-product shop that shows the OpenReceive checkout
// on its order page. The checkout talks to the routes under /openreceive/, and
// lets a payer use Lightning or, with a swap provider, another asset.
//
//	NWC_URI='nostr+walletconnect://…' go run ./storefront
//
// Without NWC_URI it uses a pretend wallet and a pretend swap provider that
// settle by themselves, so the whole flow can be seen with neither.
//
// README.md says where the checkout's script and stylesheet come from.
package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"errors"
	"html/template"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	_ "modernc.org/sqlite"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/openreceivehttp"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

const (
	product = "Demo sticker"
	price   = "5.00" // US dollars
)

const shopTables = `CREATE TABLE IF NOT EXISTS orders (
	id TEXT PRIMARY KEY,
	buyer TEXT NOT NULL,
	product TEXT NOT NULL,
	price_usd TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'open',
	swap_payment_hash TEXT NOT NULL DEFAULT ''
)`

//go:embed page.html
var pageHTML string

var page = template.Must(template.New("page").Parse(pageHTML))

type shop struct {
	db       *sql.DB
	engine   *openreceive.Engine
	payments http.Handler
}

type order struct{ ID, Buyer, Product, Price, State, SwapHash string }

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	file := "storefront.db"
	if os.Getenv("NWC_URI") == "" {
		// The pretend wallet forgets its invoices when it stops, so its orders
		// are not kept either.
		folder, err := os.MkdirTemp("", "storefront")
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

	options := openreceive.Options{
		WalletURI: os.Getenv("NWC_URI"),
		// Optional: a provider that turns USDT, USDC, SOL or ETH into Lightning.
		SwapURIs:  swapURIs(),
		MintLimit: openreceive.MintLimit{PerHour: 60},
	}
	if options.WalletURI == "" {
		log.Print("NWC_URI is not set: using a pretend wallet and swap provider that settle by themselves")
		pretend(ctx, &options)
	}
	shop, err := open(ctx, db, options)
	if err != nil {
		return err
	}
	defer shop.engine.Close()
	if options.WalletURI != "" {
		if _, err := shop.engine.Preflight(ctx); err != nil {
			return err
		}
	}

	// Payments are also found while nobody has a page open.
	worker := make(chan error, 1)
	go func() { worker <- shop.engine.Run(ctx) }()

	assets := cmp.Or(os.Getenv("CHECKOUT_DIR"), "openreceive-checkout")
	mux := http.NewServeMux()
	mux.Handle("/", shop.routes())
	mux.Handle("GET /openreceive-checkout/", http.StripPrefix("/openreceive-checkout/", http.FileServer(http.Dir(assets))))
	address := cmp.Or(os.Getenv("ADDR"), "localhost:8080")
	server := &http.Server{Addr: address, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		ending, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(ending)
	}()
	log.Printf("open http://%s", address)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return <-worker
}

func swapURIs() []string {
	var uris []string
	for _, name := range []string{"LSC_URI_PRIMARY", "LSC_URI_BACKUP"} {
		if uri := os.Getenv(name); uri != "" {
			uris = append(uris, uri)
		}
	}
	return uris
}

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
	s := &shop{db: db}
	options.OnPaid = s.deliver
	if s.engine, err = openreceive.New(ctx, db, options); err != nil {
		return nil, err
	}
	s.payments, err = openreceivehttp.New(s.engine, openreceivehttp.Options{Authorize: s.mayPay, AmountFor: s.priceOf})
	if err != nil {
		return nil, errors.Join(err, s.engine.Close())
	}
	return s, nil
}

// mayPay lets only the browser that made an order pay for it.
func (s *shop) mayPay(r *http.Request, call openreceivehttp.Call) (bool, error) {
	found, err := s.find(r.Context(), call.Reference)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil && found.Buyer == buyer(r), err
}

// priceOf reads the price from the order. The payer never sends one.
func (s *shop) priceOf(ctx context.Context, reference string) (openreceivehttp.Order, error) {
	found, err := s.find(ctx, reference)
	if errors.Is(err, sql.ErrNoRows) {
		return openreceivehttp.Order{}, openreceive.ErrUnknownReference
	}
	return openreceivehttp.Order{Amount: openreceive.Fiat("USD", found.Price), Description: found.Product}, err
}

// deliver runs inside the transaction that records the payment.
func (s *shop) deliver(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
	_, err := tx.ExecContext(ctx, "UPDATE orders SET state = 'paid' WHERE id = ? AND state = 'open'", paid.Reference)
	return err
}

func (s *shop) find(ctx context.Context, id string) (order, error) {
	var found order
	err := s.db.QueryRowContext(ctx, "SELECT id, buyer, product, price_usd, state, swap_payment_hash FROM orders WHERE id = ?", id).
		Scan(&found.ID, &found.Buyer, &found.Product, &found.Price, &found.State, &found.SwapHash)
	return found, err
}

func (s *shop) routes() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/openreceive/", s.payments)
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		render(w, map[string]any{"Product": product, "Price": price})
	})
	mux.HandleFunc("POST /orders", s.buy)
	mux.HandleFunc("GET /orders/{id}", s.show)
	mux.HandleFunc("POST /orders/{id}/swap", s.rememberSwap)
	// A form on another site cannot make an order in a visitor's name.
	return http.NewCrossOriginProtection().Handler(mux)
}

func (s *shop) buy(w http.ResponseWriter, r *http.Request) {
	id, visitor := rand.Text(), buyer(r)
	if visitor == "" {
		visitor = rand.Text()
		http.SetCookie(w, &http.Cookie{Name: "buyer", Value: visitor, Path: "/", MaxAge: 30 * 86_400, HttpOnly: true, SameSite: http.SameSiteLaxMode})
	}
	if _, err := s.db.ExecContext(r.Context(), "INSERT INTO orders (id, buyer, product, price_usd) VALUES (?, ?, ?, ?)", id, visitor, product, price); err != nil {
		log.Print(err)
		http.Error(w, "The order could not be saved.", http.StatusInternalServerError)
		return
	}
	http.Redirect(w, r, "/orders/"+id, http.StatusSeeOther)
}

// show is the order's own page. A payer can reload or bookmark it to come back
// to a payment that is on its way.
func (s *shop) show(w http.ResponseWriter, r *http.Request) {
	found, err := s.find(r.Context(), r.PathValue("id"))
	if err != nil || found.Buyer != buyer(r) {
		http.NotFound(w, r)
		return
	}
	render(w, map[string]any{"Product": found.Product, "Price": found.Price, "Order": found})
}

// rememberSwap keeps the order's swap, so that a payer whose deposit was short
// or late finds its refund on a later visit, also from another page.
func (s *shop) rememberSwap(w http.ResponseWriter, r *http.Request) {
	id, hash := r.PathValue("id"), r.FormValue("payment_hash")
	found, err := s.find(r.Context(), id)
	if err != nil || found.Buyer != buyer(r) {
		http.NotFound(w, r)
		return
	}
	// The payment has to be one of this order's.
	if _, err := s.engine.Lookup(r.Context(), id, hash); err != nil {
		http.Error(w, "The payment is not one of this order.", openreceive.AsError(err).Status)
		return
	}
	if _, err := s.db.ExecContext(r.Context(), "UPDATE orders SET swap_payment_hash = ? WHERE id = ?", hash, id); err != nil {
		log.Print(err)
		http.Error(w, "The swap could not be saved.", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func buyer(r *http.Request) string {
	cookie, err := r.Cookie("buyer")
	if err != nil {
		return ""
	}
	return cookie.Value
}

func render(w http.ResponseWriter, data any) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if err := page.Execute(w, data); err != nil {
		log.Print(err)
	}
}

func pretend(ctx context.Context, options *openreceive.Options) {
	wallet, provider := testkit.NewWallet(nil), testkit.NewSwapProvider(nil)
	options.Wallet, options.PriceSource = wallet, testkit.Prices{}
	options.SwapURIs, options.SwapProviders = nil, []openreceive.SwapProvider{provider}
	go func() {
		for ctx.Err() == nil {
			time.Sleep(time.Second)
			for _, invoice := range wallet.Invoices() {
				if invoice.State == "pending" && time.Since(invoice.CreatedAt) > 10*time.Second {
					_ = wallet.Settle(invoice.PaymentHash)
					_, _ = wallet.Notify(invoice.PaymentHash)
				}
			}
		}
	}()
}
