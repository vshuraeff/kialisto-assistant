package plugin

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

type databaseAddress struct {
	Host     string `json:"host"`
	Port     uint16 `json:"port"`
	Database string `json:"database"`
	User     string `json:"user"`
}

type postgresRecords struct {
	Storage  databaseAddress `json:"storage"`
	Password string          `json:"password"`
	CA       string          `json:"ca,omitempty"`
	operator bool
	box      cipher.AEAD
}

func storageDriver(settings backend.AppInstanceSettings, path string) recordDriver {
	var data struct {
		Storage json.RawMessage `json:"storage"`
	}
	if len(settings.JSONData) > 0 && json.Unmarshal(settings.JSONData, &data) != nil {
		return &postgresRecords{}
	}
	if data.Storage == nil {
		if os.Getenv("GF_PLUGIN_POSTGRES") == "" {
			return sqliteRecords{path: path}
		}
		return operatorPostgres()
	}
	// Bind Grafana's saved secret to all public fields. Editing jsonData alone
	// must never forward an existing password to a new endpoint.
	var address databaseAddress
	var p postgresRecords
	if json.Unmarshal(data.Storage, &address) != nil || json.Unmarshal([]byte(settings.DecryptedSecureJSONData["storageCredential"]), &p) != nil || address != p.Storage {
		return &postgresRecords{}
	}
	return &p
}

func operatorPostgres() *postgresRecords {
	p := postgresRecords{operator: true}
	if json.Unmarshal([]byte(os.Getenv("GF_PLUGIN_POSTGRES")), &p.Storage) != nil {
		return &postgresRecords{}
	}
	if b, err := os.ReadFile(os.Getenv("GF_PLUGIN_POSTGRES_PASSWORD_FILE")); err == nil {
		p.Password = strings.TrimRight(string(b), "\r\n")
	}
	if path := os.Getenv("GF_PLUGIN_POSTGRES_CA_FILE"); path != "" {
		pem, err := os.ReadFile(path)
		if err != nil || len(pem) == 0 {
			return &postgresRecords{}
		}
		p.CA = string(pem)
	}
	return &p
}

func (p *postgresRecords) Validate() error {
	a := p.Storage
	if a.Host == "" || a.Port == 0 || a.Database == "" || a.User == "" || p.Password == "" || strings.ContainsAny(a.Database+a.User+p.Password, "\x00") {
		return os.ErrInvalid
	}
	return nil
}

func (p *postgresRecords) connect() (*sql.DB, error) {
	if err := p.Validate(); err != nil {
		return nil, err
	}
	a := p.Storage
	var policy *string
	if !p.operator {
		hosts := os.Getenv("GF_PLUGIN_POSTGRES_ALLOWED_HOSTS")
		policy = &hosts
	}
	dial, err := netpolicy.DatabaseDialer(a.Host, a.Port, policy)
	if err != nil {
		return nil, err
	}
	key, err := os.ReadFile(os.Getenv("GF_PLUGIN_MCP_KEY_FILE"))
	if err != nil || len(key) != 32 {
		return nil, errHeaderKeyFile
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	p.box, err = cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	// Never parse administrator input as a DSN. Disable pgx's own address
	// expansion and fallback list so every socket goes through netpolicy.
	cfg, err := pgx.ParseConfig("host=localhost port=5432 dbname=postgres user=postgres sslmode=disable")
	if err != nil {
		return nil, err
	}
	cfg.Host, cfg.Port, cfg.Database, cfg.User, cfg.Password = a.Host, a.Port, a.Database, a.User, p.Password
	cfg.DialFunc = dial
	cfg.LookupFunc = func(_ context.Context, host string) ([]string, error) { return []string{host}, nil }
	cfg.Fallbacks = nil
	cfg.ConnectTimeout = 5 * time.Second
	cfg.RuntimeParams = map[string]string{"search_path": "public", "client_encoding": "UTF8"}
	cfg.TLSConfig, err = p.tlsConfig()
	if err != nil {
		return nil, err
	}
	db := stdlib.OpenDB(*cfg)
	db.SetMaxOpenConns(4)
	return db, nil
}

func (p *postgresRecords) tlsConfig() (*tls.Config, error) {
	a := p.Storage
	cfg := &tls.Config{ServerName: a.Host, MinVersion: tls.VersionTLS12}
	if p.CA != "" {
		cfg.RootCAs = x509.NewCertPool()
		if !cfg.RootCAs.AppendCertsFromPEM([]byte(p.CA)) {
			return nil, os.ErrInvalid
		}
	} else if os.Getenv("GF_PLUGIN_POSTGRES_PLAINTEXT") == net.JoinHostPort(a.Host, strconv.Itoa(int(a.Port))) {
		return nil, nil
	}
	return cfg, nil
}

func (p *postgresRecords) headerCipher(bool) (cipher.AEAD, error) {
	if p.box == nil {
		return nil, errHeaderKeyFile
	}
	return p.box, nil
}

func (p *postgresRecords) open(ctx context.Context) (*sql.DB, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	db, err := p.connect()
	if err != nil {
		return nil, err
	}
	tx, err := p.schema(ctx, db, "")
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

const (
	storageProbeTimeout = 8 * time.Second
	// pad failures beyond the probe budget so callers cannot distinguish fast refusals from timeouts
	storageTestFailureDelay = storageProbeTimeout + time.Second
)

func (a *App) testStorage(w http.ResponseWriter, r *http.Request) {
	cfg := backend.PluginConfigFromContext(r.Context())
	if cfg.User == nil || cfg.User.Role != "Admin" || cfg.OrgID <= 0 {
		writeError(w, &contract.Error{Code: contract.CodeForbidden, Message: "Only an organization administrator can test storage."})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusOK, map[string]bool{"enabled": strings.TrimSpace(os.Getenv("GF_PLUGIN_POSTGRES_ALLOWED_HOSTS")) != ""})
		return
	}
	start := time.Now()
	if probeStorage(r) {
		writeJSON(w, http.StatusOK, contract.ComponentStatus{Ready: true})
		return
	}
	ctx := r.Context()
	select {
	case <-ctx.Done():
		return
	case <-time.After(storageTestFailureDelay - time.Since(start)):
	}
	if ctx.Err() == nil {
		writeError(w, &contract.Error{Code: contract.CodeStorageUnavailable, Message: "Could not connect to the database."})
	}
}

func probeStorage(r *http.Request) bool {
	ctx, cancel := context.WithTimeout(r.Context(), storageProbeTimeout)
	defer cancel()
	var p postgresRecords
	if contract.DecodeRequest(r.Body, 80<<10, &p) != nil {
		return false
	}
	db, err := p.connect()
	if err == nil {
		defer db.Close()
		var tx *sql.Tx
		tx, err = p.schema(ctx, db, "")
		if err == nil {
			err = tx.Rollback()
		}
	}
	return err == nil
}
