package store

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestConfigRedaction(t *testing.T) {
	hidden := uuid.NewString()
	c := Config{Kind: MySQL, Host: "db.example.org", Port: 3306, Database: "db_test", TLS: "verify",
		User: hidden, Password: hidden, Key: []byte(hidden), CA: hidden, AllowedHosts: &hidden, Plaintext: hidden, MemoryName: hidden}
	var out bytes.Buffer
	slog.New(slog.NewJSONHandler(&out, nil)).Info("settings", "storage", c)
	encoded, err := json.Marshal(c)
	var logged struct {
		Storage map[string]any `json:"storage"`
	}
	var fields map[string]any
	if err != nil || json.Unmarshal(out.Bytes(), &logged) != nil || json.Unmarshal(encoded, &fields) != nil || !maps.Equal(fields, logged.Storage) {
		t.Fatal("JSON fields differ from public log fields")
	}
	for _, got := range []string{fmt.Sprintf("%v", c), fmt.Sprintf("%+v", c), fmt.Sprintf("%#v", c), out.String(), string(encoded)} {
		for _, part := range []string{c.Kind, c.Host, "3306", c.Database, c.TLS, "hasPassword", "hasKey", "hasCA", "true"} {
			if !strings.Contains(got, part) {
				t.Fatal("missing public field or presence flag")
			}
		}
		for _, part := range []string{hidden, fmt.Sprint(c.Key), fmt.Sprintf("%#v", c.Key)} {
			if strings.Contains(got, part) {
				t.Fatal("private configuration field in output")
			}
		}
	}
	if strings.Contains((Config{}).String(), "true") {
		t.Fatal("empty config reports a secret")
	}
}

func setPostgresEnvironment(t *testing.T) {
	t.Helper()
	for key, value := range map[string]string{
		"PGHOST": "ignored.example.org", "PGPORT": "1234", "PGUSER": "ignored", "PGDATABASE": "ignored",
		"PGSSLMODE": "require", "PGPASSWORD": uuid.NewString(), "PGAPPNAME": "ignored", "PGTARGETSESSIONATTRS": "read-write",
		"PGMINPROTOCOLVERSION": "3.2", "PGMAXPROTOCOLVERSION": "3.2", "PGSSLROOTCERT": filepath.Join(t.TempDir(), "missing.pem"),
		"PGKRBSRVNAME": "ignored",
	} {
		t.Setenv(key, value)
	}
}

func TestPostgresConfigOverridesEnvironment(t *testing.T) {
	setPostgresEnvironment(t)
	c := Config{Kind: Postgres, Host: "db.example.org", Port: 6432, User: "app_user", Database: "app_db", Password: uuid.NewString()}
	conn, err := c.connection()
	if err != nil {
		t.Fatal("setup", Class(err))
	}
	cfg, err := postgresConfig(c, conn)
	if err != nil {
		t.Fatal("config", Class(err))
	}
	if cfg.Host != c.Host || cfg.Port != c.Port || cfg.User != c.User || cfg.Database != c.Database || cfg.Password != c.Password ||
		cfg.TLSConfig != conn.tls || cfg.TLSConfig == nil || len(cfg.Fallbacks) != 0 || cfg.ValidateConnect != nil ||
		cfg.MinProtocolVersion != "3.0" || cfg.MaxProtocolVersion != "3.0" || cfg.KerberosSrvName != "" || cfg.KerberosSpn != "" ||
		!maps.Equal(cfg.RuntimeParams, map[string]string{"search_path": "public", "client_encoding": "UTF8"}) {
		t.Fatal("connection inherited environment settings")
	}
	hosts, err := cfg.LookupFunc(t.Context(), c.Host)
	if err != nil || len(hosts) != 1 || hosts[0] != c.Host {
		t.Fatal("unexpected host expansion")
	}
}
