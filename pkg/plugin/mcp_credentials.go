package plugin

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func sealWithRandomNonce(box cipher.AEAD, value, binding []byte) ([]byte, error) {
	if box.NonceSize() != 0 {
		return nil, errHeaderKeyFile
	}
	return box.Seal(nil, nil, value, binding), nil // #nosec G407 -- NewGCMWithRandomNonce requires an empty nonce and prepends a random one. See TestStoredRandomNonces_G407.
}

func (s sqliteRecords) headerCipher(create bool) (cipher.AEAD, error) {
	path := s.path + ".key"
	dir, err := os.Lstat(filepath.Dir(path))
	if err != nil || !dir.IsDir() || dir.Mode().Perm()&0007 != 0 {
		return nil, os.ErrPermission
	}
	info, err := os.Lstat(path)
	if create && errors.Is(err, os.ErrNotExist) {
		if err := createHeaderKey(path); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		info, err = os.Lstat(path)
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() != 32 {
		return nil, os.ErrInvalid
	}
	if info.Mode().Perm()&0007 != 0 {
		return nil, os.ErrPermission
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !os.SameFile(info, actual) || actual.Mode().Perm()&0007 != 0 || actual.Size() != 32 {
		return nil, os.ErrPermission
	}
	var key [32]byte
	if _, err := io.ReadFull(f, key[:]); err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

// publish a fully written key without replacing one created by another instance.
func createHeaderKey(path string) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".mcp-key-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	var key [32]byte
	rand.Read(key[:])
	if _, err = file.Write(key[:]); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := os.Link(file.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (s *recordStore) headerBinding(id, origin, name string) []byte {
	return []byte(strings.Join([]string{s.installation, id, origin, strings.ToLower(name)}, "\x00"))
}
