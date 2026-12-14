package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestModelResourcesRequireGrafanaIdentity(t *testing.T) {
	app := appWith(t, modelSettings{}, modelCredential{})
	for _, route := range []struct{ method, path string }{
		{http.MethodGet, "v1/status"},
		{http.MethodGet, "v1/models"},
		{http.MethodPost, "v1/chat"},
	} {
		for _, user := range []*backend.User{nil, {Role: "Viewer"}} {
			request := resourceRequest(route.method, route.path, []byte(chatInput))
			request.PluginContext.User = user
			err := app.CallResource(t.Context(), request, backend.CallResourceResponseSenderFunc(func(response *backend.CallResourceResponse) error {
				requireError(t, response.Status, response.Body, &contract.Error{
					Code: contract.CodeIdentityMissing, Message: "Sign in to use the model endpoint.",
				})
				return nil
			}))
			if err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestChatAdmissionUsesSharedProcessAndUserLimits(t *testing.T) {
	var upstreamChats atomic.Int32
	server := chatUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		upstreamChats.Add(1)
		io.WriteString(w, done)
	})
	first := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{})
	second := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{})
	if first.chats != second.chats {
		t.Fatal("instances do not share the production admission limit")
	}
	limits := &chatAdmission{processLimit: 3, userLimit: 2}
	first.chats, second.chats = limits, limits
	acquire := func(login string) {
		t.Helper()
		if !limits.tryAcquire(login) {
			t.Fatal("could not reserve a fixture admission slot")
		}
	}
	acquire("fixture-user")
	acquire("fixture-user")
	problem := &contract.Error{Code: contract.CodeTooManyRequests, Message: "Too many chats are running. Wait for one to end or stop it."}
	status, body := call(t, second, http.MethodPost, "v1/chat", []byte(chatInput))
	requireError(t, status, body, problem)

	acquire("other-fixture-user")
	request := resourceRequest(http.MethodPost, "v1/chat", []byte(chatInput))
	request.PluginContext.User.Login = "third-fixture-user"
	err := first.CallResource(t.Context(), request, backend.CallResourceResponseSenderFunc(func(response *backend.CallResourceResponse) error {
		requireError(t, response.Status, response.Body, problem)
		return nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	status, _ = call(t, first, http.MethodGet, "v1/models", nil)
	if status != http.StatusOK || upstreamChats.Load() != 0 {
		t.Fatal("the admission limit blocked discovery or contacted chat upstream")
	}

	limits.release("fixture-user")
	for range 2 {
		status, body = call(t, second, http.MethodPost, "v1/chat", []byte(chatInput))
		if status != http.StatusOK || string(body) != done {
			t.Fatal("a completed chat did not release its slot")
		}
	}
	if upstreamChats.Load() != 2 {
		t.Fatal("an admitted chat did not reach the upstream")
	}
}

func TestDiscoverySharesWorkAndKeepsRecentResults(t *testing.T) {
	var requests atomic.Int32
	started := make(chan struct{})
	sendCatalog := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			close(started)
			select {
			case <-sendCatalog:
			case <-r.Context().Done():
				return
			}
		}
		io.WriteString(w, catalog)
	}))
	defer server.Close()
	app := appWith(t, modelSettings{Endpoint: server.URL}, modelCredential{})
	first, cancelFirst := context.WithCancel(t.Context())
	defer cancelFirst()
	second, cancelSecond := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancelSecond()
	firstResult := make(chan *contract.Error, 1)
	secondResult := make(chan *contract.Error, 1)
	go func() {
		_, problem := app.providers.enabled[0].discover(first)
		firstResult <- problem
	}()
	select {
	case <-started:
	case <-second.Done():
		t.Fatal("first discovery did not reach the upstream")
	}
	go func() {
		_, problem := app.providers.enabled[0].discover(second)
		secondResult <- problem
	}()
	waitForDiscoveryWaiters(t, second, app.providers.enabled[0], 2)
	cancelFirst()
	select {
	case problem := <-firstResult:
		if problem == nil {
			t.Fatal("canceled discovery unexpectedly succeeded")
		}
	case <-second.Done():
		t.Fatal("canceled discovery waiter did not return")
	}
	close(sendCatalog)
	select {
	case problem := <-secondResult:
		if problem != nil {
			t.Fatal("canceling one discovery canceled the shared request")
		}
	case <-second.Done():
		t.Fatal("shared discovery did not complete")
	}
	status, _ := call(t, app, http.MethodGet, "v1/models", nil)
	if status != http.StatusOK || requests.Load() != 1 {
		t.Fatal("recent model discovery was not reused")
	}
	endpoint := app.providers.enabled[0]
	endpoint.discoveryMu.Lock()
	endpoint.expiresAt = time.Now().Add(-time.Second)
	endpoint.discoveryMu.Unlock()
	status, _ = call(t, app, http.MethodGet, "v1/models", nil)
	waitForRefresh(t, endpoint)
	if status != http.StatusOK || requests.Load() != 2 {
		t.Fatal("a stale model list was not refreshed")
	}
}

func waitForDiscoveryWaiters(t *testing.T, ctx context.Context, model *modelEndpoint, want int) {
	t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		model.discoveryMu.Lock()
		ready := model.inflight != nil && model.inflight.waiters == want
		model.discoveryMu.Unlock()
		if ready {
			return
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("discovery callers did not share a request")
		}
	}
}

func TestLastDiscoveryWaiterCancelsTheUpstream(t *testing.T) {
	started, stopped := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(stopped)
	}))
	defer server.Close()
	app := appWith(t, modelSettings{Endpoint: server.URL}, modelCredential{})
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		app.providers.enabled[0].discover(ctx)
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("discovery did not reach the upstream")
	}
	cancel()
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("upstream discovery remained open after its caller left")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("discovery did not return after cancellation")
	}
}

func TestDiscoveryResponseSizeBoundaries(t *testing.T) {
	for _, extra := range []int{0, 1} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, catalog+strings.Repeat(" ", discoveryBodyLimit-len(catalog)+extra))
		}))
		app := appWith(t, modelSettings{Endpoint: server.URL}, modelCredential{})
		status, body := call(t, app, http.MethodGet, "v1/models", nil)
		server.Close()
		if extra == 0 && status != http.StatusOK {
			t.Fatal("discovery rejected a model list at the byte limit")
		}
		if extra == 1 {
			requireError(t, status, body, &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint exceeded the response size limit."})
		}
	}
}

func TestModelContextSizeAndTransportTimeoutSettings(t *testing.T) {
	for _, test := range []struct {
		seconds int
		timeout time.Duration
	}{
		{0, 10 * time.Minute},
		{42, 42 * time.Second},
		{1800, 30 * time.Minute},
		{1801, 0},
	} {
		set := newProviderSet(backend.AppInstanceSettings{JSONData: jsonBytes(t, modelSettings{
			Endpoint: "https://fixture.example/v1", TimeoutSeconds: test.seconds,
		})})
		if (set.problem == nil) != (test.timeout != 0) {
			t.Fatalf("unexpected validation result for timeout %d", test.seconds)
		}
		if set.problem != nil {
			continue
		}
		model := set.enabled[0]
		cfg, problem := model.clientConfig(providerSettings{Endpoint: "https://fixture.example/v1"}, "")
		if problem != nil || cfg.Timeout != test.timeout || model.timeout != test.timeout || set.timeout != test.timeout {
			t.Errorf("outbound timeout for setting %d was %s, want %s", test.seconds, cfg.Timeout, test.timeout)
		}
	}
	app := appWith(t, modelSettings{ContextTokens: 64000}, modelCredential{})
	status, body := call(t, app, http.MethodGet, "v1/status", nil)
	var state contract.Status
	if status != http.StatusOK || json.Unmarshal(body, &state) != nil || state.Model.ContextTokens != 64000 {
		t.Fatal("configured context size did not reach the status resource")
	}
}

func TestLargeUpstreamLineTerminatesChat(t *testing.T) {
	server := chatUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, strings.Replace(textChunk, "hello", strings.Repeat("x", contract.MaxStreamEventSize), 1)+done)
	})
	app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{})
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	decoder := contract.NewStreamDecoder(bytes.NewReader(output))
	event, err := decoder.Next()
	_, end := decoder.Next()
	if status != http.StatusOK || err != nil || event.Type != contract.EventError ||
		event.Error.Code != contract.CodePayloadTooLarge || !errors.Is(end, io.EOF) || bytes.Contains(output, []byte(done)) {
		t.Fatal("oversized upstream line did not produce a terminal contract error")
	}
}

func TestShortKeyDoesNotRejectOrdinaryText(t *testing.T) {
	key := strings.Join([]string{"hel", "lo"}, "")
	server := chatUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("short configured bearer was not passed to the model")
		}
		io.WriteString(w, textChunk+done)
	})
	app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{Origin: server.URL, Key: key})
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	if status != http.StatusOK || !bytes.Contains(output, []byte(key)) || !bytes.HasSuffix(output, []byte(done)) {
		t.Fatal("a short bearer prevented completion of a normal model response")
	}
}
