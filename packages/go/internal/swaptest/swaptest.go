// Package swaptest is a Lightning Swap Connect provider on a local server. It
// refuses what a real one refuses: a missing header, a wrong signature, a body
// that is not the signed one. It holds no money and makes no real order.
package swaptest

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
)

const (
	key    = "synthetic-key"
	secret = "synthetic-secret"

	// TronAddress is the deposit address of every order.
	TronAddress = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"
	// Token recovers every order.
	Token = "synthetic-order-token"
)

// Rates is one USDT_TRON rate: 0.001 BTC for 60 USDT, and a fee of 150 sats.
const Rates = `<?xml version="1.0" encoding="UTF-8"?>
<rates>
<item><from>USDTTRC</from><to>BTCLN</to><in>60</in><out>0.001</out><amount>5</amount><tofee>0.0000015 BTC</tofee><minamount>1.5 USDT</minamount><maxamount>9000 USDT</maxamount></item>
<item><from>SOL</from><to>BTC</to><in>1</in><out>0.002</out><amount>5</amount><minamount>1</minamount><maxamount>2</maxamount></item>
</rates>`

// Currencies is the provider's list, in the shape FixedFloat uses.
const Currencies = `[
{"code":"BTC","coin":"BTC","network":"BTC","recv":true,"send":true},
{"code":"BTCLN","coin":"BTC","network":"LN","recv":true,"send":true},
{"code":"USDTTRC","coin":"USDT","network":"TRC20","recv":true,"send":true},
{"code":"SOL","coin":"SOL","network":"SOL","recv":true,"send":true},
{"code":"USDTETH","coin":"USDT","network":"ETH","recv":false,"send":true}]`

// Answer is one scripted answer.
type Answer struct {
	Status int // 200 when zero
	Header http.Header
	Body   string
	// Hang keeps the call open until the client leaves.
	Hang bool
}

// Data is a successful answer.
func Data(data string) Answer { return Answer{Body: `{"code":0,"msg":"OK","data":` + data + `}`} }

// Refusal is an answer with an error code.
func Refusal(message string) Answer {
	encoded, _ := json.Marshal(message)
	return Answer{Body: `{"code":1,"msg":` + string(encoded) + `,"data":null}`}
}

// Server is the provider.
type Server struct {
	server *httptest.Server
	host   string
	client *http.Client

	mu      sync.Mutex
	answers map[string]Answer
	calls   map[string]int
	bodies  map[string]string
}

// New starts a provider under a host name nobody owns. Ask for ff.io to meet the
// limits this library keeps for FixedFloat: nothing leaves the machine.
func New(t testing.TB, host string) *Server {
	t.Helper()
	s := &Server{host: host, answers: map[string]Answer{}, calls: map[string]int{}, bodies: map[string]string{}}
	s.server = httptest.NewTLSServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.server.Close)
	local, err := url.Parse(s.server.URL)
	if err != nil {
		t.Fatal(err)
	}
	transport := s.server.Client().Transport
	s.client = &http.Client{Transport: roundTrip(func(request *http.Request) (*http.Response, error) {
		if request.URL.Host != host {
			return nil, fmt.Errorf("swaptest: %s is not the provider", request.URL.Host)
		}
		request = request.Clone(request.Context())
		request.URL.Host = local.Host
		return transport.RoundTrip(request)
	})}
	s.Answer("ccies", Data(Currencies))
	s.Answer("rates", Answer{Body: Rates})
	s.Answer("create", Data(Order("NEW", 4_102_444_800, "")))
	s.Answer("order", Data(Order("NEW", 4_102_444_800, "")))
	s.Answer("price", Data(`{"from":{"usd":"1.07"},"to":{"usd":"1.00"}}`))
	s.Answer("emergency", Data("true"))
	return s
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(request *http.Request) (*http.Response, error) { return f(request) }

// Order is an order's data. more is added to the object, as in `,"x":1`.
func Order(status string, expires int64, more string) string {
	return fmt.Sprintf(`{"id":"ORDER1","token":%q,"status":%q,"from":{"address":%q,"amount":"1.05"},"to":{"amount":"0.00002"},"time":{"expiration":%d}%s}`,
		Token, status, TronAddress, expires, more)
}

// URI is the code that connects to this provider.
func (s *Server) URI() string {
	return "lightning+swapconnect://" + s.host + "/?key=" + key + "&secret=" + secret
}

// Client reaches the provider and nothing else.
func (s *Server) Client() *http.Client { return s.client }

// Answer sets what a call returns from now on: ccies, rates, create, order,
// price or emergency.
func (s *Server) Answer(call string, answer Answer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.answers[call] = answer
}

// Calls counts the calls by name.
func (s *Server) Calls() map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return maps.Clone(s.calls)
}

// Body is the last body of a call.
func (s *Server) Body(call string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bodies[call]
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	call, method := strings.CutPrefix(r.URL.Path, "/api/v2/")
	if r.URL.Path == "/rates/fixed.xml" {
		call = "rates"
	}
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	s.calls[call]++
	s.bodies[call] = string(body)
	answer, known := s.answers[call]
	s.mu.Unlock()
	refuse := func(reason string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = fmt.Fprintf(w, `{"code":403,"msg":%q}`, reason)
	}
	if !known {
		http.NotFound(w, r)
		return
	}
	if method {
		signature := hmac.New(sha256.New, []byte(secret))
		signature.Write(body)
		switch {
		case r.Method != http.MethodPost:
			refuse("not a POST")
			return
		case r.Header.Get("Accept") != "application/json":
			refuse("no Accept header")
			return
		case !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json"):
			refuse("no JSON content type")
			return
		case r.Header.Get("X-API-KEY") != key:
			refuse("unknown key")
			return
		case r.Header.Get("X-API-SIGN") != hex.EncodeToString(signature.Sum(nil)):
			refuse("wrong signature")
			return
		case !json.Valid(body) || strings.ContainsAny(string(body), " \n"):
			refuse("the body is not compact JSON")
			return
		}
	} else if r.Method != http.MethodGet || r.Header.Get("X-API-KEY") != "" {
		refuse("the public rates take a GET without a key")
		return
	}
	if answer.Hang {
		<-r.Context().Done()
		return
	}
	maps.Copy(w.Header(), answer.Header)
	if answer.Status != 0 {
		w.WriteHeader(answer.Status)
	}
	_, _ = io.WriteString(w, answer.Body)
}
