package main

import (
	"bytes"
	"encoding/base64"
	"testing"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func TestCleanupArguments(t *testing.T) {
	t.Setenv("GF_PLUGIN_STORAGE", "")
	id := uuid.NewString()
	for _, args := range [][]string{nil, {"-import", id}, {"-cleanup", "bad"}, {"-cleanup", id, "-version", "1"}, {"-cleanup", id}} {
		if err := run(t.Context(), args); err != store.ErrInvalid {
			t.Fatal("expected invalid arguments or missing settings")
		}
	}
}

func TestSettings(t *testing.T) {
	t.Setenv("GF_PLUGIN_STORAGE", `{"host":"db","port":5432,"database":"grafana","user":"assistant"}`)
	t.Setenv("GF_PLUGIN_STORAGE_PASSWORD", "test")
	t.Setenv("GF_PLUGIN_STORAGE_CA", "cert")
	key := bytes.Repeat([]byte{42}, 32)
	t.Setenv("GF_PLUGIN_STORAGE_KEY", base64.StdEncoding.EncodeToString(key))
	c, err := settings()
	if err != nil || c.Kind != store.Postgres || c.TLS != "verify" || c.CA != "cert" ||
		c.Password != "test" || !bytes.Equal(c.Key, key) {
		t.Fatal("operator settings")
	}
	t.Setenv("GF_PLUGIN_STORAGE", `{"kind":"mysql","host":"db","port":3306,"database":"grafana","user":"assistant","tls":"off"}`)
	if _, err := settings(); err != store.ErrInvalid {
		t.Fatal("accepted CA without TLS")
	}
	t.Setenv("GF_PLUGIN_STORAGE_CA", "")
	t.Setenv("GF_PLUGIN_STORAGE_PLAINTEXT", "db:3306")
	c, err = settings()
	if err != nil || c.Kind != store.MySQL || c.Plaintext != "db:3306" || c.TLS != "off" {
		t.Fatal("mysql settings")
	}
	for _, value := range []string{"", "invalid", base64.StdEncoding.EncodeToString(key[:31])} {
		t.Setenv("GF_PLUGIN_STORAGE_KEY", value)
		if err := run(t.Context(), []string{"-cleanup", uuid.NewString()}); err != store.ErrKey {
			t.Fatal("accepted invalid key")
		}
	}
}
