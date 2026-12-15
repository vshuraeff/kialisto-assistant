package store

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/fips140"
	"crypto/rand"
	"strings"
)

func newCipher(key []byte) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, ErrKey
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, ErrKey
	}
	// strict fips mode requires the cipher to generate and prepend the nonce itself.
	if fips140.Enforced() {
		return cipher.NewGCMWithRandomNonce(block)
	}
	return cipher.NewGCM(block)
}

func sealWithRandomNonce(box cipher.AEAD, value, binding []byte) []byte {
	n := box.NonceSize()
	nonce := make([]byte, n, n+len(value)+box.Overhead())
	rand.Read(nonce)
	return box.Seal(nonce, nonce, value, binding)
}

func openSealed(box cipher.AEAD, value, binding []byte) ([]byte, error) {
	n := box.NonceSize()
	if len(value) < n+box.Overhead() {
		return nil, ErrKey
	}
	data, err := box.Open(nil, value[:n], value[n:], binding)
	if err != nil {
		return nil, ErrKey
	}
	return data, nil
}

func (s *Store) headerBinding(id, origin, name string) []byte {
	return []byte(strings.Join([]string{s.installation, id, origin, strings.ToLower(name)}, "\x00"))
}

func (s *Store) SealHeader(id, origin, name string, value []byte) ([]byte, error) {
	return sealWithRandomNonce(s.box, value, s.headerBinding(id, origin, name)), nil
}

func (s *Store) OpenHeader(id, origin, name string, value []byte) ([]byte, error) {
	return openSealed(s.box, value, s.headerBinding(id, origin, name))
}
