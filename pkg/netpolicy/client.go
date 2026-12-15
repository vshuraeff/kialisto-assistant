// package netpolicy provides origin-bound HTTP clients for model and MCP services.
package netpolicy

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"strings"
	"time"
)

var (
	ErrDestinationDenied = errors.New("outbound destination denied")
	ErrInvalidConfig     = errors.New("invalid outbound client configuration")
	ErrInvalidRequest    = errors.New("invalid outbound request")
	ErrRequestTooLarge   = errors.New("outbound request body too large")
	ErrResponseTooLarge  = errors.New("outbound response body too large")
	ErrNameResolution    = errors.New("outbound hostname could not be resolved")
	ErrConnection        = errors.New("outbound connection failed")
	ErrTLSTrust          = errors.New("outbound TLS certificate verification failed")
	ErrTLSProtocol       = errors.New("outbound TLS or HTTP protocol failed")
	ErrUpstream          = errors.New("outbound request failed")
)

type Kind uint8

const (
	Model Kind = iota
	MCP
)

const maxHTTPMetadataBytes = 64 << 10

// config binds the client to the origin of Endpoint. An operator supplies
// AllowedOrigins as exact scheme, host, and port entries. An empty list is
// permitted for a Model endpoint selected by an administrator.
type Config struct {
	Endpoint       string
	AllowedOrigins []string
	BearerToken    string
	SecretHeaders  map[string]string // origin-bound credentials such as X-API-Key.
	Kind           Kind
	RootCAs        *x509.CertPool // nil uses the system trust store.

	Timeout          time.Duration // zero uses two minutes for the entire exchange.
	MaxRequestBytes  int64         // zero uses a 4 MiB request body limit.
	MaxResponseBytes int64         // zero uses a 32 MiB response body limit.
}

// client sends requests to the configured origin and is safe for concurrent use.
type Client struct {
	destination      origin
	baseOrigin       url.URL
	kind             Kind
	authenticate     func(http.Header)
	transport        *http.Transport
	timeout          time.Duration
	maxRequestBytes  int64
	maxResponseBytes int64
}

// new configures a client without performing network I/O.
func New(cfg Config) (*Client, error) {
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	return newClient(cfg, net.DefaultResolver.LookupNetIP, dialer.DialContext)
}

type dialRequestContextKey struct{}

// preserve the caller's lifetime without forwarding wire-level trace hooks.
type requestLifetime struct{ context.Context }

func (requestLifetime) Value(any) any { return nil }

func newClient(cfg Config, lookup lookupIP, dial dialIP) (*Client, error) {
	if (cfg.Kind != Model && cfg.Kind != MCP) || cfg.Timeout < 0 || cfg.MaxRequestBytes < 0 || cfg.MaxResponseBytes < 0 ||
		strings.IndexFunc(cfg.BearerToken, func(r rune) bool { return r <= ' ' || r >= 0x7f }) >= 0 {
		return nil, ErrInvalidConfig
	}
	endpoint, err := url.Parse(cfg.Endpoint)
	if err != nil {
		return nil, ErrInvalidConfig
	}
	destination, err := parseOrigin(endpoint)
	if err != nil {
		return nil, err
	}
	allowed := cfg.Kind == Model && len(cfg.AllowedOrigins) == 0
	for _, entry := range cfg.AllowedOrigins {
		u, err := url.Parse(entry)
		if err != nil || (u.Path != "" && u.Path != "/") || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery {
			return nil, ErrInvalidConfig
		}
		entryOrigin, err := parseOrigin(u)
		if err != nil {
			return nil, err
		}
		allowed = allowed || destination == entryOrigin
	}
	if !allowed {
		return nil, ErrDestinationDenied
	}
	authenticate, err := configuredSecrets(cfg)
	if err != nil {
		return nil, err
	}

	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	if cfg.MaxRequestBytes == 0 {
		cfg.MaxRequestBytes = 4 << 20
	}
	if cfg.MaxResponseBytes == 0 {
		cfg.MaxResponseBytes = 32 << 20
	}
	tlsConfig := &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: strings.TrimSuffix(destination.host, "."),
	}
	if cfg.RootCAs != nil {
		tlsConfig.RootCAs = cfg.RootCAs.Clone()
	}
	timeout := cfg.Timeout
	connect := func(ctx context.Context, network string, encrypted bool) (net.Conn, error) {
		// net/http detaches its dial context from the originating request.
		if requestCtx, ok := ctx.Value(dialRequestContextKey{}).(context.Context); ok {
			ctx = requestCtx
		}
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		conn, err := destination.dial(ctx, network, lookup, dial)
		if err != nil || !encrypted {
			return conn, err
		}
		handshakeCtx, finishHandshake := context.WithTimeout(ctx, 10*time.Second)
		defer finishHandshake()
		secure := tls.Client(conn, tlsConfig)
		if err := secure.HandshakeContext(handshakeCtx); err != nil {
			conn.Close()
			var verification *tls.CertificateVerificationError
			if errors.As(err, &verification) {
				return nil, ErrTLSTrust
			}
			return nil, ErrTLSProtocol
		}
		return secure, nil
	}
	transport := &http.Transport{
		IdleConnTimeout:        time.Minute,
		MaxResponseHeaderBytes: maxHTTPMetadataBytes,
		// HTTP/2 debug logging can include outbound authorization values.
		TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{},
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return connect(ctx, network, false)
		},
		DialTLSContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return connect(ctx, network, true)
		},
	}
	client := &Client{
		destination:      destination,
		baseOrigin:       url.URL{Scheme: endpoint.Scheme, Host: endpoint.Host},
		kind:             cfg.Kind,
		authenticate:     authenticate,
		transport:        transport,
		timeout:          cfg.Timeout,
		maxRequestBytes:  cfg.MaxRequestBytes,
		maxResponseBytes: cfg.MaxResponseBytes,
	}
	return client, nil
}

// NewRequest uses the approved origin and copies only the path and query.
// Do checks the origin again in case the caller changes the request.
func (c *Client) NewRequest(ctx context.Context, method string, target url.URL, body io.Reader) (*http.Request, error) {
	if err := c.checkOrigin(&target); err != nil {
		return nil, err
	}
	u := c.baseOrigin
	u.Path, u.RawPath = target.Path, target.RawPath
	u.RawQuery, u.ForceQuery = target.RawQuery, target.ForceQuery
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		return nil, ErrInvalidRequest
	}
	return req, nil
}

func (c *Client) checkOrigin(u *url.URL) error {
	destination, err := parseOrigin(u)
	if err == ErrInvalidConfig {
		return ErrInvalidRequest
	}
	if err != nil || destination != c.destination {
		return ErrDestinationDenied
	}
	return nil
}

// do streams an HTTP request and response within the configured limits. The
// caller closes the response body. The request URL must be absolute and share
// the configured origin. Redirect responses are returned to the caller.
func (c *Client) Do(req *http.Request) (*http.Response, error) {
	if req == nil {
		return nil, ErrInvalidRequest
	}
	body := req.Body
	defer func() {
		if body != nil {
			body.Close()
		}
	}()
	if err := c.checkOrigin(req.URL); err != nil {
		return nil, err
	}
	if strings.EqualFold(req.Method, http.MethodConnect) {
		return nil, ErrInvalidRequest
	}
	if req.ContentLength > c.maxRequestBytes {
		return nil, ErrRequestTooLarge
	}
	header := outboundHeaders(req.Header, c.kind)
	if c.authenticate != nil {
		c.authenticate(header)
	}
	remaining := maxHTTPMetadataBytes - len(req.Method) - len(req.URL.Host) - len(req.URL.RequestURI())
	for name, values := range header {
		for _, value := range values {
			remaining -= len(name) + len(value) + 4
		}
	}
	if remaining < 0 {
		return nil, ErrRequestTooLarge
	}
	ctx, cancel := context.WithTimeout(requestLifetime{req.Context()}, c.timeout)
	forwardContext := context.WithValue(ctx, dialRequestContextKey{}, ctx)
	target := *req.URL
	target.Scheme = c.destination.scheme
	outbound := (&http.Request{
		Method: req.Method,
		URL:    &target,
		Header: header,
	}).WithContext(forwardContext)
	if body != nil && body != http.NoBody {
		outbound.Body = http.MaxBytesReader(nil, body, c.maxRequestBytes)
		outbound.ContentLength = req.ContentLength
	}
	body = nil // the transport now owns the request body.
	resp, err := c.transport.RoundTrip(outbound)
	if err != nil {
		err = exchangeError(ctx, err, ErrRequestTooLarge)
		cancel()
		return nil, err
	}
	if resp.Body != http.NoBody && resp.ContentLength > c.maxResponseBytes {
		resp.Body.Close()
		cancel()
		return nil, ErrResponseTooLarge
	}
	resp.Request = nil
	resp.Body = &responseBody{ReadCloser: http.MaxBytesReader(nil, resp.Body, c.maxResponseBytes), ctx: ctx, cancel: cancel}
	return resp, nil
}

func outboundHeaders(source http.Header, kind Kind) http.Header {
	allowed := []string{"Accept", "Content-Type"}
	if kind == Model {
		// a model list is revalidated with the validators of its last response
		allowed = append(allowed, "If-None-Match", "If-Modified-Since")
	}
	if kind == MCP {
		allowed = append(allowed, "Mcp-Session-Id", "Mcp-Protocol-Version", "Last-Event-Id")
	}
	result := make(http.Header, len(allowed))
	for _, name := range allowed {
		if values := source.Values(name); len(values) != 0 {
			result[name] = append([]string(nil), values...)
		}
	}
	return result
}

// closeIdleConnections releases idle connections when replacing a client.
func (c *Client) CloseIdleConnections() {
	c.transport.CloseIdleConnections()
}

type responseBody struct {
	io.ReadCloser
	ctx    context.Context
	cancel context.CancelFunc
}

func (b *responseBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil {
		err = exchangeError(b.ctx, err, ErrResponseTooLarge)
		b.Close()
	}
	return n, err
}

func (b *responseBody) Close() error {
	b.cancel()
	if b.ReadCloser.Close() != nil {
		return ErrUpstream
	}
	return nil
}

func exchangeError(ctx context.Context, err, limit error) error {
	if err == io.EOF || err == io.ErrUnexpectedEOF {
		return err
	}
	var maxBytes *http.MaxBytesError
	if errors.As(err, &maxBytes) {
		return limit
	}
	if contextErr := ctx.Err(); contextErr != nil {
		return contextErr
	}
	for _, cause := range [...]error{ErrDestinationDenied, ErrNameResolution, ErrConnection, ErrTLSTrust, ErrTLSProtocol} {
		if errors.Is(err, cause) {
			return cause
		}
	}
	var httpProtocol *http.ProtocolError
	var textProtocol textproto.ProtocolError
	if errors.As(err, &httpProtocol) || errors.As(err, &textProtocol) {
		return ErrTLSProtocol
	}
	// avoid exposing URLs, header values, or server-controlled error text.
	return ErrUpstream
}
