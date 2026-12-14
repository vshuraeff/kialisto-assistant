package netpolicy

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/netip"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestOriginAuthorization(t *testing.T) {
	for _, tc := range []struct {
		name string
		cfg  Config
		err  error
	}{
		{"admin model", Config{Endpoint: "http://ollama:11434/v1"}, nil},
		{"container model", Config{Endpoint: "http://llm_server:8000/v1", AllowedOrigins: []string{"http://LLM_SERVER:8000"}}, nil},
		{"explicit model", Config{Endpoint: "https://Models.Example/v1", AllowedOrigins: []string{"https://models.example:443"}}, nil},
		{"explicit MCP", Config{Kind: MCP, Endpoint: "http://[::1]:8080/mcp", AllowedOrigins: []string{"http://[0:0:0:0:0:0:0:1]:8080"}}, nil},
		{"missing MCP allowlist", Config{Kind: MCP, Endpoint: "http://localhost/mcp"}, ErrDestinationDenied},
		{"different scheme", Config{Endpoint: "http://models.example", AllowedOrigins: []string{"https://models.example:80"}}, ErrDestinationDenied},
		{"different port", Config{Endpoint: "https://models.example:444", AllowedOrigins: []string{"https://models.example"}}, ErrDestinationDenied},
		{"different host", Config{Endpoint: "https://other.example", AllowedOrigins: []string{"https://models.example"}}, ErrDestinationDenied},
		{"allowlist excludes paths", Config{Endpoint: "https://models.example", AllowedOrigins: []string{"https://models.example/v1"}}, ErrInvalidConfig},
		{"reject invalid token", Config{Endpoint: "https://models.example", BearerToken: "test\nvalue"}, ErrInvalidConfig},
		{"reject URL credentials", Config{Endpoint: "http://name@example.test"}, ErrDestinationDenied},
		{"reject other protocol", Config{Endpoint: "file://models.example"}, ErrDestinationDenied},
		{"reject opaque URL", Config{Endpoint: "https:models.example"}, ErrInvalidConfig},
		{"reject IPv6 scope", Config{Endpoint: "http://[::1%25lo0]"}, ErrDestinationDenied},
		{"reject empty port", Config{Endpoint: "http://models.example:"}, ErrInvalidConfig},
		{"reject out of range port", Config{Endpoint: "http://models.example:65536"}, ErrInvalidConfig},
		{"reject bracketed hostname", Config{Endpoint: "http://[models.example]"}, ErrInvalidConfig},
		{"reject leading underscore", Config{Endpoint: "http://_model.example"}, ErrInvalidConfig},
		{"reject trailing underscore", Config{Endpoint: "http://model_.example"}, ErrInvalidConfig},
		{"reject empty label", Config{Endpoint: "http://model..example"}, ErrInvalidConfig},
		{"reject missing scheme", Config{Endpoint: "model.example"}, ErrInvalidConfig},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, err := New(tc.cfg)
			if !errors.Is(err, tc.err) || (client != nil) != (tc.err == nil) {
				t.Fatalf("New returned client=%t err=%v, want err=%v", client != nil, err, tc.err)
			}
		})
	}
}

func TestConditionalHeadersOnlyForModelRequests(t *testing.T) {
	source := http.Header{"If-None-Match": {`"v1"`}, "If-Modified-Since": {"Wed, 21 Oct 2026 07:28:00 GMT"}, "If-Match": {`"v1"`}, "Cache-Control": {"no-cache"}}
	for _, tc := range []struct {
		kind Kind
		want []string
	}{
		{Model, []string{"If-Modified-Since", "If-None-Match"}},
		{MCP, nil},
	} {
		got := slices.Sorted(maps.Keys(outboundHeaders(source, tc.kind)))
		if !slices.Equal(got, tc.want) {
			t.Errorf("kind %d sent %v, want %v", tc.kind, got, tc.want)
		}
	}
}

func TestRequestPolicy(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		if req.URL.RequestURI() != "/v1/chat/completions?stream=true" {
			t.Error("request path or query was lost")
		}
		local := req.Context().Value(http.LocalAddrContextKey).(*net.TCPAddr)
		if req.Host != fmt.Sprintf("llm_server:%d", local.Port) {
			t.Error("caller Host was forwarded")
		}
		if req.Header.Get("Authorization") != "Bearer fixture-value" {
			t.Error("configured authorization was missing")
		}
		if req.Header.Get("Accept") != "text/event-stream" || req.Header.Get("Content-Type") != "application/json" {
			t.Error("required model headers were lost")
		}
		if req.Header.Get("If-None-Match") != `"v1"` || req.Header.Get("If-Modified-Since") != "Wed, 21 Oct 2026 07:28:00 GMT" {
			t.Error("conditional model list headers were lost")
		}
		for _, header := range []string{"Proxy-Authorization", "Cookie", "X-Forwarded-For", "Mcp-Session-Id"} {
			if req.Header.Get(header) != "" {
				t.Errorf("unexpected header %s", header)
			}
		}
		w.Header().Set("Location", "/redirected")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))
	defer upstream.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		t.Error("environment proxy was contacted")
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("NO_PROXY", "")
	_, localPort, err := net.SplitHostPort(strings.TrimPrefix(upstream.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	endpoint := "http://llm_server:" + localPort
	lookup := func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "llm_server" {
			t.Error("resolver did not receive the configured container name")
		}
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
	client := newFixtureClient(t, Config{Endpoint: endpoint + "/v1", BearerToken: "fixture-value"}, lookup)
	for _, url := range []string{upstream.URL, "https://llm_server:" + localPort, "http://llm_server:1", "http://llm_server.:" + localPort} {
		req := httptest.NewRequest(http.MethodGet, url, nil)
		if _, err := client.Do(req); !errors.Is(err, ErrDestinationDenied) {
			t.Fatalf("unauthorized origin returned %v", err)
		}
	}
	req := httptest.NewRequest(http.MethodPost, endpoint+"/v1/chat/completions?stream=true", strings.NewReader("{}"))
	req.Host = "caller.example"
	req.Header.Set("Authorization", "caller-value")
	req.Header.Set("Proxy-Authorization", "caller-value")
	req.Header.Set("Cookie", "caller=value")
	req.Header.Set("X-Forwarded-For", "caller.example")
	req.Header.Set("Mcp-Session-Id", "caller-value")
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("If-None-Match", `"v1"`)
	req.Header.Set("If-Modified-Since", "Wed, 21 Oct 2026 07:28:00 GMT")
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{
		WroteHeaderField: func(key string, _ []string) {
			if key == "Authorization" {
				t.Error("caller trace observed outbound authorization")
			}
		},
	}))
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != "/redirected" || calls.Load() != 1 || resp.Request != nil {
		t.Fatalf("status=%d calls=%d outbound request exposed=%t", resp.StatusCode, calls.Load(), resp.Request != nil)
	}
	oversized := httptest.NewRequest(http.MethodGet, endpoint+"/v1/chat/completions", nil)
	oversized.Header.Set("Accept", strings.Repeat("a", maxHTTPMetadataBytes))
	if _, err := client.Do(oversized); !errors.Is(err, ErrRequestTooLarge) || calls.Load() != 1 {
		t.Fatalf("oversized headers returned %v and reached upstream %d time(s)", err, calls.Load()-1)
	}
}

func TestMCPHeaders(t *testing.T) {
	const demoHeaderValue = "example"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		for _, key := range []string{"Mcp-Protocol-Version", "Mcp-Session-Id", "Last-Event-Id"} {
			if req.Header.Get(key) != "fixture" {
				t.Errorf("MCP header %s missing", key)
			}
		}
		if req.Header.Get("Authorization") != "" {
			t.Error("caller authorization was forwarded")
		}
		if req.Header.Get("X-Api-Key") != demoHeaderValue {
			t.Error("configured secret header was missing or replaced")
		}
		for _, key := range []string{"X-Grafana-Id", "X-Webauth-User", "X-Extra-Key"} {
			if req.Header.Get(key) != "" {
				t.Errorf("caller header %s was forwarded", key)
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	secrets := map[string]string{"x-api-key": demoHeaderValue}
	otherOrigin := "http://other.example"
	client := mustClient(t, Config{
		Kind: MCP, Endpoint: upstream.URL + "/mcp", AllowedOrigins: []string{upstream.URL, otherOrigin}, SecretHeaders: secrets,
	})
	secrets["x-api-key"] = "changed later"
	if _, err := client.Do(httptest.NewRequest(http.MethodGet, otherOrigin+"/mcp", nil)); !errors.Is(err, ErrDestinationDenied) {
		t.Fatalf("client switched away from the authorized credential origin: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, upstream.URL+"/mcp", nil)
	for _, key := range []string{"Mcp-Protocol-Version", "Mcp-Session-Id", "Last-Event-Id", "Authorization", "X-Api-Key", "X-Grafana-Id", "X-Webauth-User", "X-Extra-Key"} {
		req.Header.Set(key, "fixture")
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.Request != nil {
		t.Error("response exposed the authenticated request")
	}
}

func TestSecretHeaderValidation(t *testing.T) {
	const endpoint = "http://model.example"
	for _, name := range []string{
		"", "X-Bad Header", ":authority", "cOnNeCtIoN", "Expect", "Host", "Proxy-Authorization", "Content-Length",
		"Transfer-Encoding", "Trailer", "TE", "Keep-Alive", "Upgrade", "Cookie", "X-Grafana-Id", "x_grafana_org_id",
		"X-Webauth-User", "X-Forwarded-Access-Token", "X-Auth-Request-User", "X-Org-Id", "MCP-Protocol-Version", "Last-Event-ID",
	} {
		_, err := New(Config{Endpoint: endpoint, SecretHeaders: map[string]string{name: "fixture"}})
		if err != ErrInvalidConfig {
			t.Errorf("reserved or invalid secret header %q returned %v", name, err)
		}
	}
	for _, value := range []string{"", " fixture", "fixture ", "fixture\nvalue", "fixture\tvalue", "fixture\x00value"} {
		_, err := New(Config{Endpoint: endpoint, SecretHeaders: map[string]string{"X-Api-Key": value}})
		if err != ErrInvalidConfig {
			t.Error("invalid secret value did not return the fixed configuration error")
		}
	}
	for _, cfg := range []Config{
		{Endpoint: endpoint, BearerToken: "fixture", SecretHeaders: map[string]string{"authorization": "fixture"}},
		{Endpoint: endpoint, SecretHeaders: map[string]string{"X-API-Key": "fixture", "x-api-key": "fixture"}},
	} {
		if _, err := New(cfg); err != ErrInvalidConfig {
			t.Error("conflicting secrets did not return the fixed configuration error")
		}
	}
	if _, err := New(Config{Endpoint: endpoint, SecretHeaders: map[string]string{"Authorization": "Basic fixture"}}); err != nil {
		t.Fatal(err)
	}
}

func TestHTTPSPrivateCA(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	pool := x509.NewCertPool()
	withoutCA := mustClient(t, Config{Endpoint: upstream.URL, RootCAs: pool})
	pool.AddCert(upstream.Certificate())
	withCA := mustClient(t, Config{Endpoint: upstream.URL + "/v1", RootCAs: pool})
	for _, item := range []struct {
		client *Client
		want   error
	}{{withoutCA, ErrTLSTrust}, {withCA, nil}} {
		resp, err := item.client.Do(httptest.NewRequest(http.MethodGet, upstream.URL+"/v1", nil))
		if err != item.want {
			t.Fatalf("got %v, expected %v", err, item.want)
		}
		if resp != nil {
			resp.Body.Close()
		}
	}
}

func TestTransportErrorCauses(t *testing.T) {
	const endpoint = "http://model.example"
	for _, tc := range []struct {
		name   string
		lookup lookupIP
		want   error
	}{
		{"name resolution", func(context.Context, string, string) ([]netip.Addr, error) {
			return nil, errors.New("resolver fixture detail")
		}, ErrNameResolution},
		{"connection", func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		}, ErrConnection},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, err := newClient(Config{Endpoint: endpoint}, tc.lookup, func(context.Context, string, string) (net.Conn, error) {
				return nil, errors.New("dial fixture detail")
			})
			if err != nil {
				t.Fatal(err)
			}
			defer client.CloseIdleConnections()
			if _, err := client.Do(httptest.NewRequest(http.MethodGet, endpoint, nil)); err != tc.want {
				t.Fatalf("Do did not return the fixed error %v", tc.want)
			}
		})
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		t.Error("request was sent after failed TLS negotiation")
	}))
	defer upstream.Close()
	wrongScheme := "https" + strings.TrimPrefix(upstream.URL, "http")
	client := mustClient(t, Config{Endpoint: wrongScheme})
	if _, err := client.Do(httptest.NewRequest(http.MethodGet, wrongScheme, nil)); err != ErrTLSProtocol {
		t.Fatal("Do did not report the fixed TLS protocol error")
	}
}

func TestBodyLimits(t *testing.T) {
	for _, tc := range []struct {
		name       string
		request    string
		unknownReq bool
		response   string
		unknownRes bool
		requestErr error
		bodyErr    error
		wantBytes  int
	}{
		{"known request too large", "12345", false, "", false, ErrRequestTooLarge, nil, 0},
		{"streamed request too large", "12345", true, "", false, ErrRequestTooLarge, nil, 0},
		{"known response too large", "", false, "12345", false, ErrResponseTooLarge, nil, 0},
		{"streamed response too large", "1234", true, "12345", true, nil, ErrResponseTooLarge, 4},
		{"exactly the limit", "1234", true, "1234", true, nil, nil, 4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				count, err := io.Copy(io.Discard, req.Body)
				if count > 4 {
					t.Errorf("upstream got %d request bytes, want at most 4", count)
				}
				if err != nil {
					return
				}
				if tc.unknownRes {
					w.(http.Flusher).Flush()
				}
				fmt.Fprint(w, tc.response)
			}))
			defer upstream.Close()
			client := mustClient(t, Config{Endpoint: upstream.URL, MaxRequestBytes: 4, MaxResponseBytes: 4})
			req := httptest.NewRequest(http.MethodPost, upstream.URL, strings.NewReader(tc.request))
			if tc.unknownReq {
				req.ContentLength = -1
			}
			resp, err := client.Do(req)
			if !errors.Is(err, tc.requestErr) {
				t.Fatalf("Do error=%v, want %v", err, tc.requestErr)
			}
			if resp != nil {
				defer resp.Body.Close()
				data, err := io.ReadAll(resp.Body)
				if !errors.Is(err, tc.bodyErr) || len(data) != tc.wantBytes {
					t.Fatalf("ReadAll bytes=%d error=%v, want %d and %v", len(data), err, tc.wantBytes, tc.bodyErr)
				}
			}
		})
	}
}

func TestStreamUpload(t *testing.T) {
	received := make(chan string, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		chunk := make([]byte, 5)
		if _, err := io.ReadFull(req.Body, chunk); err != nil {
			t.Error(err)
			return
		}
		received <- string(chunk)
		io.Copy(io.Discard, req.Body)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	client := mustClient(t, Config{Endpoint: upstream.URL, Timeout: 3 * time.Second})
	body, writer := io.Pipe()
	defer writer.Close()
	result := make(chan error, 1)
	go func() {
		resp, err := client.Do(httptest.NewRequest(http.MethodPost, upstream.URL, body))
		if resp != nil {
			resp.Body.Close()
		}
		result <- err
	}()
	if _, err := io.WriteString(writer, "frame"); err != nil {
		t.Fatal(err)
	}
	select {
	case chunk := <-received:
		if chunk != "frame" {
			t.Errorf("server received %q", chunk)
		}
	case <-time.After(time.Second):
		t.Fatal("request chunk did not reach upstream before upload ended")
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
}

func TestStreamCancellationAndDeadline(t *testing.T) {
	for _, expiry := range []error{context.Canceled, context.DeadlineExceeded} {
		t.Run(expiry.Error(), func(t *testing.T) {
			upstreamCanceled := make(chan struct{})
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				fmt.Fprint(w, "frame")
				w.(http.Flusher).Flush()
				<-req.Context().Done()
				close(upstreamCanceled)
			}))
			defer upstream.Close()
			cfg := Config{Endpoint: upstream.URL, Timeout: 3 * time.Second}
			if expiry == context.DeadlineExceeded {
				cfg.Timeout = 500 * time.Millisecond
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			client := mustClient(t, cfg)
			resp, err := client.Do(httptest.NewRequestWithContext(ctx, http.MethodGet, upstream.URL, nil))
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			frame := make([]byte, 5)
			if _, err := io.ReadFull(resp.Body, frame); err != nil || string(frame) != "frame" {
				t.Fatalf("first frame=%q err=%v", frame, err)
			}
			if expiry == context.Canceled {
				cancel()
			}
			if _, err := resp.Body.Read(frame); !errors.Is(err, expiry) {
				t.Fatalf("read got %v, want %v", err, expiry)
			}
			select {
			case <-upstreamCanceled:
			case <-time.After(time.Second):
				t.Fatal("upstream did not see cancellation")
			}
		})
	}
}

func mustClient(t *testing.T, cfg Config) *Client {
	t.Helper()
	client, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.CloseIdleConnections)
	return client
}

func newFixtureClient(t *testing.T, cfg Config, lookup lookupIP) *Client {
	t.Helper()
	client, err := newClient(cfg, lookup, (&net.Dialer{}).DialContext)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.CloseIdleConnections)
	return client
}
