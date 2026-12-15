// Command assistant-store removes one offline installation across all organizations.
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	err := run(ctx, os.Args[1:])
	cancel()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Cleanup failed:", store.Class(err))
		if err == store.ErrInvalid {
			fmt.Fprintln(os.Stderr, "Usage: assistant-store -cleanup <installation uuid>")
		}
		os.Exit(1)
	}
	fmt.Println("Removed installation.")
}

func run(ctx context.Context, args []string) error {
	if len(args) != 2 || args[0] != "-cleanup" {
		return store.ErrInvalid
	}
	id, err := uuid.Parse(args[1])
	if err != nil || id.String() != args[1] || id == uuid.Nil {
		return store.ErrInvalid
	}
	c, err := settings()
	if err != nil {
		return err
	}
	return store.Cleanup(ctx, c, id.String())
}

func settings() (store.Config, error) {
	req := contract.StorageTestRequest{
		Password: os.Getenv("GF_PLUGIN_STORAGE_PASSWORD"),
		CA:       os.Getenv("GF_PLUGIN_STORAGE_CA"),
	}
	if json.Unmarshal([]byte(os.Getenv("GF_PLUGIN_STORAGE")), &req.Storage) != nil || req.Validate() != nil {
		return store.Config{}, store.ErrInvalid
	}
	value := os.Getenv("GF_PLUGIN_STORAGE_KEY")
	if len(value) != base64.StdEncoding.EncodedLen(32) {
		return store.Config{}, store.ErrKey
	}
	key, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || len(key) != 32 {
		return store.Config{}, store.ErrKey
	}
	a := req.Storage
	return store.Config{
		Kind: a.Kind, Host: a.Host, Port: a.Port, Database: a.Database, User: a.User,
		TLS: a.TLS, Password: req.Password, CA: req.CA, Key: key,
		Plaintext: os.Getenv("GF_PLUGIN_STORAGE_PLAINTEXT"),
	}, nil
}
