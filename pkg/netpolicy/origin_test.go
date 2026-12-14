package netpolicy

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSameOrigin(t *testing.T) {
	for _, tt := range []struct {
		endpoint, bound string
		want            bool
	}{
		{"https://MODEL.example:443/new/v1", "https://model.example", true},
		{"http://[::1]:80/new/v1", "http://[0:0:0:0:0:0:0:1]", true},
		{"http://model.example:81/v1", "http://model.example", false},
		{"http://model.example/v1", "https://model.example", false},
		{"http://model.example/v1", "http://other.example", false},
		{"http://model.example/v1", "http://model.example/v1", false},
		{"http://model.example/v1", "http://model.example?extra=yes", false},
		{"http://model.example/v1", "", false},
	} {
		endpoint, err := url.Parse(tt.endpoint)
		if err != nil {
			t.Fatal(err)
		}
		if got := SameOrigin(endpoint, tt.bound); got != tt.want {
			t.Errorf("SameOrigin(%q, %q) = %t", tt.endpoint, tt.bound, got)
		}
	}
}

func TestAddressPolicy(t *testing.T) {
	denied := []string{
		"0.0.0.0", "0.10.20.30", "100.100.100.200", "168.63.129.16",
		"169.254.169.254", "::ffff:169.254.169.254", "::ffff:168.63.129.16", "fd00:ec2::254",
		"224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1",
		"::", "fe80::1", "fe80::1%zone", "ff02::1", "64:ff9b::a9fe:a9fe", "2002::1", "2001:db8::1",
	}
	for _, text := range denied {
		if allowedIP(netip.MustParseAddr(text)) {
			t.Errorf("accepted ineligible address %s", text)
		}
	}
	for _, text := range []string{"127.0.0.1", "::ffff:127.0.0.1", "::1", "10.1.2.3", "100.64.0.1", "192.168.1.2", "fd00::1", "1.1.1.1", "2606:4700::1"} {
		if !allowedIP(netip.MustParseAddr(text)) {
			t.Errorf("denied eligible address %s", text)
		}
	}
	sharedEndpoint := "http://100.64.0.1:11434/v1"
	if _, err := New(Config{Endpoint: sharedEndpoint}); err != nil {
		t.Errorf("configured shared-space model returned %v", err)
	}
	for _, host := range []string{"Metadata", "metadata.GOOGLE.internal.", "metadata.goog", "instance-data.ec2.internal."} {
		if _, err := New(Config{Endpoint: "http://" + host}); !errors.Is(err, ErrDestinationDenied) {
			t.Errorf("configured metadata name returned %v", err)
		}
	}
}

func TestDNSRevalidation(t *testing.T) {
	var requests atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	_, port, err := net.SplitHostPort(strings.TrimPrefix(upstream.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	var lookups atomic.Int32
	lookup := func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if host != "model.example" || network != "ip" {
			t.Errorf("unexpected connection lookup %s %s", network, host)
		}
		eligibleIP := netip.MustParseAddr("::ffff:127.0.0.1")
		if lookups.Add(1) == 1 {
			return []netip.Addr{eligibleIP}, nil
		}
		return []netip.Addr{eligibleIP, netip.MustParseAddr("::ffff:0.10.20.30")}, nil
	}
	endpoint := "http://model.example:" + port
	client := newFixtureClient(t, Config{Endpoint: endpoint}, lookup)
	resp, err := client.Do(httptest.NewRequest(http.MethodGet, endpoint, nil))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	client.CloseIdleConnections()
	if _, err := client.Do(httptest.NewRequest(http.MethodGet, endpoint, nil)); !errors.Is(err, ErrDestinationDenied) {
		t.Fatalf("changed DNS answer returned %v", err)
	}
	if lookups.Load() != 2 || requests.Load() != 1 {
		t.Fatalf("lookups=%d requests=%d, want 2 and 1", lookups.Load(), requests.Load())
	}
}

func TestCancelPendingLookup(t *testing.T) {
	started := make(chan struct{})
	stopped := make(chan struct{})
	lookup := func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		close(started)
		<-ctx.Done()
		close(stopped)
		return nil, ctx.Err()
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	endpoint := "http://model.example"
	client := newFixtureClient(t, Config{Endpoint: endpoint, Timeout: 3 * time.Second}, lookup)
	result := make(chan error, 1)
	go func() {
		_, err := client.Do(httptest.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil))
		result <- err
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("connection lookup did not start")
	}
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("pending request returned %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("pending request did not return after cancellation")
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("connection lookup did not see cancellation")
	}
}
