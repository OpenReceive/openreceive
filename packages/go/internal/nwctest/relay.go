// Package nwctest runs a Nostr relay and a wallet service on this machine, so
// the wallet client is tested over a real socket with real signatures and
// encryption, and with no network. The wallet is strict: it reads a request
// only if it is signed, encrypted and shaped as NIP-47 says.
package nwctest

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
)

// Relay is a websocket relay on 127.0.0.1.
type Relay struct {
	// URL is ws://127.0.0.1:port, or wss:// for a TLS relay.
	URL string

	server *httptest.Server
	wallet *Wallet

	mu     sync.Mutex
	peers  map[*peer]bool
	opened int
	silent bool
	loose  bool
}

type peer struct {
	socket        *websocket.Conn
	mu            sync.Mutex // guards writes and subscriptions
	subscriptions map[string][]filter
}

type filter struct {
	Kinds   []int    `json:"kinds"`
	Authors []string `json:"authors"`
	E       []string `json:"#e"`
	P       []string `json:"#p"`
}

func (f filter) matches(event *nwc.Event) bool {
	return (len(f.Kinds) == 0 || slices.Contains(f.Kinds, event.Kind)) &&
		(len(f.Authors) == 0 || slices.Contains(f.Authors, event.Pubkey)) &&
		(len(f.E) == 0 || slices.Contains(f.E, event.Tag("e"))) &&
		(len(f.P) == 0 || slices.Contains(f.P, event.Tag("p")))
}

// NewRelay starts a relay in front of one wallet.
func NewRelay(wallet *Wallet) *Relay { return start(wallet, false) }

// NewTLSRelay starts one that speaks wss with a throwaway certificate, which
// only HTTPClient trusts.
func NewTLSRelay(wallet *Wallet) *Relay { return start(wallet, true) }

func start(wallet *Wallet, tls bool) *Relay {
	r := &Relay{wallet: wallet, peers: map[*peer]bool{}}
	if tls {
		r.server = httptest.NewTLSServer(http.HandlerFunc(r.serve))
	} else {
		r.server = httptest.NewServer(http.HandlerFunc(r.serve))
	}
	r.URL = "ws" + strings.TrimPrefix(r.server.URL, "http")
	return r
}

// HTTPClient trusts the relay's certificate.
func (r *Relay) HTTPClient() *http.Client { return r.server.Client() }

// Certificate is the TLS relay's own, in DER, for a client in another process.
func (r *Relay) Certificate() []byte { return r.server.Certificate().Raw }

// Close drops every connection and stops the relay.
func (r *Relay) Close() {
	r.DropConnections()
	r.server.Close()
}

// Silence makes the relay accept connections and never answer.
func (r *Relay) Silence(silent bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.silent = silent
}

// IgnoreFilters makes the relay send every event to every subscription. A client
// cannot rely on a relay to keep other people's events away.
func (r *Relay) IgnoreFilters() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.loose = true
}

// Opened counts the connections made so far.
func (r *Relay) Opened() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.opened
}

// Connections counts the connections open now.
func (r *Relay) Connections() int { return len(r.snapshot()) }

// Subscriptions counts the live subscriptions, of one kind when kind is not 0.
func (r *Relay) Subscriptions(kind int) int {
	count := 0
	for _, p := range r.snapshot() {
		p.mu.Lock()
		for _, filters := range p.subscriptions {
			if kind == 0 || slices.ContainsFunc(filters, func(f filter) bool { return slices.Contains(f.Kinds, kind) }) {
				count++
			}
		}
		p.mu.Unlock()
	}
	return count
}

// DropConnections closes every socket without a word.
func (r *Relay) DropConnections() {
	for _, p := range r.snapshot() {
		_ = p.socket.CloseNow()
	}
}

// CloseSubscriptions sends CLOSED for every subscription and keeps the sockets.
func (r *Relay) CloseSubscriptions(reason string) {
	for _, p := range r.snapshot() {
		p.mu.Lock()
		ids := make([]string, 0, len(p.subscriptions))
		for id := range p.subscriptions {
			ids = append(ids, id)
		}
		clear(p.subscriptions)
		p.mu.Unlock()
		for _, id := range ids {
			p.send("CLOSED", id, reason)
		}
	}
}

// Publish delivers a signed event to every subscription it matches.
func (r *Relay) Publish(event *nwc.Event) {
	r.mu.Lock()
	loose := r.loose
	r.mu.Unlock()
	for _, p := range r.snapshot() {
		p.mu.Lock()
		var ids []string
		for id, filters := range p.subscriptions {
			if loose || slices.ContainsFunc(filters, func(f filter) bool { return f.matches(event) }) {
				ids = append(ids, id)
			}
		}
		p.mu.Unlock()
		for _, id := range ids {
			p.send("EVENT", id, event)
		}
	}
}

func (r *Relay) snapshot() []*peer {
	r.mu.Lock()
	defer r.mu.Unlock()
	peers := make([]*peer, 0, len(r.peers))
	for p := range r.peers {
		peers = append(peers, p)
	}
	return peers
}

func (r *Relay) serve(w http.ResponseWriter, request *http.Request) {
	socket, err := websocket.Accept(w, request, nil)
	if err != nil {
		return
	}
	socket.SetReadLimit(4 << 20)
	p := &peer{socket: socket, subscriptions: map[string][]filter{}}
	r.mu.Lock()
	r.peers[p] = true
	r.opened++
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.peers, p)
		r.mu.Unlock()
		_ = socket.CloseNow()
	}()
	for {
		_, data, err := socket.Read(context.Background())
		if err != nil {
			return
		}
		r.mu.Lock()
		silent := r.silent
		r.mu.Unlock()
		if !silent {
			r.handle(p, data)
		}
	}
}

func (r *Relay) handle(p *peer, data []byte) {
	var parts []json.RawMessage
	var kind, id string
	if json.Unmarshal(data, &parts) != nil || len(parts) < 2 || json.Unmarshal(parts[0], &kind) != nil {
		p.send("NOTICE", "unreadable message")
		return
	}
	switch kind {
	case "REQ":
		if json.Unmarshal(parts[1], &id) != nil {
			return
		}
		var filters []filter
		for _, raw := range parts[2:] {
			var f filter
			if json.Unmarshal(raw, &f) == nil {
				filters = append(filters, f)
			}
		}
		p.mu.Lock()
		p.subscriptions[id] = filters
		p.mu.Unlock()
		for _, stored := range r.wallet.stored() {
			if slices.ContainsFunc(filters, func(f filter) bool { return f.matches(stored) }) {
				p.send("EVENT", id, stored)
			}
		}
		p.send("EOSE", id)
	case "CLOSE":
		if json.Unmarshal(parts[1], &id) == nil {
			p.mu.Lock()
			delete(p.subscriptions, id)
			p.mu.Unlock()
		}
	case "EVENT":
		var event nwc.Event
		if json.Unmarshal(parts[1], &event) != nil || !event.Verify() {
			p.send("OK", event.ID, false, "invalid: bad signature")
			return
		}
		if reason := r.wallet.refusal(); reason != "" {
			p.send("OK", event.ID, false, reason)
			return
		}
		p.send("OK", event.ID, true, "")
		if event.Kind != nwc.KindRequest || event.Tag("p") != r.wallet.Pubkey() {
			return
		}
		go func() {
			for _, reply := range r.wallet.answer(&event) {
				r.Publish(reply)
			}
		}()
	}
}

func (p *peer) send(parts ...any) {
	text, err := json.Marshal(parts)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	p.mu.Lock()
	defer p.mu.Unlock()
	_ = p.socket.Write(ctx, websocket.MessageText, text)
}
