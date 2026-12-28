// Command livesmoke checks the Go engine against services this repository did not
// write. It is the twin of tools/live-nwc-test/php-smoke.php and
// swap-service.php:
//
//	nwc   checks that the wallet in NWC_URI can only receive and, with
//	      OPENRECEIVE_LIVE_CREATE_INVOICE=1, makes one invoice and looks for it
//	      with the engine's own pass over the wallet's history
//	swap  asks the providers in LSC_URI_PRIMARY and LSC_URI_BACKUP for their
//	      coins and one price, and never makes an order
//
// tools/live-nwc-test/go-smoke.sh runs it and gives it the codes on stdin, as
// NAME=value lines. They are never in the arguments, the environment or the
// output.
package main

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
)

func main() {
	codes := map[string]string{}
	for lines := bufio.NewScanner(os.Stdin); lines.Scan(); {
		if name, code, found := strings.Cut(lines.Text(), "="); found {
			codes[name] = code
		}
	}
	mode := ""
	if len(os.Args) > 1 {
		mode = os.Args[1]
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	var err error
	switch mode {
	case "nwc":
		err = wallet(ctx, codes["NWC_URI"])
	case "swap":
		err = swaps(ctx, codes)
	default:
		err = errors.New("usage: livesmoke <nwc|swap>")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, redact.Line(describe(err)))
		os.Exit(1)
	}
}

func describe(err error) string {
	if known := new(openreceive.Error); errors.As(err, &known) && known.Detail() != "" {
		return known.Error() + " (" + known.Detail() + ")"
	}
	return err.Error()
}

// engine is the engine an application gets, on a new SQLite file.
func engine(ctx context.Context, options openreceive.Options) (*openreceive.Engine, func(), error) {
	folder, err := os.MkdirTemp("", "openreceive-smoke")
	if err != nil {
		return nil, nil, err
	}
	db, err := sql.Open("sqlite", "file:"+filepath.Join(folder, "smoke.db"))
	if err != nil {
		return nil, nil, err
	}
	statements, err := openreceive.Migration(openreceive.SQLite, "", "")
	if err != nil {
		return nil, nil, err
	}
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return nil, nil, err
		}
	}
	options.OnPaid = func(context.Context, openreceive.Tx, openreceive.Attempt) error { return nil }
	options.DisablePrices = true
	options.Logger = slog.New(slog.DiscardHandler)
	made, err := openreceive.New(ctx, db, options)
	return made, func() {
		_ = made.Close()
		_ = db.Close()
		_ = os.RemoveAll(folder)
	}, err
}

func wallet(ctx context.Context, code string) error {
	engine, end, err := engine(ctx, openreceive.Options{WalletURI: code})
	if err != nil {
		return err
	}
	defer end()
	info, err := engine.Preflight(ctx)
	if err != nil {
		return err
	}
	fmt.Println("Go NWC preflight ready: true")
	fmt.Println("Advertised method count:", len(info.Methods))
	if os.Getenv("OPENRECEIVE_LIVE_CREATE_INVOICE") != "1" {
		fmt.Println("OPENRECEIVE_LIVE_CREATE_INVOICE is not 1; skipping Go invoice creation.")
		return nil
	}
	made, err := engine.IssueLightning(ctx, openreceive.LightningRequest{
		Reference: "smoke", Amount: openreceive.Sats(1), Description: "OpenReceive Go live smoke",
	})
	if err != nil {
		return err
	}
	fmt.Printf("Created Go live invoice payment hash prefix: %s...\n", made.PaymentHash[:8])
	pass, err := engine.Reconcile(ctx)
	if err != nil {
		return err
	}
	// A walk that did not finish leaves the invoice out: that proves nothing.
	status := "scan_incomplete"
	for _, check := range pass.Checks {
		if check.PaymentHash == made.PaymentHash {
			status = string(check.Status)
		}
	}
	fmt.Println("Initial Go payment status via production reconcile:", status)
	return nil
}

func swaps(ctx context.Context, codes map[string]string) error {
	var uris []string
	for _, name := range []string{"LSC_URI_PRIMARY", "LSC_URI_BACKUP"} {
		if codes[name] != "" {
			uris = append(uris, codes[name])
		}
	}
	if len(uris) == 0 {
		return errors.New("no swap code reached the Go smoke")
	}
	fmt.Println("Go swap service check (read-only: the coin list and one price; no order is made).")
	// Above every listed coin's minimum when this was written.
	amount := openreceive.Sats(100_000)
	// A price the provider declined for the amount or the pair is still an answer.
	answers := []string{"", "amount_too_small", "amount_too_large", "pair_temporarily_unavailable"}
	for i, uri := range uris {
		err := func() error {
			engine, end, err := engine(ctx, openreceive.Options{Wallet: noWallet{}, SwapURIs: []string{uri}})
			if err != nil {
				return err
			}
			defer end()
			methods, err := engine.PaymentMethods(ctx, amount)
			if err != nil {
				return err
			}
			var listed []string
			for _, method := range methods {
				if slices.Contains(answers, method.Reason) {
					listed = append(listed, method.Asset)
				}
			}
			if len(listed) == 0 {
				return fmt.Errorf("swap provider %d listed no coins", i+1)
			}
			asset := listed[0]
			if slices.Contains(listed, "USDT_TRON") {
				asset = "USDT_TRON"
			}
			quote, err := engine.QuoteSwap(ctx, amount, asset)
			if err != nil {
				return err
			}
			if !slices.Contains(answers, quote.Reason) {
				return fmt.Errorf("swap provider %d gave no price for %s: %s", i+1, asset, quote.Reason)
			}
			price := "available"
			if !quote.Available {
				price = "not available (" + quote.Reason + ")"
			}
			fmt.Printf("Swap provider %d of %d: %d coins listed; price read for %s: %s.\n", i+1, len(uris), len(listed), asset, price)
			return nil
		}()
		if err != nil {
			return err
		}
	}
	fmt.Printf("Swap service answered the Go engine: %d provider(s), no order made.\n", len(uris))
	return nil
}

// noWallet is for the swap check, which has no use for one.
type noWallet struct{}

var errNoWallet = errors.New("this check has no wallet")

func (noWallet) Info(context.Context) (openreceive.WalletInfo, error) {
	return openreceive.WalletInfo{}, errNoWallet
}

func (noWallet) MakeInvoice(context.Context, openreceive.InvoiceRequest) (openreceive.Invoice, error) {
	return openreceive.Invoice{}, errNoWallet
}

func (noWallet) ListTransactions(context.Context, openreceive.TransactionQuery) (openreceive.TransactionPage, error) {
	return openreceive.TransactionPage{}, errNoWallet
}
