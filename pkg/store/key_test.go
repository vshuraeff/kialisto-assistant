package store

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"testing"
)

func TestStoredRandomNonces_G407(t *testing.T) {
	var key [32]byte
	rand.Read(key[:])
	block, err := aes.NewCipher(key[:])
	if err != nil {
		t.Fatal(err)
	}
	box, err := newCipher(key[:])
	if err != nil {
		t.Fatal(err)
	}
	binding := []byte("fixture")
	if manual, err := cipher.NewGCM(block); err == nil {
		if _, err := sealWithRandomNonce(manual, nil, binding); err != ErrKey {
			t.Fatal("accepted a cipher that requires a caller-supplied nonce")
		}
	}
	for _, value := range [][]byte{nil, []byte("header")} {
		first, err := sealWithRandomNonce(box, value, binding)
		if err != nil {
			t.Fatal(err)
		}
		second, err := sealWithRandomNonce(box, value, binding)
		if err != nil {
			t.Fatal(err)
		}
		if len(first) != len(value)+28 || len(second) != len(first) {
			t.Fatal("expected a 12-byte nonce and a 16-byte tag")
		}
		if bytes.Equal(first[:12], second[:12]) || bytes.Equal(first[12:], second[12:]) {
			t.Fatal("repeated nonce or ciphertext")
		}
		for _, sealed := range [][]byte{first, second} {
			if got, err := box.Open(nil, nil, sealed, binding); err != nil || !bytes.Equal(got, value) {
				t.Fatal("stored value does not match the existing read format")
			}
		}
	}
}
