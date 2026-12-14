package plugin

import (
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestOllamaCheckSharesOnlyTheMatchingProbeCacheAndLimiter(t *testing.T) {
	var probes atomic.Int64
	var updatedCatalog atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/saved/v1/models", "/other/v1/models":
			if updatedCatalog.Load() {
				io.WriteString(w, `{"data":[{"id":"new-model"}]}`)
			} else {
				io.WriteString(w, `{"data":[{"id":"fixture-model"}]}`)
			}
		case "/saved/api/show", "/other/api/show":
			probes.Add(1)
			io.WriteString(w, `{"capabilities":["completion","tools"]}`)
		case "/saved/v1/chat/completions", "/other/v1/chat/completions":
			answer("OK")(w, nil)
		default:
			t.Errorf("unexpected path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	trustFixture := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(trustFixture.Close)
	caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: trustFixture.Certificate().Raw}))
	const provider = "ollama-local"
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{provider: {
		Enabled: true, Endpoint: server.URL + "/saved/v1",
	}}}, map[string]string{providerCredentialField + provider: credentialFor(t, server.URL, providerKey)})
	if status, body := call(t, app, http.MethodGet, "v1/models", nil); status != http.StatusOK || probes.Load() != 1 {
		t.Fatalf("live discovery did not prime the probe cache: %d %s", status, body)
	}
	for _, tt := range []struct {
		name       string
		request    contract.ProviderTestRequest
		wantProbes int64
	}{
		{"same connection", contract.ProviderTestRequest{Endpoint: text(server.URL + "/saved/v1/")}, 0},
		{"different prefix", contract.ProviderTestRequest{Endpoint: text(server.URL + "/other/v1")}, 1},
		{"different key", contract.ProviderTestRequest{Key: typedKey}, 1},
		{"different trust", contract.ProviderTestRequest{CAPEM: &caPEM}, 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			before := probes.Load()
			tt.request.Provider = provider
			tt.request.Model = "fixture-model"
			status, result := checkAs(t, app, "Admin", checkBody(t, tt.request), server)
			count := probes.Load() - before
			if status != http.StatusOK || result.ModelsProblem != nil || result.ChatProblem != nil || result.Reply != "OK" ||
				!result.TestedTools || len(result.Models) != 1 || result.Models[0].Tools == nil || !*result.Models[0].Tools || count != tt.wantProbes {
				t.Fatalf("Check metadata mismatch: %+v, probes %d, want %d", result, count, tt.wantProbes)
			}
		})
	}

	active := app.providers.find(provider)
	active.discoveryMu.Lock()
	active.ollamaPending = ollamaDetailsWorkers
	active.discoveryMu.Unlock()
	updatedCatalog.Store(true)
	before := probes.Load()
	request := contract.ProviderTestRequest{Provider: provider, Model: "new-model"}
	status, result := checkAs(t, app, "Admin", checkBody(t, request), server)
	if status != http.StatusOK || result.ModelsProblem != nil || result.ChatProblem != nil || result.Reply != "OK" ||
		result.TestedTools || len(result.Models) != 1 || result.Models[0].Tools != nil || probes.Load() != before {
		t.Fatalf("Check bypassed the live probe limit: %+v, probes %d", result, probes.Load()-before)
	}
}
