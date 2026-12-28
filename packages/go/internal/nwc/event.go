package nwc

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

// Event is a signed Nostr event (NIP-01).
type Event struct {
	ID        string     `json:"id"`
	Pubkey    string     `json:"pubkey"`
	CreatedAt int64      `json:"created_at"`
	Kind      int        `json:"kind"`
	Tags      [][]string `json:"tags"`
	Content   string     `json:"content"`
	Sig       string     `json:"sig"`
}

// Tag returns the second element of the first tag with this name, or "".
func (e *Event) Tag(name string) string {
	for _, tag := range e.Tags {
		if len(tag) >= 2 && tag[0] == name {
			return tag[1]
		}
	}
	return ""
}

// Verify reports whether the id matches the content and the signature matches
// the author.
func (e *Event) Verify() bool {
	digest := e.digest()
	if hex.EncodeToString(digest[:]) != e.ID {
		return false
	}
	pubkey, err := hex.DecodeString(e.Pubkey)
	if err != nil {
		return false
	}
	author, err := schnorr.ParsePubKey(pubkey)
	if err != nil {
		return false
	}
	raw, err := hex.DecodeString(e.Sig)
	if err != nil {
		return false
	}
	signature, err := schnorr.ParseSignature(raw)
	return err == nil && signature.Verify(digest[:], author)
}

// digest hashes the NIP-01 serialization [0,pubkey,created_at,kind,tags,content].
func (e *Event) digest() [sha256.Size]byte {
	var text strings.Builder
	text.Grow(len(e.Content) + 256)
	text.WriteString(`[0,`)
	writeJSONString(&text, e.Pubkey)
	text.WriteByte(',')
	text.WriteString(strconv.FormatInt(e.CreatedAt, 10))
	text.WriteByte(',')
	text.WriteString(strconv.Itoa(e.Kind))
	text.WriteString(`,[`)
	for i, tag := range e.Tags {
		if i > 0 {
			text.WriteByte(',')
		}
		text.WriteByte('[')
		for j, item := range tag {
			if j > 0 {
				text.WriteByte(',')
			}
			writeJSONString(&text, item)
		}
		text.WriteByte(']')
	}
	text.WriteString(`],`)
	writeJSONString(&text, e.Content)
	text.WriteByte(']')
	return sha256.Sum256([]byte(text.String()))
}

// writeJSONString escapes what NIP-01 says to escape and nothing else.
// encoding/json also escapes <, > and &, which would change the event id.
func writeJSONString(out *strings.Builder, text string) {
	out.WriteByte('"')
	for i := 0; i < len(text); i++ {
		switch c := text[i]; c {
		case '"':
			out.WriteString(`\"`)
		case '\\':
			out.WriteString(`\\`)
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		case '\b':
			out.WriteString(`\b`)
		case '\f':
			out.WriteString(`\f`)
		default:
			if c < 0x20 {
				fmt.Fprintf(out, `\u%04x`, c)
			} else {
				out.WriteByte(c)
			}
		}
	}
	out.WriteByte('"')
}

// Keys is one side of a wallet connection: a secp256k1 key pair.
type Keys struct {
	private *btcec.PrivateKey
	// Pubkey is the x-only public key in hex.
	Pubkey string
}

// NewKeys reads a 32-byte hex secret.
func NewKeys(secret string) (Keys, error) {
	raw, err := hex.DecodeString(secret)
	if err != nil || len(raw) != 32 {
		return Keys{}, errors.New("the secret must be 32 bytes of hex")
	}
	var scalar btcec.ModNScalar
	if overflow := scalar.SetByteSlice(raw); overflow || scalar.IsZero() {
		return Keys{}, errors.New("the secret is not a valid key")
	}
	private, public := btcec.PrivKeyFromBytes(raw)
	return Keys{private: private, Pubkey: hex.EncodeToString(schnorr.SerializePubKey(public))}, nil
}

// GoString keeps the private key out of a %#v print.
func (k Keys) GoString() string { return "nwc.Keys{" + k.Pubkey + "}" }

// String keeps the private key out of a %v print.
func (k Keys) String() string { return k.Pubkey }

// Sign fills in the author, id and signature of an event.
func (k Keys) Sign(event *Event) error {
	event.Pubkey = k.Pubkey
	if event.Tags == nil {
		event.Tags = [][]string{}
	}
	digest := event.digest()
	signature, err := schnorr.Sign(k.private, digest[:])
	if err != nil {
		return errors.New("signing the event failed")
	}
	event.ID = hex.EncodeToString(digest[:])
	event.Sig = hex.EncodeToString(signature.Serialize())
	return nil
}

// sharedX is the ECDH x coordinate NIP-04 and NIP-44 both start from. It is
// not hashed, which is why btcec.GenerateSharedSecret fits here.
func (k Keys) sharedX(pubkey string) ([]byte, error) {
	raw, err := hex.DecodeString(pubkey)
	if err != nil {
		return nil, errors.New("the public key is not hex")
	}
	other, err := schnorr.ParsePubKey(raw)
	if err != nil {
		return nil, errors.New("the public key is not on the curve")
	}
	return btcec.GenerateSharedSecret(k.private, other), nil
}
