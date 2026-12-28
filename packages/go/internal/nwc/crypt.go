package nwc

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"math/bits"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/chacha20"
)

// The encryption modes a wallet can advertise.
const (
	ModeNIP44 = "nip44_v2"
	ModeNIP04 = "nip04"
)

const (
	nip44Version      = 2
	nip44MinPlaintext = 1
	nip44MaxPlaintext = 65535
)

var errDecrypt = errors.New("the payload could not be decrypted")

// Cipher encrypts and decrypts between one key pair and one other public key.
type Cipher struct {
	sharedX         []byte
	conversationKey []byte
}

// NewCipher derives the keys both modes use.
func NewCipher(keys Keys, otherPubkey string) (Cipher, error) {
	shared, err := keys.sharedX(otherPubkey)
	if err != nil {
		return Cipher{}, err
	}
	conversation, err := nip44ConversationKey(shared)
	if err != nil {
		return Cipher{}, err
	}
	return Cipher{sharedX: shared, conversationKey: conversation}, nil
}

// String keeps the keys out of a print.
func (Cipher) String() string { return "nwc.Cipher" }

// GoString keeps the keys out of a print.
func (Cipher) GoString() string { return "nwc.Cipher" }

// Encrypt uses the named mode.
func (c Cipher) Encrypt(plaintext, mode string) (string, error) {
	if mode == ModeNIP44 {
		var nonce [32]byte
		if _, err := rand.Read(nonce[:]); err != nil {
			return "", err
		}
		return nip44Encrypt(plaintext, c.conversationKey, nonce[:])
	}
	var iv [aes.BlockSize]byte
	if _, err := rand.Read(iv[:]); err != nil {
		return "", err
	}
	return nip04Encrypt(plaintext, c.sharedX, iv[:])
}

// Decrypt uses the named mode.
func (c Cipher) Decrypt(payload, mode string) (string, error) {
	if mode == ModeNIP44 {
		return nip44Decrypt(payload, c.conversationKey)
	}
	return nip04Decrypt(payload, c.sharedX)
}

// nip04Encrypt is AES-256-CBC with PKCS#7 padding, as "<ciphertext>?iv=<iv>".
func nip04Encrypt(plaintext string, key, iv []byte) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	padding := aes.BlockSize - len(plaintext)%aes.BlockSize
	data := append([]byte(plaintext), bytes.Repeat([]byte{byte(padding)}, padding)...)
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(data, data)
	return base64.StdEncoding.EncodeToString(data) + "?iv=" + base64.StdEncoding.EncodeToString(iv), nil
}

func nip04Decrypt(payload string, key []byte) (string, error) {
	encoded, encodedIV, found := strings.Cut(payload, "?iv=")
	if !found {
		return "", errDecrypt
	}
	iv, err := base64.StdEncoding.DecodeString(encodedIV)
	if err != nil || len(iv) != aes.BlockSize {
		return "", errDecrypt
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(data) == 0 || len(data)%aes.BlockSize != 0 {
		return "", errDecrypt
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(data, data)
	padding := int(data[len(data)-1])
	if padding == 0 || padding > aes.BlockSize || padding > len(data) {
		return "", errDecrypt
	}
	for _, b := range data[len(data)-padding:] {
		if int(b) != padding {
			return "", errDecrypt
		}
	}
	return validText(data[:len(data)-padding])
}

// nip44ConversationKey is HKDF-extract over the ECDH x coordinate.
func nip44ConversationKey(sharedX []byte) ([]byte, error) {
	return hkdf.Extract(sha256.New, sharedX, []byte("nip44-v2"))
}

func nip44MessageKeys(conversationKey, nonce []byte) (key, chachaNonce, macKey []byte, err error) {
	if len(conversationKey) != 32 || len(nonce) != 32 {
		return nil, nil, nil, errDecrypt
	}
	keys, err := hkdf.Expand(sha256.New, conversationKey, string(nonce), 76)
	if err != nil {
		return nil, nil, nil, err
	}
	return keys[:32], keys[32:44], keys[44:], nil
}

// nip44PaddedLength rounds a length up to the steps NIP-44 defines.
func nip44PaddedLength(length int) int {
	if length <= 32 {
		return 32
	}
	nextPower := 1 << bits.Len(uint(length-1))
	chunk := 32
	if nextPower > 256 {
		chunk = nextPower / 8
	}
	return chunk * ((length-1)/chunk + 1)
}

func nip44Encrypt(plaintext string, conversationKey, nonce []byte) (string, error) {
	if len(plaintext) < nip44MinPlaintext || len(plaintext) > nip44MaxPlaintext {
		return "", errors.New("the plaintext does not fit a NIP-44 payload")
	}
	key, chachaNonce, macKey, err := nip44MessageKeys(conversationKey, nonce)
	if err != nil {
		return "", err
	}
	padded := make([]byte, 2+nip44PaddedLength(len(plaintext)))
	binary.BigEndian.PutUint16(padded, uint16(len(plaintext)))
	copy(padded[2:], plaintext)
	stream, err := chacha20.NewUnauthenticatedCipher(key, chachaNonce)
	if err != nil {
		return "", err
	}
	stream.XORKeyStream(padded, padded)
	payload := make([]byte, 0, 1+32+len(padded)+32)
	payload = append(payload, nip44Version)
	payload = append(payload, nonce...)
	payload = append(payload, padded...)
	payload = append(payload, nip44MAC(macKey, nonce, padded)...)
	return base64.StdEncoding.EncodeToString(payload), nil
}

func nip44Decrypt(payload string, conversationKey []byte) (string, error) {
	if len(payload) < 132 || len(payload) > 87472 {
		return "", errDecrypt
	}
	data, err := base64.StdEncoding.DecodeString(payload)
	if err != nil || len(data) < 99 || len(data) > 65603 || data[0] != nip44Version {
		return "", errDecrypt
	}
	nonce, ciphertext, mac := data[1:33], data[33:len(data)-32], data[len(data)-32:]
	key, chachaNonce, macKey, err := nip44MessageKeys(conversationKey, nonce)
	if err != nil {
		return "", err
	}
	if !hmac.Equal(mac, nip44MAC(macKey, nonce, ciphertext)) {
		return "", errDecrypt
	}
	stream, err := chacha20.NewUnauthenticatedCipher(key, chachaNonce)
	if err != nil {
		return "", err
	}
	stream.XORKeyStream(ciphertext, ciphertext)
	length := int(binary.BigEndian.Uint16(ciphertext))
	if length < nip44MinPlaintext || len(ciphertext) != 2+nip44PaddedLength(length) {
		return "", errDecrypt
	}
	return validText(ciphertext[2 : 2+length])
}

func nip44MAC(key, nonce, ciphertext []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(nonce)
	mac.Write(ciphertext)
	return mac.Sum(nil)
}

func validText(data []byte) (string, error) {
	if !utf8.Valid(data) {
		return "", errDecrypt
	}
	return string(data), nil
}
