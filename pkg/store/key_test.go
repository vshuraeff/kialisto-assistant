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
	legacy, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ value, binding []byte }{
		{nil, []byte("installation")},
		{[]byte("header"), []byte("installation\x00id\x00origin\x00name")},
	} {
		value, binding := test.value, test.binding
		first := sealWithRandomNonce(box, value, binding)
		second := sealWithRandomNonce(box, value, binding)
		if len(first) != len(value)+28 || len(second) != len(first) {
			t.Fatal("expected a 12-byte nonce and a 16-byte tag")
		}
		if bytes.Equal(first[:12], second[:12]) || bytes.Equal(first[12:], second[12:]) {
			t.Fatal("repeated nonce or ciphertext")
		}
		if got, err := legacy.Open(nil, nil, first, binding); err != nil || !bytes.Equal(got, value) {
			t.Fatal("0.3.0 cannot read the new value")
		}
		old := legacy.Seal(nil, nil, value, binding)
		if got, err := openSealed(box, old, binding); err != nil || !bytes.Equal(got, value) {
			t.Fatal("cannot read the 0.3.0 value")
		}
		for i := range len(old) {
			if _, err := openSealed(box, old[:i], binding); err != ErrKey {
				t.Fatalf("accepted truncated value of length %d", i)
			}
		}
		if _, err := openSealed(box, old, []byte("other")); err != ErrKey {
			t.Fatal("accepted a different binding")
		}
	}
}
