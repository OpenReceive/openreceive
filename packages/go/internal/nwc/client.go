package nwc

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
)

// The event kinds of NIP-47 and NWC-02.
const (
	KindInfo              = 13194
	KindRequest           = 23194
	KindResponse          = 23195
	KindNotificationNIP04 = 23196
	KindNotificationNIP44 = 23197
)

const (
	// DefaultTimeout bounds one wallet call, from connecting to the answer.
	DefaultTimeout = 10 * time.Second
	maxFrameBytes  = 4 << 20
)

// Client talks to one wallet connection. It is safe for concurrent use. Each
// call opens its own relay connection and closes it, so an idle Client holds no
// socket and no goroutine.
type Client struct {
	connection   Connection
	walletPubkey string
	keys         Keys
	cipher       Cipher
	http         *http.Client
	timeout      time.Duration

	mu      sync.Mutex
	service *Info // the wallet service's signed info event, as last read
}

// NewClient makes a client. It opens no connection. httpClient may be nil; the
// relay handshake uses its proxy and TLS settings.
func NewClient(connection Connection, httpClient *http.Client, timeout time.Duration) (*Client, error) {
	keys, err := NewKeys(connection.secret)
	if err != nil {
		return nil, &URIError{Code: "invalid_secret", Message: "The NWC client secret is not a valid key.", Redacted: connection.Redacted}
	}
	wallet := strings.ToLower(connection.WalletPubkey)
	secrets, err := NewCipher(keys, wallet)
	if err != nil {
		return nil, &URIError{Code: "invalid_wallet_pubkey", Message: "The NWC wallet public key is not a valid key.", Redacted: connection.Redacted}
	}
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	return &Client{
		connection: connection, walletPubkey: wallet, keys: keys, cipher: secrets,
		http: httpClient, timeout: timeout,
	}, nil
}

// String names the connection without its secret.
func (c *Client) String() string { return "nwc.Client{" + c.connection.Redacted + "}" }

// GoString names the connection without its secret.
func (c *Client) GoString() string { return c.String() }

// Pubkey is this connection's own public key, which the wallet replies to.
func (c *Client) Pubkey() string { return c.keys.Pubkey }

// Info asks the wallet what this connection may do.
//
// The signed info event describes the wallet service as a whole: its encryption
// modes, and every method it has for any app. What THIS connection may call
// comes from get_info, which also proves that the code's secret is accepted.
// The event stands in for the method list only when the wallet has no get_info,
// or answers it without one.
//
// Info reads the event again each time, and the calls after it use what it
// read. A check that failed because of what the event said can pass once the
// event says something else, without a restart.
func (c *Client) Info(ctx context.Context) (Info, error) {
	service, err := c.readServiceInfo(ctx)
	if err != nil {
		return Info{}, err
	}
	raw, err := c.call(ctx, nil, "get_info", map[string]any{})
	if err != nil {
		var refused *Error
		if errors.As(err, &refused) && refused.Code == generated.ErrorCodeNotImplemented {
			return service, nil
		}
		return Info{}, err
	}
	info, listed := ParseInfo(raw)
	if !listed {
		return service, nil
	}
	if len(service.Encryption) > 0 {
		info.Encryption = service.Encryption
	}
	if len(service.Notifications) > 0 {
		info.Notifications = service.Notifications
	}
	return info, nil
}

// MakeInvoice asks for an invoice. It is sent once: a failure after the request
// left does not say whether the wallet acted on it, so it is never repeated.
func (c *Client) MakeInvoice(ctx context.Context, request InvoiceRequest) (Invoice, error) {
	params, err := request.Params()
	if err != nil {
		return Invoice{}, failure(generated.ErrorCodeInvalidRequest, err.Error())
	}
	raw, err := c.call(ctx, nil, "make_invoice", params)
	if err != nil {
		return Invoice{}, err
	}
	invoice, err := ParseInvoice(raw)
	if err != nil {
		return Invoice{}, &ContractError{Reason: err.Error()}
	}
	return invoice, nil
}

// ContractError means the wallet answered, and the answer cannot be used.
type ContractError struct{ Reason string }

func (e *ContractError) Error() string { return "the wallet broke the contract: " + e.Reason }

// ListTransactions reads one page of the wallet's history.
func (c *Client) ListTransactions(ctx context.Context, request HistoryRequest) (Page, error) {
	return c.listTransactions(ctx, nil, request)
}

func (c *Client) listTransactions(ctx context.Context, held *Session, request HistoryRequest) (Page, error) {
	params, err := request.Params()
	if err != nil {
		return Page{}, failure(generated.ErrorCodeInvalidRequest, err.Error())
	}
	raw, err := c.call(ctx, held, "list_transactions", params)
	if err != nil {
		return Page{}, err
	}
	// A reply that is no result is not an empty history: read as "the wallet has
	// nothing", it would let a scan past expiry and grace close unpaid attempts.
	if text := bytes.TrimSpace(raw); len(text) == 0 || bytes.Equal(text, []byte("null")) {
		return Page{}, protocolError("the wallet's list_transactions reply carried no result")
	}
	page, err := ParsePage(raw)
	if err != nil {
		return Page{}, protocolError(err.Error())
	}
	return page, nil
}

// Session shares one relay connection between history pages. Only calls that
// change nothing at the wallet may use one. It is for a single goroutine.
type Session struct {
	client *Client
	relay  *relay
}

// NewSession returns a session that connects on its first call.
func (c *Client) NewSession() *Session { return &Session{client: c} }

// ListTransactions reads one page over the shared connection.
func (s *Session) ListTransactions(ctx context.Context, request HistoryRequest) (Page, error) {
	return s.client.listTransactions(ctx, s, request)
}

// Close ends the shared connection.
func (s *Session) Close() {
	if s.relay != nil {
		s.relay.close()
		s.relay = nil
	}
}

type wireResponse struct {
	ResultType string          `json:"result_type"`
	Error      json.RawMessage `json:"error"`
	Result     json.RawMessage `json:"result"`
}

// call sends one signed, encrypted request and waits for the reply that names
// it. params is always a JSON object, {} when there is nothing to say.
func (c *Client) call(ctx context.Context, held *Session, method string, params map[string]any) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	service, err := c.serviceInfo(ctx)
	if err != nil {
		return nil, err
	}
	mode := service.Mode()
	if mode == "" {
		return nil, failure(generated.ErrorCodeUnsupportedEncryption, "the wallet offers no encryption mode this engine speaks")
	}
	body, err := encodeJSON(map[string]any{"method": method, "params": params})
	if err != nil {
		return nil, failure(generated.ErrorCodeInvalidRequest, "the request could not be encoded")
	}
	content, err := c.cipher.Encrypt(string(body), mode)
	if err != nil {
		return nil, failure(generated.ErrorCodeInvalidRequest, "the request could not be encrypted")
	}
	request := &Event{CreatedAt: time.Now().Unix(), Kind: KindRequest, Content: content, Tags: [][]string{{"p", c.walletPubkey}}}
	if mode == ModeNIP44 {
		request.Tags = append(request.Tags, []string{"encryption", ModeNIP44})
	}
	if err := c.keys.Sign(request); err != nil {
		return nil, failure(generated.ErrorCodeInternal, err.Error())
	}
	plaintext, err := c.exchange(ctx, held, request, mode)
	if err != nil {
		return nil, err
	}
	var response wireResponse
	if json.Unmarshal([]byte(plaintext), &response) != nil {
		return nil, protocolError("the wallet's reply is not a JSON object")
	}
	if len(response.Error) > 0 && string(response.Error) != "null" {
		return nil, ParseError(response.Error)
	}
	if response.ResultType != "" && response.ResultType != method {
		return nil, protocolError("the wallet's reply answers another method")
	}
	return response.Result, nil
}

func (c *Client) exchange(ctx context.Context, held *Session, request *Event, mode string) (string, error) {
	if held == nil {
		connection, err := c.connect(ctx)
		if err != nil {
			return "", err
		}
		defer connection.close()
		return c.exchangeOn(ctx, connection, request, mode)
	}
	if held.relay != nil {
		answer, err := c.exchangeOn(ctx, held.relay, request, mode)
		if err == nil {
			return answer, nil
		}
		held.Close()
		// The relay dropped the shared connection since the last page. A read
		// can be asked again on a new one without doing anything twice.
		if !errors.Is(err, errRelayClosed) || ctx.Err() != nil {
			return "", err
		}
	}
	connection, err := c.connect(ctx)
	if err != nil {
		return "", err
	}
	answer, err := c.exchangeOn(ctx, connection, request, mode)
	if err != nil {
		connection.close()
		return "", err
	}
	held.relay = connection
	return answer, nil
}

// exchangeOn subscribes before it publishes, so the reply cannot be missed.
func (c *Client) exchangeOn(ctx context.Context, connection *relay, request *Event, mode string) (string, error) {
	subscription := subscriptionID("rsp")
	if err := connection.send(ctx, "REQ", subscription, map[string]any{
		"kinds": []int{KindResponse}, "authors": []string{c.walletPubkey},
		"#e": []string{request.ID}, "#p": []string{c.keys.Pubkey},
	}); err != nil {
		return "", err
	}
	if err := connection.send(ctx, "EVENT", request); err != nil {
		return "", err
	}
	for {
		frame, err := connection.read(ctx)
		if err != nil {
			return "", err
		}
		switch frame.kind {
		case "EVENT":
			if frame.text(1) != subscription {
				continue
			}
			reply := frame.event(2)
			if reply == nil || reply.Kind != KindResponse || reply.Tag("e") != request.ID || !c.fromWallet(reply) {
				continue
			}
			// Relays cap the subscriptions of one socket, and a session keeps its
			// socket open.
			_ = connection.send(ctx, "CLOSE", subscription)
			if tagged := reply.Tag("encryption"); tagged != "" {
				mode = tagged
			}
			plaintext, err := c.cipher.Decrypt(reply.Content, mode)
			if err != nil {
				return "", failure(generated.ErrorCodeUnsupportedEncryption, "the wallet's reply could not be decrypted")
			}
			return plaintext, nil
		case "OK":
			if frame.text(1) == request.ID && !frame.boolean(2) {
				return "", protocolError("the relay rejected the request: " + frame.text(3))
			}
		case "CLOSED":
			if frame.text(1) == subscription {
				return "", protocolError("the relay closed the subscription: " + frame.text(2))
			}
		}
	}
}

// serviceInfo is the wallet service's signed info event: the one read last, and
// a first read where there is none. Only Info reads it again.
func (c *Client) serviceInfo(ctx context.Context) (Info, error) {
	c.mu.Lock()
	cached := c.service
	c.mu.Unlock()
	if cached != nil {
		return *cached, nil
	}
	return c.readServiceInfo(ctx)
}

// readServiceInfo asks the relay for the info event and keeps it.
func (c *Client) readServiceInfo(ctx context.Context) (Info, error) {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	connection, err := c.connect(ctx)
	if err != nil {
		return Info{}, err
	}
	defer connection.close()
	subscription := subscriptionID("info")
	if err := connection.send(ctx, "REQ", subscription, map[string]any{
		"kinds": []int{KindInfo}, "authors": []string{c.walletPubkey}, "limit": 1,
	}); err != nil {
		return Info{}, err
	}
	for {
		frame, err := connection.read(ctx)
		if err != nil {
			return Info{}, err
		}
		if frame.text(1) != subscription {
			continue
		}
		switch frame.kind {
		case "EVENT":
			event := frame.event(2)
			if event == nil || event.Kind != KindInfo || !c.fromWallet(event) {
				continue
			}
			info := Info{
				Encryption:    stringList(event.Tag("encryption")),
				Notifications: stringList(event.Tag("notifications")),
			}
			for _, name := range stringList(event.Content) {
				info.Methods = append(info.Methods, methodName(name))
			}
			c.mu.Lock()
			c.service = &info
			c.mu.Unlock()
			return info, nil
		case "EOSE", "CLOSED":
			return Info{}, protocolError("the relay has no info event from this wallet")
		}
	}
}

// Notification is one NWC-02 message whose signature and author were checked.
type Notification struct {
	Type        string
	Transaction json.RawMessage
}

// Subscribe streams the wallet's notifications to handle until ctx ends or the
// relay drops the subscription. It always returns an error; the caller backs
// off and subscribes again. Only the kind that goes with the negotiated
// encryption is asked for: a wallet that speaks both sends each message twice.
func (c *Client) Subscribe(ctx context.Context, handle func(Notification)) error {
	service, err := c.serviceInfo(ctx)
	if err != nil {
		return err
	}
	mode, kind := service.Mode(), KindNotificationNIP44
	switch mode {
	case "":
		return failure(generated.ErrorCodeUnsupportedEncryption, "the wallet offers no encryption mode this engine speaks")
	case ModeNIP04:
		kind = KindNotificationNIP04
	}
	if len(service.Notifications) > 0 && !slices.Contains(service.Notifications, generated.NWCNotificationTypes[0]) {
		return failure(generated.ErrorCodeUnsupportedMethod, "the wallet sends no payment notifications")
	}
	dialing, cancel := context.WithTimeout(ctx, c.timeout)
	connection, err := c.connect(dialing)
	cancel()
	if err != nil {
		return err
	}
	defer connection.close()
	subscription := subscriptionID("ntf")
	if err := connection.send(ctx, "REQ", subscription, map[string]any{
		"kinds": []int{kind}, "authors": []string{c.walletPubkey}, "#p": []string{c.keys.Pubkey},
	}); err != nil {
		return err
	}
	stopPings := connection.keepAlive(ctx)
	defer stopPings()
	seen := newRecentSet(1024)
	for {
		frame, err := connection.read(ctx)
		if err != nil {
			return err
		}
		if frame.text(1) != subscription {
			continue
		}
		if frame.kind == "CLOSED" {
			return unavailable("the relay closed the notification subscription")
		}
		event := frame.event(2)
		if frame.kind != "EVENT" || event == nil || event.Kind != kind || !c.fromWallet(event) || !seen.add(event.ID) {
			continue
		}
		plaintext, err := c.cipher.Decrypt(event.Content, mode)
		if err != nil {
			continue
		}
		var message struct {
			Type         string          `json:"notification_type"`
			Notification json.RawMessage `json:"notification"`
		}
		if json.Unmarshal([]byte(plaintext), &message) == nil {
			handle(Notification{Type: message.Type, Transaction: message.Notification})
		}
	}
}

// fromWallet accepts only events the configured wallet signed.
func (c *Client) fromWallet(event *Event) bool {
	return event.Pubkey == c.walletPubkey && event.Verify()
}

// recentSet remembers the last few event ids, so a relay that repeats an event
// does not deliver it twice.
type recentSet struct {
	ids  map[string]bool
	ring []string
	next int
}

func newRecentSet(size int) *recentSet {
	return &recentSet{ids: make(map[string]bool, size), ring: make([]string, size)}
}

func (r *recentSet) add(id string) bool {
	if r.ids[id] {
		return false
	}
	delete(r.ids, r.ring[r.next])
	r.ring[r.next], r.ids[id] = id, true
	r.next = (r.next + 1) % len(r.ring)
	return true
}

func subscriptionID(prefix string) string {
	var random [4]byte
	_, _ = rand.Read(random[:])
	return prefix + "-" + hex.EncodeToString(random[:])
}

// errRelayClosed marks a connection that ended under a call.
var errRelayClosed = errors.New("the relay closed the connection")

type closedError struct{ failure *Error }

func (e *closedError) Error() string   { return e.failure.Error() }
func (e *closedError) Unwrap() []error { return []error{e.failure, errRelayClosed} }

// relay is one open websocket to a Nostr relay.
type relay struct{ socket *websocket.Conn }

// connect tries the relays in order. Nothing has been sent when a connection
// fails, so moving on is safe, and one dead relay leaves time for the next.
func (c *Client) connect(ctx context.Context) (*relay, error) {
	var last error
	for i, address := range c.connection.Relays {
		attempt, cancel := ctx, context.CancelFunc(func() {})
		if deadline, ok := ctx.Deadline(); ok {
			share := time.Until(deadline) / time.Duration(len(c.connection.Relays)-i)
			attempt, cancel = context.WithTimeout(ctx, share)
		}
		socket, response, err := websocket.Dial(attempt, address, &websocket.DialOptions{HTTPClient: c.http})
		cancel()
		if err == nil {
			socket.SetReadLimit(maxFrameBytes)
			return &relay{socket: socket}, nil
		}
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}
		if ctx.Err() != nil {
			return nil, contextError(ctx, "connecting to the wallet's relay")
		}
		last = unavailable("could not connect to the wallet's relay: " + err.Error())
	}
	if last == nil {
		last = unavailable("the connection code names no relay")
	}
	return nil, last
}

func (r *relay) send(ctx context.Context, frame ...any) error {
	text, err := encodeJSON(frame)
	if err != nil {
		return failure(generated.ErrorCodeInvalidRequest, "the relay message could not be encoded")
	}
	return r.outcome(ctx, r.socket.Write(ctx, websocket.MessageText, text))
}

// read returns the next frame. Anything that is not a JSON array is skipped.
func (r *relay) read(ctx context.Context) (frame, error) {
	for {
		_, data, err := r.socket.Read(ctx)
		if err != nil {
			return frame{}, r.outcome(ctx, err)
		}
		var parts []json.RawMessage
		if json.Unmarshal(data, &parts) != nil || len(parts) == 0 {
			continue
		}
		next := frame{parts: parts}
		next.kind = next.text(0)
		return next, nil
	}
}

func (r *relay) outcome(ctx context.Context, err error) error {
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return contextError(ctx, "waiting for the wallet")
	default:
		return &closedError{unavailable("the relay closed the connection")}
	}
}

// keepAlive notices a connection that died without a word: a relay that does
// not answer a ping within the interval loses its socket, which ends the read.
func (r *relay) keepAlive(ctx context.Context) (stop func()) {
	const interval = 30 * time.Second
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				ping, cancelPing := context.WithTimeout(ctx, interval)
				err := r.socket.Ping(ping)
				cancelPing()
				if err != nil {
					r.close()
					return
				}
			}
		}
	}()
	return func() { cancel(); <-done }
}

// close drops the socket without waiting for the relay to say goodbye.
func (r *relay) close() { _ = r.socket.CloseNow() }

// frame is one relay message: a JSON array whose first element names it.
type frame struct {
	kind  string
	parts []json.RawMessage
}

func (f frame) text(index int) string {
	var text string
	if index < len(f.parts) {
		_ = json.Unmarshal(f.parts[index], &text)
	}
	return text
}

func (f frame) boolean(index int) bool {
	var value bool
	if index < len(f.parts) {
		_ = json.Unmarshal(f.parts[index], &value)
	}
	return value
}

func (f frame) event(index int) *Event {
	if index >= len(f.parts) {
		return nil
	}
	var event Event
	if json.Unmarshal(f.parts[index], &event) != nil {
		return nil
	}
	return &event
}
