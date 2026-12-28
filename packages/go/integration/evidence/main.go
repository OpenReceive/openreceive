// Command evidence measures what the engine costs a process: memory, goroutines,
// sockets, allocations for each call, and how long a restart needs to find the
// payments that arrived while nothing was running.
//
//	go run ./integration/evidence
//
// It prints a Markdown table. The wallet and its relay run in a child process,
// so their memory is not counted. They answer over a real TLS socket after 30
// ms, as a relay on another continent might. SQLite is a file on this disk.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwctest"
)

const latency = 30 * time.Millisecond

func main() {
	if len(os.Args) == 3 && os.Args[1] == "wallet" {
		strangers, _ := strconv.Atoi(os.Args[2])
		serve(strangers)
		return
	}
	fmt.Printf("%s %s/%s, %d CPUs\n\n", runtime.Version(), runtime.GOOS, runtime.GOARCH, runtime.NumCPU())
	fmt.Println("| Measurement | Small wallet | Busy wallet |\n| --- | ---: | ---: |")
	small, err := measure(5, 20)
	if err != nil {
		log.Fatal(err)
	}
	busy, err := measure(201, 10_000)
	if err != nil {
		log.Fatal(err)
	}
	for i := range small {
		fmt.Printf("| %s | %s | %s |\n", small[i][0], small[i][1], busy[i][1])
	}
}

// measure takes one shop through a day: start, sell, stop, get paid, start.
func measure(orders, strangers int) (rows [][2]string, err error) {
	row := func(name, format string, values ...any) {
		rows = append(rows, [2]string{name, fmt.Sprintf(format, values...)})
	}
	ctx := context.Background()
	wallet, stop, err := startWallet(strangers)
	if err != nil {
		return nil, err
	}
	defer stop()
	folder, err := os.MkdirTemp("", "evidence")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(folder)
	db, err := sql.Open("sqlite", "file:"+filepath.Join(folder, "shop.db")+"?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	statements, err := openreceive.Migration(openreceive.SQLite, "", "")
	if err != nil {
		return nil, err
	}
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return nil, err
		}
	}
	var mu sync.Mutex
	paid := map[string]int{}
	options := openreceive.Options{
		WalletURI: wallet.URI, HTTPClient: wallet.client, DisablePrices: true, Logger: slog.New(slog.DiscardHandler),
		OnPaid: func(_ context.Context, _ openreceive.Tx, attempt openreceive.Attempt) error {
			mu.Lock()
			defer mu.Unlock()
			paid[attempt.Reference]++
			return nil
		},
	}
	row("Orders waiting / other payments in the wallet's window", "%d / %d", orders, strangers)
	before := usage()
	row("Process memory before New (resident)", "%.1f MB", rss())
	engine, err := openreceive.New(ctx, db, options)
	if err != nil {
		return nil, err
	}
	started := time.Now()
	first := order(0)
	made, err := engine.IssueLightning(ctx, first)
	if err != nil {
		return nil, err
	}
	row("First invoice, with the wallet check and TLS", "%d ms", time.Since(started).Milliseconds())
	started = time.Now()
	for i := 1; i < orders; i++ {
		if _, err := engine.IssueLightning(ctx, order(i)); err != nil {
			return nil, err
		}
	}
	row("Each further invoice", "%.0f ms", float64(time.Since(started).Milliseconds())/float64(orders-1))
	row("Allocations: Lookup", "%s", allocations(200, func() error { _, err := engine.Lookup(ctx, first.Reference, made.PaymentHash); return err }))
	row("Allocations: IssueLightning, same invoice again", "%s", allocations(200, func() error { _, err := engine.IssueLightning(ctx, first); return err }))
	row("Allocations: IssueLightning, a new invoice", "%s", allocations(20, newOrders(ctx, engine, 1_000_000)))
	idle := settledUsage()
	row("Added while idle, no worker", "%d goroutines, %d sockets", idle.goroutines-before.goroutines, idle.sockets-before.sockets)
	if err := engine.Close(); err != nil {
		return nil, err
	}
	closed := settledUsage()
	row("Left after Close", "%d goroutines, %d sockets", closed.goroutines-before.goroutines, closed.sockets-before.sockets)

	// Everybody pays while no process runs. Then one starts.
	if err := wallet.payAll(); err != nil {
		return nil, err
	}
	engine, err = openreceive.New(ctx, db, options)
	if err != nil {
		return nil, err
	}
	running, end := context.WithCancel(ctx)
	worker := make(chan error, 1)
	started = time.Now()
	go func() { worker <- engine.Run(running) }()
	count := func() int { mu.Lock(); defer mu.Unlock(); return len(paid) }
	for count() < orders+20+1 {
		if time.Since(started) > 5*time.Minute {
			end()
			return nil, fmt.Errorf("only %d payments were found", count())
		}
		time.Sleep(10 * time.Millisecond)
	}
	row("Restart to every payment recorded", "%.1f s for %d payments", time.Since(started).Seconds(), count())
	for reference, times := range paid {
		if times != 1 {
			end()
			return nil, fmt.Errorf("%s was delivered %d times", reference, times)
		}
	}
	busyUse := settledUsage()
	row("Added with Run, waiting", "%d goroutines, %d sockets", busyUse.goroutines-before.goroutines, busyUse.sockets-before.sockets)
	row("Process memory then (resident)", "%.1f MB", rss())
	started = time.Now()
	end()
	if err := errors.Join(<-worker, engine.Close()); err != nil {
		return nil, err
	}
	row("Cancel to stopped", "%d ms", time.Since(started).Milliseconds())
	closed = settledUsage()
	row("Left after Close", "%d goroutines, %d sockets", closed.goroutines-before.goroutines, closed.sockets-before.sockets)
	return rows, nil
}

func order(i int) openreceive.LightningRequest {
	return openreceive.LightningRequest{Reference: "order-" + strconv.Itoa(i), Amount: openreceive.Sats(1000)}
}

func newOrders(ctx context.Context, engine *openreceive.Engine, next int) func() error {
	return func() error {
		next++
		_, err := engine.IssueLightning(ctx, order(next))
		return err
	}
}

func allocations(times int, call func() error) string {
	if err := call(); err != nil {
		log.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for range times {
		if err := call(); err != nil {
			log.Fatal(err)
		}
	}
	runtime.ReadMemStats(&after)
	return fmt.Sprintf("%d (%d KB)", (after.Mallocs-before.Mallocs)/uint64(times), (after.TotalAlloc-before.TotalAlloc)/uint64(times)/1024)
}

type use struct{ goroutines, sockets int }

func usage() use {
	found := use{goroutines: runtime.NumGoroutine()}
	files, _ := os.ReadDir("/proc/self/fd")
	for _, file := range files {
		if target, _ := os.Readlink("/proc/self/fd/" + file.Name()); strings.HasPrefix(target, "socket:") {
			found.sockets++
		}
	}
	return found
}

func settledUsage() use {
	time.Sleep(500 * time.Millisecond)
	return usage()
}

// rss is the resident memory of this process in megabytes, after a collection.
func rss() float64 {
	runtime.GC()
	status, _ := os.ReadFile("/proc/self/statm")
	fields := strings.Fields(string(status))
	if len(fields) < 2 {
		return 0
	}
	pages, _ := strconv.Atoi(fields[1])
	return float64(pages*os.Getpagesize()) / (1 << 20)
}

// The child process.

type address struct {
	URI, Certificate string
	client           *http.Client
	control          func() error
}

func (a address) payAll() error { return a.control() }

func startWallet(strangers int) (address, func(), error) {
	child := exec.Command(os.Args[0], "wallet", strconv.Itoa(strangers))
	child.Stderr = os.Stderr
	input, err := child.StdinPipe()
	if err != nil {
		return address{}, nil, err
	}
	output, err := child.StdoutPipe()
	if err != nil {
		return address{}, nil, err
	}
	if err := child.Start(); err != nil {
		return address{}, nil, err
	}
	lines := bufio.NewReader(output)
	line, err := lines.ReadBytes('\n')
	var made address
	if err != nil || json.Unmarshal(line, &made) != nil {
		return address{}, nil, errors.New("the wallet did not start")
	}
	trusted := x509.NewCertPool()
	trusted.AppendCertsFromPEM([]byte(made.Certificate))
	made.client = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: trusted}}}
	made.control = func() error {
		if _, err := input.Write([]byte("pay\n")); err != nil {
			return err
		}
		_, err := lines.ReadBytes('\n')
		return err
	}
	return made, func() { _ = input.Close(); _ = child.Wait() }, nil
}

func serve(strangers int) {
	var mu sync.Mutex
	var history []map[string]any // oldest first
	next := 0
	add := func(kind string, at int64) map[string]any {
		next++
		hash := fmt.Sprintf("%064x", next)
		made := map[string]any{"type": "incoming", "payment_hash": hash, "invoice": "lnbc" + hex.EncodeToString([]byte(hash[56:])), "amount": 1000_000, "created_at": at, "expires_at": at + 600, "state": kind}
		if kind == "settled" {
			made["settled_at"] = at
		}
		history = append(history, made)
		return made
	}
	for range strangers {
		add("settled", time.Now().Unix())
	}
	number := func(params map[string]any, name string, otherwise int64) int64 {
		if value, ok := params[name].(json.Number); ok {
			if whole, err := value.Int64(); err == nil {
				return whole
			}
		}
		return otherwise
	}
	wallet := nwctest.NewWallet(func(method string, params map[string]any) (any, error) {
		time.Sleep(latency)
		mu.Lock()
		defer mu.Unlock()
		if method == "make_invoice" {
			made := add("pending", time.Now().Unix())
			made["amount"] = number(params, "amount", 0)
			return made, nil
		}
		from, until := number(params, "from", 0), number(params, "until", 1<<60)
		offset, limit := number(params, "offset", 0), min(number(params, "limit", 20), 20)
		page := []map[string]any{}
		for i := len(history) - 1; i >= 0 && int64(len(page)) < limit; i-- {
			at := history[i]["created_at"].(int64)
			if at < from || at > until || (history[i]["state"] != "settled" && params["unpaid"] != true) {
				continue
			}
			if offset > 0 {
				offset--
				continue
			}
			page = append(page, history[i])
		}
		return map[string]any{"transactions": page}, nil
	})
	relay := nwctest.NewTLSRelay(wallet)
	defer relay.Close()
	code := "nostr+walletconnect://" + wallet.Pubkey() + "?relay=" + url.QueryEscape(relay.URL) + "&secret=" + nwctest.ClientSecret
	_ = json.NewEncoder(os.Stdout).Encode(address{URI: code, Certificate: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: relay.Certificate()}))})
	for commands := bufio.NewScanner(os.Stdin); commands.Scan(); {
		mu.Lock()
		for _, made := range history {
			if made["state"] == "pending" {
				made["state"], made["settled_at"] = "settled", time.Now().Unix()
			}
		}
		mu.Unlock()
		fmt.Println("paid")
	}
}
