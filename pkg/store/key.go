package store

import (
	"crypto/aes"
	"crypto/cipher"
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
	return cipher.NewGCMWithRandomNonce(block)
}

func sealWithRandomNonce(box cipher.AEAD, value, binding []byte) ([]byte, error) {
	if box.NonceSize() != 0 {
		return nil, ErrKey
	}
	return box.Seal(nil, nil, value, binding), nil // #nosec G407 -- NewGCMWithRandomNonce requires an empty nonce and prepends a random one. See TestStoredRandomNonces_G407.
}

func (s *Store) headerBinding(id, origin, name string) []byte {
	return []byte(strings.Join([]string{s.installation, id, origin, strings.ToLower(name)}, "\x00"))
}

func (s *Store) SealHeader(id, origin, name string, value []byte) ([]byte, error) {
	return sealWithRandomNonce(s.box, value, s.headerBinding(id, origin, name))
}

func (s *Store) OpenHeader(id, origin, name string, value []byte) ([]byte, error) {
	data, err := s.box.Open(nil, nil, value, s.headerBinding(id, origin, name))
	if err != nil {
		return nil, ErrKey
	}
	return data, nil
}
