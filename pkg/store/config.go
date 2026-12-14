package store

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"log/slog"
	"net"
	"strconv"
	"strings"

	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const (
	Memory   = "memory"
	Postgres = "postgres"
	MySQL    = "mysql"
)

// credentials must already be bound to this address by the settings parser.
// only operator connections may omit AllowedHosts.
type Config struct {
	Kind         string
	Host         string
	Port         uint16
	Database     string
	User         string
	Password     string
	CA           string
	TLS          string
	Key          []byte
	AllowedHosts *string
	Plaintext    string
	MemoryName   string
}

func (c Config) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("kind", c.Kind), slog.String("host", c.Host), slog.Int("port", int(c.Port)),
		slog.String("database", c.Database), slog.String("tls", c.TLS),
		slog.Bool("hasPassword", c.Password != ""), slog.Bool("hasKey", len(c.Key) != 0), slog.Bool("hasCA", c.CA != ""),
	)
}

func (c Config) String() string   { return c.LogValue().String() }
func (c Config) GoString() string { return c.String() }

func (c Config) MarshalJSON() ([]byte, error) {
	fields := make(map[string]any)
	for _, attr := range c.LogValue().Group() {
		fields[attr.Key] = attr.Value.Any()
	}
	return json.Marshal(fields)
}

type connection struct {
	address string
	tls     *tls.Config
	dial    func(context.Context, string, string) (net.Conn, error)
}

func (c Config) connection() (connection, error) {
	if c.Host == "" || c.Port == 0 || c.Database == "" || c.User == "" || c.Password == "" || strings.ContainsAny(c.Database+c.User+c.Password, "\x00") {
		return connection{}, ErrInvalid
	}
	dial, err := netpolicy.DatabaseDialer(c.Host, c.Port, c.AllowedHosts)
	if err != nil {
		return connection{}, ErrDenied
	}
	conn := connection{address: net.JoinHostPort(c.Host, strconv.Itoa(int(c.Port))), dial: dial}
	switch c.TLS {
	case "off":
		for entry := range strings.SplitSeq(c.Plaintext, ",") {
			if strings.TrimSpace(entry) == conn.address && c.CA == "" {
				return conn, nil
			}
		}
		return connection{}, ErrDenied
	case "", "verify":
		conn.tls = &tls.Config{MinVersion: tls.VersionTLS12, ServerName: c.Host}
		if c.CA != "" {
			conn.tls.RootCAs = x509.NewCertPool()
			if !conn.tls.RootCAs.AppendCertsFromPEM([]byte(c.CA)) {
				return connection{}, ErrInvalid
			}
		}
		return conn, nil
	default:
		return connection{}, ErrInvalid
	}
}
