package nwc

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// The official NIP-44 vectors (paulmillr/nip44, MIT).
type nip44Vectors struct {
	V2 struct {
		Valid struct {
			ConversationKey []struct {
				Sec1 string `json:"sec1"`
				Pub2 string `json:"pub2"`
				Key  string `json:"conversation_key"`
			} `json:"get_conversation_key"`
			MessageKeys struct {
				Key  string `json:"conversation_key"`
				Keys []struct {
					Nonce       string `json:"nonce"`
					ChachaKey   string `json:"chacha_key"`
					ChachaNonce string `json:"chacha_nonce"`
					HMACKey     string `json:"hmac_key"`
				} `json:"keys"`
			} `json:"get_message_keys"`
			PaddedLength   [][2]int `json:"calc_padded_len"`
			EncryptDecrypt []struct {
				Sec1      string `json:"sec1"`
				Sec2      string `json:"sec2"`
				Key       string `json:"conversation_key"`
				Nonce     string `json:"nonce"`
				Plaintext string `json:"plaintext"`
				Payload   string `json:"payload"`
			} `json:"encrypt_decrypt"`
			Long []struct {
				Key             string `json:"conversation_key"`
				Nonce           string `json:"nonce"`
				Pattern         string `json:"pattern"`
				Repeat          int    `json:"repeat"`
				PlaintextSHA256 string `json:"plaintext_sha256"`
				PayloadSHA256   string `json:"payload_sha256"`
			} `json:"encrypt_decrypt_long_msg"`
		} `json:"valid"`
		Invalid struct {
			Lengths         []int `json:"encrypt_msg_lengths"`
			ConversationKey []struct {
				Sec1 string `json:"sec1"`
				Pub2 string `json:"pub2"`
				Note string `json:"note"`
			} `json:"get_conversation_key"`
			Decrypt []struct {
				Key     string `json:"conversation_key"`
				Payload string `json:"payload"`
				Note    string `json:"note"`
			} `json:"decrypt"`
		} `json:"invalid"`
	} `json:"v2"`
}

func unhex(t *testing.T, text string) []byte {
	t.Helper()
	data, err := hex.DecodeString(text)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func conversationKey(secret, pubkey string) ([]byte, error) {
	keys, err := NewKeys(secret)
	if err != nil {
		return nil, err
	}
	shared, err := keys.sharedX(pubkey)
	if err != nil {
		return nil, err
	}
	return nip44ConversationKey(shared)
}

func TestOfficialNIP44Vectors(t *testing.T) {
	data, err := os.ReadFile("testdata/nip44.vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors nip44Vectors
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	valid, invalid := vectors.V2.Valid, vectors.V2.Invalid
	if len(valid.ConversationKey) == 0 || len(valid.MessageKeys.Keys) == 0 || len(valid.PaddedLength) == 0 ||
		len(valid.EncryptDecrypt) == 0 || len(valid.Long) == 0 || len(invalid.Decrypt) == 0 || len(invalid.ConversationKey) == 0 {
		t.Fatal("the vector file did not decode")
	}
	for _, v := range valid.ConversationKey {
		key, err := conversationKey(v.Sec1, v.Pub2)
		if err != nil || hex.EncodeToString(key) != v.Key {
			t.Errorf("conversation key for %s: %x, %v", v.Sec1, key, err)
		}
	}
	for _, v := range valid.MessageKeys.Keys {
		key, nonce, mac, err := nip44MessageKeys(unhex(t, valid.MessageKeys.Key), unhex(t, v.Nonce))
		if err != nil || hex.EncodeToString(key) != v.ChachaKey || hex.EncodeToString(nonce) != v.ChachaNonce || hex.EncodeToString(mac) != v.HMACKey {
			t.Errorf("message keys for nonce %s", v.Nonce)
		}
	}
	for _, v := range valid.PaddedLength {
		if got := nip44PaddedLength(v[0]); got != v[1] {
			t.Errorf("padded length of %d: got %d, want %d", v[0], got, v[1])
		}
	}
	for _, v := range valid.EncryptDecrypt {
		other, err := NewKeys(v.Sec2)
		if err != nil {
			t.Fatal(err)
		}
		key, err := conversationKey(v.Sec1, other.Pubkey)
		if err != nil || hex.EncodeToString(key) != v.Key {
			t.Errorf("conversation key: %x, %v", key, err)
			continue
		}
		payload, err := nip44Encrypt(v.Plaintext, key, unhex(t, v.Nonce))
		if err != nil || payload != v.Payload {
			t.Errorf("encrypting %.20q: %v", v.Plaintext, err)
		}
		plaintext, err := nip44Decrypt(v.Payload, key)
		if err != nil || plaintext != v.Plaintext {
			t.Errorf("decrypting %.20q: %v", v.Plaintext, err)
		}
	}
	for _, v := range valid.Long {
		plaintext := strings.Repeat(v.Pattern, v.Repeat)
		payload, err := nip44Encrypt(plaintext, unhex(t, v.Key), unhex(t, v.Nonce))
		sum := sha256.Sum256([]byte(payload))
		if err != nil || hex.EncodeToString(sum[:]) != v.PayloadSHA256 {
			t.Errorf("long message %q x %d: %v", v.Pattern, v.Repeat, err)
		}
		if back, err := nip44Decrypt(payload, unhex(t, v.Key)); err != nil || back != plaintext {
			t.Errorf("long message %q x %d did not come back: %v", v.Pattern, v.Repeat, err)
		}
	}
	for _, length := range invalid.Lengths {
		if length > 1<<20 {
			length = 1 << 20 // any length past the limit is refused the same way
		}
		if _, err := nip44Encrypt(strings.Repeat("a", length), bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)); err == nil {
			t.Errorf("a plaintext of %d bytes was encrypted", length)
		}
	}
	for _, v := range invalid.ConversationKey {
		if _, err := conversationKey(v.Sec1, v.Pub2); err == nil {
			t.Errorf("accepted a bad key pair: %s", v.Note)
		}
	}
	for _, v := range invalid.Decrypt {
		if _, err := nip44Decrypt(v.Payload, unhex(t, v.Key)); err == nil {
			t.Errorf("decrypted a bad payload: %s", v.Note)
		}
	}
}

func TestNIP04(t *testing.T) {
	one, _ := NewKeys(strings.Repeat("01", 32))
	two, _ := NewKeys(strings.Repeat("02", 32))
	left, err := NewCipher(one, two.Pubkey)
	if err != nil {
		t.Fatal(err)
	}
	right, err := NewCipher(two, one.Pubkey)
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{`{"method":"make_invoice"}`, "", "héllo", strings.Repeat("x", 4096)} {
		payload, err := left.Encrypt(text, ModeNIP04)
		if err != nil {
			t.Fatal(err)
		}
		if back, err := right.Decrypt(payload, ModeNIP04); err != nil || back != text {
			t.Errorf("%.20q came back as %.20q, %v", text, back, err)
		}
	}
	for _, bad := range []string{"no-iv-here", "AAAA?iv=AAAA", "AAAAAAAAAAAAAAAAAAAAAA==?iv=" + strings.Repeat("A", 24), "", "?iv="} {
		if _, err := right.Decrypt(bad, ModeNIP04); err == nil {
			t.Errorf("decrypted %q", bad)
		}
	}
}

func TestEvents(t *testing.T) {
	generator, err := NewKeys(strings.Repeat("00", 31) + "01")
	if err != nil {
		t.Fatal(err)
	}
	const generatorX = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
	if generator.Pubkey != generatorX {
		t.Fatalf("the public key of 1 is %s", generator.Pubkey)
	}
	// Pinned by the Python engine too: raw UTF-8, no spaces.
	event := Event{Pubkey: generatorX, CreatedAt: 1700000000, Kind: 1, Tags: [][]string{{"t", "x"}}, Content: "héllo"}
	if digest := event.digest(); hex.EncodeToString(digest[:]) != "6b06ffe10b0ea5720c16252f34dc6197cfa124fa595438202dcf9565cf0c14be" {
		t.Fatalf("event id %x", digest)
	}
	signer, _ := NewKeys(strings.Repeat("ab", 32))
	signed := Event{CreatedAt: 1700000000, Kind: KindRequest, Tags: [][]string{{"p", "x"}}, Content: "a <b> & \"c\"\n\u2028\x01"}
	if err := signer.Sign(&signed); err != nil || !signed.Verify() {
		t.Fatalf("a signed event does not verify: %v", err)
	}
	// A copy that went over the wire still verifies.
	wire, _ := json.Marshal(signed)
	var received Event
	if err := json.Unmarshal(wire, &received); err != nil || !received.Verify() {
		t.Fatalf("a received event does not verify: %v", err)
	}
	for name, change := range map[string]func(*Event){
		"content":   func(e *Event) { e.Content += "!" },
		"author":    func(e *Event) { e.Pubkey = generatorX },
		"tags":      func(e *Event) { e.Tags = [][]string{{"p", "y"}} },
		"kind":      func(e *Event) { e.Kind++ },
		"signature": func(e *Event) { e.Sig = strings.Repeat("0", 128) },
		"id":        func(e *Event) { e.ID = strings.Repeat("0", 64) },
		"empty":     func(e *Event) { *e = Event{} },
	} {
		tampered := signed
		change(&tampered)
		if tampered.Verify() {
			t.Errorf("an event with a changed %s verifies", name)
		}
	}
	for _, bad := range []string{"", "zz", strings.Repeat("00", 32), strings.Repeat("ff", 32), strings.Repeat("11", 31)} {
		if _, err := NewKeys(bad); err == nil {
			t.Errorf("accepted the secret %q", bad)
		}
	}
}
