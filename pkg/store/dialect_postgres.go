package store

import (
	"context"
	"database/sql"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

func postgresPool(c Config, conn connection) (*sql.DB, error) {
	cfg, err := postgresConfig(c, conn)
	if err != nil {
		return nil, err
	}
	return stdlib.OpenDB(*cfg), nil
}

func postgresConfig(c Config, conn connection) (*pgx.ConnConfig, error) {
	// only parse a constant. netpolicy selects every socket destination.
	cfg, err := pgx.ParseConfig("host=localhost port=5432 dbname=postgres user=postgres password=unused sslmode=disable sslrootcert='' sslcert='' sslkey='' sslcertmode=disable")
	if err != nil {
		return nil, ErrInvalid
	}
	cfg.Host, cfg.Port, cfg.Database, cfg.User, cfg.Password = c.Host, c.Port, c.Database, c.User, c.Password
	cfg.DialFunc = conn.dial
	cfg.LookupFunc = func(_ context.Context, host string) ([]string, error) { return []string{host}, nil }
	cfg.Fallbacks = nil
	cfg.ValidateConnect = nil
	cfg.SSLNegotiation = "postgres"
	cfg.SSLCertMode = "disable"
	cfg.ChannelBinding = "prefer"
	cfg.RequireAuth = ""
	cfg.MinProtocolVersion, cfg.MaxProtocolVersion = "3.0", "3.0"
	cfg.KerberosSrvName, cfg.KerberosSpn = "", ""
	cfg.ConnectTimeout = 5 * time.Second
	cfg.RuntimeParams = map[string]string{"search_path": "public", "client_encoding": "UTF8"}
	cfg.TLSConfig = conn.tls
	return cfg, nil
}
