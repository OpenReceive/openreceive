package nwctest

import (
	"bytes"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
)

// The keys below exist only in tests. None of them is ever funded.
var (
	WalletSecret   = strings.Repeat("11", 32)
	ClientSecret   = strings.Repeat("22", 32)
	StrangerSecret = strings.Repeat("33", 32)
)

// Request is one call the wallet accepted.
type Request struct {
	Method string
	Params map[string]any
}

// Refusal is a NIP-47 error a Handler returns.
type Refusal struct{ Code, Message string }

func (r *Refusal) Error() string { return r.Code + ": " + r.Message }

// Handler answers one accepted call. A *Refusal goes back as a NIP-47 error.
type Handler func(method string, params map[string]any) (result any, err error)

// Wallet is a wallet service with one key. Change its fields before a relay
// starts, or through Update.
type Wallet struct {
	// Methods is what get_info answers for this connection. ServiceMethods is
	// what the signed info event advertises for the whole service; empty means
	// the same.
	Methods        []string
	ServiceMethods []string
	Encryption     []string // nil leaves the tag out
	Notifications  []string
	Handler        Handler
	NoInfoEvent    bool
	// Tamper, when set, changes or replaces the replies to one request.
	Tamper func(reply *nwc.Event) []*nwc.Event
	// RelayRefuses, when set, makes the relay answer OK false with this reason.
	RelayRefuses string

	mu       sync.Mutex
	keys     nwc.Keys
	requests []Request
}

// NewWallet makes a receive-only wallet that speaks both encryption modes.
func NewWallet(handler Handler) *Wallet {
	keys, err := nwc.NewKeys(WalletSecret)
	if err != nil {
		panic(err)
	}
	return &Wallet{
		Methods:       []string{"get_info", "make_invoice", "list_transactions"},
		Encryption:    []string{nwc.ModeNIP44, nwc.ModeNIP04},
		Notifications: []string{"payment_received"},
		Handler:       handler,
		keys:          keys,
	}
}

// Pubkey is the wallet service's public key.
func (w *Wallet) Pubkey() string { return w.keys.Pubkey }

// Keys is the wallet's key pair, for tests that forge replies.
func (w *Wallet) Keys() nwc.Keys { return w.keys }

// Update changes the wallet while a relay is serving it.
func (w *Wallet) Update(change func(*Wallet)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	change(w)
}

// Requests lists the calls accepted so far.
func (w *Wallet) Requests() []Request {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]Request(nil), w.requests...)
}

func (w *Wallet) refusal() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.RelayRefuses
}

func (w *Wallet) stored() []*nwc.Event {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.NoInfoEvent {
		return nil
	}
	methods := w.ServiceMethods
	if len(methods) == 0 {
		methods = w.Methods
	}
	event := &nwc.Event{CreatedAt: time.Now().Unix(), Kind: nwc.KindInfo, Content: strings.Join(methods, " ")}
	if len(w.Notifications) > 0 {
		event.Tags = append(event.Tags, []string{"notifications", strings.Join(w.Notifications, " ")})
	}
	if w.Encryption != nil {
		event.Tags = append(event.Tags, []string{"encryption", strings.Join(w.Encryption, " ")})
	}
	if w.keys.Sign(event) != nil {
		return nil
	}
	return []*nwc.Event{event}
}

func (w *Wallet) answer(request *nwc.Event) []*nwc.Event {
	cipher, err := nwc.NewCipher(w.keys, request.Pubkey)
	if err != nil {
		return nil
	}
	mode := request.Tag("encryption")
	if mode == "" {
		mode = nwc.ModeNIP04
	}
	plaintext, err := cipher.Decrypt(request.Content, mode)
	if err != nil {
		return nil
	}
	reply := w.dispatch([]byte(plaintext))
	body, err := json.Marshal(reply)
	if err != nil {
		return nil
	}
	content, err := cipher.Encrypt(string(body), mode)
	if err != nil {
		return nil
	}
	event := &nwc.Event{
		CreatedAt: time.Now().Unix(), Kind: nwc.KindResponse, Content: content,
		Tags: [][]string{{"p", request.Pubkey}, {"e", request.ID}},
	}
	if mode == nwc.ModeNIP44 {
		event.Tags = append(event.Tags, []string{"encryption", mode})
	}
	if w.keys.Sign(event) != nil {
		return nil
	}
	w.mu.Lock()
	tamper := w.Tamper
	w.mu.Unlock()
	if tamper != nil {
		return tamper(event)
	}
	return []*nwc.Event{event}
}

// dispatch refuses a request whose params is not a JSON object before any
// method runs, as a strict wallet does.
func (w *Wallet) dispatch(plaintext []byte) map[string]any {
	refuse := func(label, code, message string) map[string]any {
		return map[string]any{"result_type": label, "error": map[string]any{"code": code, "message": message}, "result": nil}
	}
	var body struct {
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	params := map[string]any{}
	if json.Unmarshal(plaintext, &body) != nil || body.Method == "" || len(body.Params) == 0 {
		return refuse("error", "INVALID_REQUEST", "Invalid request format")
	}
	decoder := json.NewDecoder(bytes.NewReader(body.Params))
	decoder.UseNumber()
	if body.Params[0] != '{' || decoder.Decode(&params) != nil {
		return refuse("error", "INVALID_REQUEST", "Invalid request format")
	}
	w.mu.Lock()
	w.requests = append(w.requests, Request{Method: body.Method, Params: params})
	methods, handler := w.Methods, w.Handler
	w.mu.Unlock()
	if body.Method == "get_info" && contains(methods, "get_info") {
		return map[string]any{"result_type": body.Method, "result": map[string]any{"alias": "strict test wallet", "methods": methods}}
	}
	if !contains(methods, body.Method) {
		return refuse(body.Method, "NOT_IMPLEMENTED", "not available on this connection")
	}
	result, err := handler(body.Method, params)
	if refusal, ok := err.(*Refusal); ok {
		return refuse(body.Method, refusal.Code, refusal.Message)
	}
	if err != nil {
		return refuse(body.Method, "INTERNAL", err.Error())
	}
	return map[string]any{"result_type": body.Method, "result": result}
}

func contains(list []string, item string) bool {
	for _, entry := range list {
		if entry == item {
			return true
		}
	}
	return false
}

// Notification builds a signed NWC-02 message for one connection. Another
// signer forges one.
func (w *Wallet) Notification(clientPubkey, mode, kind string, transaction any, signer nwc.Keys) (*nwc.Event, error) {
	cipher, err := nwc.NewCipher(w.keys, clientPubkey)
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(map[string]any{"notification_type": kind, "notification": transaction})
	if err != nil {
		return nil, err
	}
	content, err := cipher.Encrypt(string(body), mode)
	if err != nil {
		return nil, err
	}
	event := &nwc.Event{CreatedAt: time.Now().Unix(), Kind: nwc.KindNotificationNIP44, Content: content, Tags: [][]string{{"p", clientPubkey}}}
	if mode == nwc.ModeNIP04 {
		event.Kind = nwc.KindNotificationNIP04
	}
	return event, signer.Sign(event)
}
