package nwc_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwctest"
)

var paymentHash = strings.Repeat("ab", 32)

func history(string, map[string]any) (any, error) {
	return map[string]any{"transactions": []any{}}, nil
}

func setup(t *testing.T, handler nwctest.Handler, change func(*nwctest.Wallet)) (*nwctest.Wallet, *nwctest.Relay, *nwc.Client) {
	t.Helper()
	wallet := nwctest.NewWallet(handler)
	if change != nil {
		change(wallet)
	}
	relay := nwctest.NewRelay(wallet)
	t.Cleanup(relay.Close)
	return wallet, relay, client(t, wallet, nil, 5*time.Second, relay.URL)
}

func client(t *testing.T, wallet *nwctest.Wallet, transport *http.Client, timeout time.Duration, relays ...string) *nwc.Client {
	t.Helper()
	c, err := nwc.NewClient(nwc.NewConnection(wallet.Pubkey(), nwctest.ClientSecret, relays...), transport, timeout)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func eventually(t *testing.T, what string, condition func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !condition(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("never happened: %s", what)
		}
	}
}

func codeOf(err error) string {
	var failure *nwc.Error
	if errors.As(err, &failure) {
		return failure.Code
	}
	return ""
}

func TestInvoiceRoundTrip(t *testing.T) {
	for _, modes := range [][]string{{nwc.ModeNIP44, nwc.ModeNIP04}, {nwc.ModeNIP04}, {nwc.ModeNIP04, nwc.ModeNIP44}, nil} {
		t.Run(fmt.Sprint(modes), func(t *testing.T) {
			wallet, _, c := setup(t, func(_ string, params map[string]any) (any, error) {
				return map[string]any{"invoice": "lnbc-test", "payment_hash": paymentHash, "amount": params["amount"], "created_at": 1000, "expires_at": 1600}, nil
			}, func(w *nwctest.Wallet) { w.Encryption = modes })
			invoice, err := c.MakeInvoice(t.Context(), nwc.InvoiceRequest{AmountMsats: 21000, Description: "two <mangoes>", ExpirySeconds: 600, Metadata: map[string]any{"reference": "r1"}})
			if err != nil {
				t.Fatal(err)
			}
			if want := (nwc.Invoice{Invoice: "lnbc-test", PaymentHash: paymentHash, AmountMsats: 21000, CreatedAt: 1000, ExpiresAt: 1600}); invoice != want {
				t.Errorf("got %+v", invoice)
			}
			requests := wallet.Requests()
			if len(requests) != 1 || requests[0].Params["description"] != "two <mangoes>" {
				t.Errorf("the wallet saw %+v", requests)
			}
		})
	}
}

func TestInfoComesFromTheConnection(t *testing.T) {
	receive := []string{"get_info", "make_invoice", "list_transactions"}
	everything := append(slices.Clone(receive), "pay_invoice", "pay_keysend")
	for name, c := range map[string]struct {
		connection, service []string
		spends              bool
	}{
		"a restricted code on a hub that can spend":     {receive, everything, false},
		"a code that can spend on a hub that hides it":  {everything, receive, true},
		"a wallet without get_info can receive only":    {receive[1:], receive[1:], false},
		"a wallet without get_info that says it spends": {everything[1:], everything[1:], true},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, client := setup(t, history, func(w *nwctest.Wallet) { w.Methods, w.ServiceMethods = c.connection, c.service })
			info, err := client.Info(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			if spends := len(info.SpendMethods()) > 0; spends != c.spends || !info.CanReceive() || info.Mode() != nwc.ModeNIP44 {
				t.Errorf("got %+v", info)
			}
		})
	}
}

func TestInfoFailuresAreNotWeakerAnswers(t *testing.T) {
	// A get_info that fails is a failure. Reading the service's own event in its
	// place would let a code that can spend pass as one that cannot.
	for _, code := range []string{"INTERNAL", "UNAUTHORIZED", "RATE_LIMITED"} {
		wallet, _, c := setup(t, history, nil)
		wallet.Update(func(w *nwctest.Wallet) {
			w.Tamper = func(reply *nwc.Event) []*nwc.Event {
				return []*nwc.Event{rewrite(t, wallet, reply, map[string]any{"result_type": "get_info", "error": map[string]any{"code": code, "message": "no"}})}
			}
		})
		if _, err := c.Info(t.Context()); codeOf(err) != code {
			t.Errorf("%s came back as %v", code, err)
		}
	}
	_, _, c := setup(t, history, func(w *nwctest.Wallet) { w.NoInfoEvent = true })
	if _, err := c.Info(t.Context()); err == nil {
		t.Error("a wallet without an info event passed")
	}
	_, _, c = setup(t, history, func(w *nwctest.Wallet) { w.Encryption = []string{"nip99"} })
	if _, err := c.Info(t.Context()); codeOf(err) != "UNSUPPORTED_ENCRYPTION" {
		t.Errorf("a wallet with no usable encryption: %v", err)
	}
}

// A check that failed because of what the info event said passes once the event
// says something else. The calls in between keep the event they have.
func TestInfoReadsTheEventAgain(t *testing.T) {
	page := nwc.HistoryRequest{Limit: 20}
	wallet, relay, c := setup(t, history, func(w *nwctest.Wallet) { w.Encryption = []string{"nip99"} })
	if _, err := c.Info(t.Context()); codeOf(err) != "UNSUPPORTED_ENCRYPTION" {
		t.Fatalf("a wallet with no usable encryption: %v", err)
	}
	if _, err := c.ListTransactions(t.Context(), page); codeOf(err) != "UNSUPPORTED_ENCRYPTION" {
		t.Errorf("a call before the next check: %v", err)
	}
	wallet.Update(func(w *nwctest.Wallet) { w.Encryption = []string{nwc.ModeNIP44} })
	if info, err := c.Info(t.Context()); err != nil || info.Mode() != nwc.ModeNIP44 {
		t.Fatalf("the corrected wallet: %+v, %v", info, err)
	}
	before := relay.Opened()
	for range 3 {
		if _, err := c.ListTransactions(t.Context(), page); err != nil {
			t.Fatal(err)
		}
	}
	if opened := relay.Opened() - before; opened != 3 {
		t.Errorf("three calls opened %d connections: only a check reads the event again", opened)
	}

	// A wallet without get_info answers with the event's own list of methods.
	receive := []string{"make_invoice", "list_transactions"}
	spending := append(slices.Clone(receive), "pay_invoice")
	wallet, _, c = setup(t, history, func(w *nwctest.Wallet) { w.Methods = spending })
	for _, methods := range [][]string{spending, receive, spending} {
		wallet.Update(func(w *nwctest.Wallet) { w.Methods = methods })
		info, err := c.Info(t.Context())
		if err != nil || !info.CanReceive() || len(info.SpendMethods()) != len(methods)-len(receive) {
			t.Errorf("the event lists %v: got %+v, %v", methods, info, err)
		}
	}
}

// rewrite encrypts another body into a reply and signs it again.
func rewrite(t *testing.T, wallet *nwctest.Wallet, reply *nwc.Event, body any) *nwc.Event {
	t.Helper()
	cipher, err := nwc.NewCipher(wallet.Keys(), reply.Tag("p"))
	if err != nil {
		t.Error(err)
	}
	text, _ := json.Marshal(body)
	changed := *reply
	changed.Content, err = cipher.Encrypt(string(text), nwc.ModeNIP44)
	if err != nil {
		t.Error(err)
	}
	if err := wallet.Keys().Sign(&changed); err != nil {
		t.Error(err)
	}
	return &changed
}

func TestOnlyTheWalletsOwnReplyCounts(t *testing.T) {
	stranger, err := nwc.NewKeys(nwctest.StrangerSecret)
	if err != nil {
		t.Fatal(err)
	}
	forged := func(change func(*nwc.Event)) func(*nwc.Event) []*nwc.Event {
		return func(reply *nwc.Event) []*nwc.Event {
			fake := *reply
			fake.Tags = slices.Clone(reply.Tags)
			change(&fake)
			return []*nwc.Event{&fake}
		}
	}
	for name, tamper := range map[string]func(*nwc.Event) []*nwc.Event{
		"another author": forged(func(e *nwc.Event) { _ = stranger.Sign(e) }),
		"another author claiming the wallet's key": forged(func(e *nwc.Event) {
			author := e.Pubkey
			_ = stranger.Sign(e)
			e.Pubkey = author
		}),
		"a changed body":  forged(func(e *nwc.Event) { e.Content = "AAAA" + e.Content[4:] }),
		"no reply at all": func(*nwc.Event) []*nwc.Event { return nil },
	} {
		t.Run(name, func(t *testing.T) {
			wallet := nwctest.NewWallet(history)
			wallet.Tamper = tamper
			relay := nwctest.NewRelay(wallet)
			defer relay.Close()
			relay.IgnoreFilters()
			c := client(t, wallet, nil, 300*time.Millisecond, relay.URL)
			if _, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); codeOf(err) != "TIMEOUT" {
				t.Errorf("got %v, want a timeout", err)
			}
		})
	}
	t.Run("the real reply after forged and unrelated ones", func(t *testing.T) {
		wallet, relay, c := setup(t, history, nil)
		relay.IgnoreFilters()
		wallet.Update(func(w *nwctest.Wallet) {
			w.Tamper = func(reply *nwc.Event) []*nwc.Event {
				fake := *reply
				_ = stranger.Sign(&fake)
				// The wallet's own answer to another call, which would fail this one.
				other := *rewrite(t, wallet, reply, map[string]any{"result_type": "list_transactions", "result": 5})
				other.Tags = [][]string{{"p", reply.Tag("p")}, {"e", strings.Repeat("0", 64)}}
				_ = wallet.Keys().Sign(&other)
				return []*nwc.Event{&fake, &other, reply, reply}
			}
		})
		if _, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); err != nil {
			t.Error(err)
		}
	})
	t.Run("an answer to another method", func(t *testing.T) {
		wallet, _, c := setup(t, history, nil)
		wallet.Update(func(w *nwctest.Wallet) {
			w.Tamper = func(reply *nwc.Event) []*nwc.Event {
				return []*nwc.Event{rewrite(t, wallet, reply, map[string]any{"result_type": "get_balance", "result": map[string]any{}})}
			}
		})
		if _, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); err == nil {
			t.Error("an answer to get_balance passed as history")
		}
	})
}

func TestWalletRefusals(t *testing.T) {
	_, _, c := setup(t, func(string, map[string]any) (any, error) {
		return nil, &nwctest.Refusal{Code: "QUOTA_EXCEEDED", Message: "come back at nostr+walletconnect://x?secret=abc"}
	}, nil)
	_, err := c.MakeInvoice(t.Context(), nwc.InvoiceRequest{AmountMsats: 1000})
	var refused *nwc.Error
	if !errors.As(err, &refused) || refused.Code != "QUOTA_EXCEEDED" || !refused.Retryable || refused.Unreachable() || strings.Contains(err.Error(), "abc") {
		t.Errorf("got %#v", err)
	}
	for name, result := range map[string]any{
		"no hash":    map[string]any{"invoice": "lnbc", "amount": 1000},
		"no invoice": map[string]any{"payment_hash": paymentHash, "amount": 1000},
		"no amount":  map[string]any{"invoice": "lnbc", "payment_hash": paymentHash},
		"a list":     []any{},
		"nothing":    nil,
	} {
		_, _, c := setup(t, func(string, map[string]any) (any, error) { return result, nil }, nil)
		var broken *nwc.ContractError
		if _, err := c.MakeInvoice(t.Context(), nwc.InvoiceRequest{AmountMsats: 1000}); !errors.As(err, &broken) {
			t.Errorf("%s: %v", name, err)
		}
	}
	_, _, c = setup(t, history, func(w *nwctest.Wallet) { w.RelayRefuses = "blocked: not on the list" })
	if _, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); err == nil || !strings.Contains(err.Error(), "not on the list") {
		t.Errorf("a relay that rejects the event: %v", err)
	}
}

// A reply with neither a result nor an error is not an empty history. Read as
// "the wallet has nothing", it would let a scan past expiry and grace close
// unpaid attempts the wallet never said anything about.
func TestHistoryReplyWithoutAResultFailsTheScan(t *testing.T) {
	for name, body := range map[string]map[string]any{
		"no result":   {"result_type": "list_transactions"},
		"null result": {"result_type": "list_transactions", "result": nil, "error": nil},
	} {
		wallet, _, c := setup(t, history, nil)
		wallet.Update(func(w *nwctest.Wallet) {
			w.Tamper = func(reply *nwc.Event) []*nwc.Event {
				return []*nwc.Event{rewrite(t, wallet, reply, body)}
			}
		})
		session := c.NewSession()
		for how, list := range map[string]func(context.Context, nwc.HistoryRequest) (nwc.Page, error){
			"alone": c.ListTransactions, "in a session": session.ListTransactions,
		} {
			page, err := list(t.Context(), nwc.HistoryRequest{Limit: 20})
			if err == nil || !strings.Contains(err.Error(), "no result") {
				t.Errorf("%s, %s: read as %+v, %v", name, how, page, err)
			}
		}
		session.Close()
	}
	// A result with nothing in it is still the wallet saying it has nothing.
	_, _, c := setup(t, func(string, map[string]any) (any, error) { return map[string]any{}, nil }, nil)
	if page, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); err != nil || page.Rows() != 0 {
		t.Errorf("an empty result: %+v, %v", page, err)
	}
}

func closedPort(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	return "ws://" + listener.Addr().String()
}

func TestUnreachableRelays(t *testing.T) {
	wallet := nwctest.NewWallet(history)
	relay := nwctest.NewRelay(wallet)
	defer relay.Close()
	c := client(t, wallet, nil, 5*time.Second, closedPort(t), relay.URL)
	if _, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); err != nil {
		t.Errorf("the second relay was not used: %v", err)
	}
	c = client(t, wallet, nil, time.Second, closedPort(t), closedPort(t))
	if _, err := c.Info(t.Context()); !nwc.AsError(err).Unreachable() {
		t.Errorf("no relay up: %v", err)
	}
	// A relay that takes the connection and says nothing must not use up the
	// time the next one needs.
	stuck, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer stuck.Close()
	c = client(t, wallet, nil, 2*time.Second, "ws://"+stuck.Addr().String(), relay.URL)
	if _, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); err != nil {
		t.Errorf("a relay that hangs blocked the next: %v", err)
	}
}

func TestSilentRelayAndCancellation(t *testing.T) {
	wallet := nwctest.NewWallet(history)
	relay := nwctest.NewRelay(wallet)
	defer relay.Close()
	relay.Silence(true)
	started := time.Now()
	_, err := client(t, wallet, nil, 300*time.Millisecond, relay.URL).Info(t.Context())
	if codeOf(err) != "TIMEOUT" || !errors.Is(err, context.DeadlineExceeded) || time.Since(started) > 2*time.Second {
		t.Errorf("a silent relay: %v after %v", err, time.Since(started))
	}
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(100*time.Millisecond, cancel)
	started = time.Now()
	if _, err := client(t, wallet, nil, time.Minute, relay.URL).Info(ctx); !errors.Is(err, context.Canceled) || time.Since(started) > 5*time.Second {
		t.Errorf("a cancelled call: %v after %v", err, time.Since(started))
	}
	eventually(t, "the sockets closed", func() bool { return relay.Connections() == 0 })
}

func TestTLSRelay(t *testing.T) {
	wallet := nwctest.NewWallet(history)
	relay := nwctest.NewTLSRelay(wallet)
	defer relay.Close()
	if !strings.HasPrefix(relay.URL, "wss://") {
		t.Fatal(relay.URL)
	}
	if _, err := client(t, wallet, relay.HTTPClient(), 5*time.Second, relay.URL).Info(t.Context()); err != nil {
		t.Error(err)
	}
	if _, err := client(t, wallet, nil, 5*time.Second, relay.URL).Info(t.Context()); err == nil {
		t.Error("an unknown certificate was accepted")
	}
}

func TestSessionSharesOneConnection(t *testing.T) {
	_, relay, c := setup(t, history, nil)
	if _, err := c.Info(t.Context()); err != nil {
		t.Fatal(err)
	}
	page := nwc.HistoryRequest{Limit: 20}
	before := relay.Opened()
	session := c.NewSession()
	for range 3 {
		if _, err := session.ListTransactions(t.Context(), page); err != nil {
			t.Fatal(err)
		}
	}
	if opened := relay.Opened() - before; opened != 1 {
		t.Errorf("three pages opened %d connections", opened)
	}
	eventually(t, "each page closed its subscription", func() bool { return relay.Subscriptions(0) == 0 })
	// The relay hangs up between two pages: the next one connects again.
	relay.DropConnections()
	if _, err := session.ListTransactions(t.Context(), page); err != nil {
		t.Errorf("after a dropped connection: %v", err)
	}
	session.Close()
	session.Close()
	eventually(t, "the session's socket closed", func() bool { return relay.Connections() == 0 })
}

func TestNotifications(t *testing.T) {
	stranger, err := nwc.NewKeys(nwctest.StrangerSecret)
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{nwc.ModeNIP44, nwc.ModeNIP04} {
		t.Run(mode, func(t *testing.T) {
			wallet, relay, c := setup(t, history, func(w *nwctest.Wallet) { w.Encryption = []string{mode} })
			kind := nwc.KindNotificationNIP44
			if mode == nwc.ModeNIP04 {
				kind = nwc.KindNotificationNIP04
			}
			ctx, cancel := context.WithCancel(t.Context())
			var mu sync.Mutex
			var received []string
			ended := make(chan error, 1)
			go func() {
				ended <- c.Subscribe(ctx, func(n nwc.Notification) {
					transaction, err := nwc.ParseTransaction(n.Transaction)
					if err != nil || n.Type != "payment_received" {
						t.Errorf("got %+v, %v", n, err)
					}
					mu.Lock()
					received = append(received, transaction.PaymentHash)
					mu.Unlock()
				})
			}()
			eventually(t, "the subscription is live", func() bool { return relay.Subscriptions(kind) == 1 })
			publish := func(hash string, signer nwc.Keys) *nwc.Event {
				event, err := wallet.Notification(c.Pubkey(), mode, "payment_received", map[string]any{"payment_hash": hash, "settled_at": 5}, signer)
				if err != nil {
					t.Fatal(err)
				}
				relay.Publish(event)
				return event
			}
			publish(strings.Repeat("ee", 32), stranger)
			first := publish(paymentHash, wallet.Keys())
			relay.Publish(first) // a relay that repeats an event delivers it once
			publish(strings.Repeat("cd", 32), wallet.Keys())
			eventually(t, "both notifications arrived", func() bool { mu.Lock(); defer mu.Unlock(); return len(received) >= 2 })
			cancel()
			if err := <-ended; !errors.Is(err, context.Canceled) {
				t.Errorf("a cancelled subscription ended with %v", err)
			}
			if !slices.Equal(received, []string{paymentHash, strings.Repeat("cd", 32)}) {
				t.Errorf("received %v", received)
			}
			eventually(t, "the socket closed", func() bool { return relay.Connections() == 0 })
		})
	}
}

func TestSubscriptionEndsWhenTheRelayDropsIt(t *testing.T) {
	for name, drop := range map[string]func(*nwctest.Relay){
		"the socket closes":     (*nwctest.Relay).DropConnections,
		"the relay says CLOSED": func(r *nwctest.Relay) { r.CloseSubscriptions("error: too many") },
	} {
		_, relay, c := setup(t, history, nil)
		ended := make(chan error, 1)
		go func() { ended <- c.Subscribe(t.Context(), func(nwc.Notification) {}) }()
		eventually(t, "the subscription is live", func() bool { return relay.Subscriptions(nwc.KindNotificationNIP44) == 1 })
		drop(relay)
		select {
		case err := <-ended:
			if !nwc.AsError(err).Unreachable() {
				t.Errorf("%s: %v", name, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: the subscription sat there", name)
		}
		eventually(t, "no socket is left open", func() bool { return relay.Connections() == 0 })
	}
}

// An idle client holds nothing: every call gives back its socket and goroutines.
func TestNothingIsLeftRunning(t *testing.T) {
	_, relay, c := setup(t, history, nil)
	if _, err := c.Info(t.Context()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the first sockets closed", func() bool { return relay.Connections() == 0 })
	before := runtime.NumGoroutine()
	for range 20 {
		if _, err := c.ListTransactions(t.Context(), nwc.HistoryRequest{Limit: 20}); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, "every goroutine ended", func() bool { return relay.Connections() == 0 && runtime.NumGoroutine() <= before })
}

func TestSecretsAreNeverPrinted(t *testing.T) {
	wallet := nwctest.NewWallet(history)
	c := client(t, wallet, nil, time.Second, closedPort(t))
	_, err := c.Info(t.Context())
	for _, printed := range []string{fmt.Sprint(c), fmt.Sprintf("%+v", c), fmt.Sprintf("%#v", c), fmt.Sprintf("%+v %#v", err, err), fmt.Sprintf("%#v %v", wallet.Keys(), wallet.Keys())} {
		if strings.Contains(printed, nwctest.ClientSecret) || strings.Contains(printed, nwctest.WalletSecret) {
			t.Errorf("a secret was printed: %.200s", printed)
		}
	}
}
