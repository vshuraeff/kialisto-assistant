package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestOpenAILearnsOnlyModelWideToolRefusals(t *testing.T) {
	const first = "gpt-6-luna"
	var requests atomic.Int64
	server := responsesUpstream(t, `{"data":[{"id":"gpt-6-luna"},{"id":"second-model"}]}`, func(w http.ResponseWriter, body []byte) {
		if !strings.Contains(string(body), `"model":"gpt-6-luna"`) {
			t.Errorf("implicit default resolved to the wrong model: %s", body)
		}
		switch requests.Add(1) {
		case 1:
			w.WriteHeader(http.StatusBadRequest)
			io.WriteString(w, `{"error":{"code":"invalid_function_parameters","param":"tools.0.parameters"}}`)
		case 2:
			w.WriteHeader(http.StatusBadRequest)
			io.WriteString(w, `{"error":{"code":"unsupported_parameter","param":"tools"}}`)
		default:
			eventStream(w, responsesText(first, "OK"))
		}
	})
	pointProvider(t, "openai", server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": {Enabled: true, DefaultModel: first}}},
		map[string]string{providerCredentialField + "openai": credentialFor(t, server.URL, providerKey)})
	endpoint := app.providers.find("openai")
	const input = `{"messages":[{"role":"user","content":"test"}],"tools":[{"type":"function","function":{"name":"lookup","parameters":{"type":"object"}}}]}`
	listed := func(want bool) {
		t.Helper()
		code, body := call(t, app, http.MethodGet, "v1/models", nil)
		var result contract.ModelList
		if code != http.StatusOK || json.Unmarshal(body, &result) != nil || len(result.Items) != 2 || result.Items[0].ID != first {
			t.Fatalf("invalid model list: %s", body)
		}
		model := result.Items[0]
		if model.Chat != want || model.Incompatible == want || (want && model.Tools != nil) || (!want && (model.Tools == nil || *model.Tools)) || !result.Items[1].Chat {
			t.Fatalf("wrong compatibility for learned and untouched model: %s", body)
		}
	}
	code, body := call(t, app, http.MethodPost, "v1/chat", []byte(input))
	if code != http.StatusBadGateway || !strings.Contains(string(body), `"upstream_error"`) {
		t.Fatalf("schema refusal should remain a request error: %s", body)
	}
	listed(true)
	for range 2 {
		code, body = call(t, app, http.MethodPost, "v1/chat", []byte(input))
		if code != http.StatusForbidden || !strings.Contains(string(body), `"model_incompatible"`) {
			t.Fatalf("expected a plain compatibility notice: %s", body)
		}
	}
	listed(false)
	endpoint.discoveryMu.Lock()
	endpoint.listed, endpoint.expiresAt = false, time.Time{}
	endpoint.discoveryMu.Unlock()
	listed(false)
	code, checked := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openai", Model: first}), server)
	if code != http.StatusOK || checked.ChatProblem == nil || checked.ChatProblem.Code != contract.CodeModelIncompatible || requests.Load() != 2 {
		t.Fatalf("a learned model was tried again: %+v", checked)
	}
	endpoint.discoveryMu.Lock()
	endpoint.unsupportedTools[first] = time.Now().Add(-time.Second)
	endpoint.discoveryMu.Unlock()
	listed(true)
	code, body = call(t, app, http.MethodPost, "v1/chat", []byte(input))
	if code != http.StatusOK || requests.Load() != 3 || !readTurn(t, body).done {
		t.Fatalf("expected a fresh try after expiry: %s", body)
	}
}

func TestRefreshingLearnedToolRefusalDoesNotEvictAnotherModel(t *testing.T) {
	endpoint := modelEndpoint{spec: providerSpec{wire: wireResponses}, unsupportedTools: make(map[string]time.Time)}
	previous := time.Now().Add(time.Minute)
	for i := range learnedToolsLimit {
		endpoint.unsupportedTools[fmt.Sprintf("model-%d", i)] = previous.Add(time.Duration(i) * time.Second)
	}
	remember := func(model string) {
		t.Helper()
		ctx, _ := withUpstreamCall(t.Context(), model, nil)
		ctx = context.WithValue(ctx, toolRequestKey{}, true)
		if !endpoint.toolRefusal(ctx, "responses", upstreamFailure{code: "unsupported_parameter", param: "tools"}) {
			t.Fatal("refusal was not learned")
		}
	}
	remember("model-1")
	if len(endpoint.unsupportedTools) != learnedToolsLimit || !endpoint.hasLearnedToolRefusal("model-0") ||
		!endpoint.unsupportedTools["model-1"].After(previous.Add(time.Second)) {
		t.Fatal("refreshing a known model evicted another entry or failed to extend its expiry")
	}
	remember("new-model")
	if len(endpoint.unsupportedTools) != learnedToolsLimit || endpoint.hasLearnedToolRefusal("model-0") || !endpoint.hasLearnedToolRefusal("new-model") {
		t.Fatal("inserting a new refusal did not evict the oldest entry")
	}
}

func TestNameFilterLeavesExplicitModelChoicesUsable(t *testing.T) {
	const id = "gpt-5-search-api"
	server := responsesUpstream(t, `{"data":[{"id":"`+id+`"},{"id":"other-model"}]}`, func(w http.ResponseWriter, body []byte) {
		if !strings.Contains(string(body), `"model":"`+id+`"`) {
			t.Errorf("expected explicitly configured model, got %s", body)
		}
		eventStream(w, responsesText(id, "OK"))
	})
	pointProvider(t, "openai", server.URL+"/v1")
	for _, settings := range []providerSettings{{DefaultModel: id}, {Models: []string{id}}, {}} {
		settings.Enabled = true
		app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": settings}},
			map[string]string{providerCredentialField + "openai": credentialFor(t, server.URL, providerKey)})
		code, body := call(t, app, http.MethodGet, "v1/models", nil)
		if code != http.StatusOK || strings.Contains(string(body), id) != (settings.DefaultModel != "" || len(settings.Models) > 0) {
			t.Fatalf("unexpected suggestions: %s", body)
		}
		if health, err := app.CheckHealth(t.Context(), nil); err != nil || health.Status != backend.HealthStatusOk {
			t.Fatalf("explicitly configured model failed health: %+v, %v", health, err)
		}
		input := []byte(fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"test"}]}`, id))
		if settings.DefaultModel != "" || len(settings.Models) > 0 {
			input = []byte(chatInput)
		}
		code, body = call(t, app, http.MethodPost, "v1/chat", input)
		if code != http.StatusOK || !readTurn(t, body).done {
			t.Fatalf("explicit model was refused: %s", body)
		}
		code, checked := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openai", Model: id}), server)
		if code != http.StatusOK || checked.ChatProblem != nil || checked.Reply != "OK" {
			t.Fatalf("Check refused the explicit model: %+v", checked)
		}
	}
}

func TestOnlyNameFilteredModelsHaveNoDefaultOffer(t *testing.T) {
	fake := newFakeProvider(t, listOf(`{"data":[{"id":"custom-embedding"},{"id":"custom-tts"}]}`), answer("OK"))
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": {
		Enabled: true, Endpoint: fake.server.URL + "/v1",
	}}}, nil)
	code, body := call(t, app, http.MethodGet, "v1/status", nil)
	var status contract.Status
	if code != http.StatusOK || json.Unmarshal(body, &status) != nil || status.Model.Ready || status.Model.OtherModels ||
		status.Model.Problem == nil || *status.Model.Problem != *errNoModelsAdvertised {
		t.Fatalf("unexpected status for a catalog with no suggestions: %s", body)
	}
	code, body = call(t, app, http.MethodPost, "v1/chat", []byte(`{"model":"custom-embedding","messages":[{"role":"user","content":"test"}]}`))
	if code != http.StatusOK || !readTurn(t, body).done {
		t.Fatalf("name guess prevented an explicit model selection: %s", body)
	}
}

func TestOllamaSkipsMetadataForAmbiguousProxyPaths(t *testing.T) {
	for _, path := range []string{"/proxy/ollama%2Fv1", "/proxy%2Fv1", "/proxy/%2e%2E/ollama/v1"} {
		t.Run(path, func(t *testing.T) {
			var requests atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				if r.Method != http.MethodGet || !strings.HasSuffix(r.URL.Path, "/models") {
					t.Errorf("ambiguous prefix received a metadata request: %s %s", r.Method, r.URL.EscapedPath())
					w.WriteHeader(http.StatusNotFound)
					return
				}
				io.WriteString(w, `{"data":[{"id":"local-model"}]}`)
			}))
			t.Cleanup(server.Close)
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"ollama-local": {
				Enabled: true, Endpoint: server.URL + path,
			}}}, map[string]string{providerCredentialField + "ollama-local": credentialFor(t, server.URL, providerKey)})
			code, body := call(t, app, http.MethodGet, "v1/models", nil)
			var result contract.ModelList
			if code != http.StatusOK || json.Unmarshal(body, &result) != nil || len(result.Items) != 1 ||
				!result.Items[0].Chat || result.Items[0].Tools != nil || requests.Load() != 1 {
				t.Fatalf("unexpected model metadata for ambiguous prefix: %s", body)
			}
		})
	}
}

func TestLateOllamaRefusalReportsNoOtherCompatibleModels(t *testing.T) {
	var shows atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			io.WriteString(w, `{"data":[{"id":"local-model"}]}`)
		case "/api/show":
			if shows.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			io.WriteString(w, `{"capabilities":["completion"]}`)
		default:
			t.Errorf("unexpected request to %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"ollama-local": {
		Enabled: true, Endpoint: server.URL + "/v1",
	}}}, nil)
	if status, _ := call(t, app, http.MethodGet, "v1/models", nil); status != http.StatusOK || shows.Load() != 1 {
		t.Fatal("initial metadata probe did not fail as expected")
	}
	endpoint := app.providers.find("ollama-local")
	endpoint.discoveryMu.Lock()
	endpoint.ollamaPicks["local-model"].expires = time.Now().Add(-time.Second)
	endpoint.discoveryMu.Unlock()
	code, body := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	var problem contract.ErrorResponse
	if code != http.StatusForbidden || json.Unmarshal(body, &problem) != nil || problem.Error != *errNoCompatibleModels || shows.Load() != 2 {
		t.Fatalf("late Ollama refusal did not report that no other model is usable: %s", body)
	}
}

func TestIncompatibleDefaultAndNoCompatibleModel(t *testing.T) {
	for _, alternatives := range []bool{false, true} {
		catalog := `{"data":[{"id":"text-only","supported_parameters":["temperature"]}]}`
		if alternatives {
			catalog = `{"data":[{"id":"text-only","supported_parameters":["temperature"]},{"id":"usable"}]}`
		}
		fake := newFakeProvider(t, listOf(catalog), answer("OK"))
		pointProvider(t, "openrouter", fake.server.URL+"/v1")
		app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openrouter": {Enabled: true, DefaultModel: "text-only"}}},
			map[string]string{providerCredentialField + "openrouter": credentialFor(t, fake.server.URL, providerKey)})
		code, body := call(t, app, http.MethodGet, "v1/status", nil)
		want := errNoCompatibleModels
		if alternatives {
			want = errModelIncompatible
		}
		var status contract.Status
		if code != http.StatusOK || json.Unmarshal(body, &status) != nil || status.Model.Ready || status.Model.OtherModels != alternatives ||
			status.Model.DefaultModel != "" || status.Model.Problem == nil || *status.Model.Problem != *want {
			t.Fatalf("wrong compatibility status: %s", body)
		}
		code, body = call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
		var problem contract.ErrorResponse
		if code != http.StatusForbidden || json.Unmarshal(body, &problem) != nil || problem.Error != *want {
			t.Fatalf("wrong compatibility notice: %s", body)
		}
		if alternatives {
			code, body = call(t, app, http.MethodPost, "v1/chat", []byte(`{"model":"usable","messages":[{"role":"user","content":"test"}]}`))
			if code != http.StatusOK || !readTurn(t, body).done {
				t.Fatalf("compatible alternative was refused: %s", body)
			}
		}
	}
}

func TestOllamaDetailsAreBoundedCachedAndCheckedForALaterPick(t *testing.T) {
	const prefix = "/proxy/ollama"
	listed := make([]map[string]string, ollamaDetailsLimit+2)
	for i := range listed {
		listed[i] = map[string]string{"id": fmt.Sprintf("model-%d", i)}
	}
	later := listed[len(listed)-1]["id"]
	const laterAfterRefresh = "new-later-model"
	var shows, concurrent, chats atomic.Int64
	var catalogJSON atomic.Value
	catalogJSON.Store(jsonBytes(t, map[string]any{"data": listed}))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+providerKey {
			t.Error("Ollama did not receive the key bound to its origin")
		}
		switch r.URL.Path {
		case prefix + "/v1/models":
			w.Write(catalogJSON.Load().([]byte))
		case prefix + "/api/show":
			shows.Add(1)
			if concurrent.Add(1) > ollamaDetailsWorkers {
				t.Error("Ollama metadata exceeded the worker limit")
			}
			defer concurrent.Add(-1)
			var input struct {
				Model string `json:"model"`
			}
			if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&input) != nil || input.Model == "" {
				t.Error("invalid Ollama show request")
				return
			}
			switch input.Model {
			case later, laterAfterRefresh:
				io.WriteString(w, `{"capabilities":["completion"]}`)
			case "model-0":
				io.WriteString(w, `{"capabilities":["completion","tools","thinking","vision"],"model_info":{"general.architecture":"fixture","fixture.context_length":131072}}`)
			case "model-1":
				w.WriteHeader(http.StatusNotFound)
			default:
				io.WriteString(w, `{"capabilities":["tools"]}`)
			}
		case prefix + "/v1/chat/completions":
			chats.Add(1)
			answer("OK")(w, nil)
		default:
			t.Errorf("wrong path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"ollama-local": {
		Enabled: true, Endpoint: server.URL + prefix + "/v1", DefaultModel: "model-0",
	}}}, map[string]string{providerCredentialField + "ollama-local": credentialFor(t, server.URL, providerKey)})
	var result contract.ModelList
	readList := func() {
		t.Helper()
		code, body := call(t, app, http.MethodGet, "v1/models", nil)
		if code != http.StatusOK || json.Unmarshal(body, &result) != nil || len(result.Items) != len(listed) {
			t.Fatalf("invalid Ollama model list: %s", body)
		}
	}
	readList()
	model := result.Items[0]
	if model.Tools == nil || !*model.Tools || model.Images == nil || !*model.Images || model.Reasoning == nil || !*model.Reasoning || model.ContextTokens != 131072 || model.Wire != "chat_completions" {
		t.Fatal("model details were not discovered")
	}
	if shows.Load() != ollamaDetailsLimit || !result.Items[1].Chat || result.Items[1].Tools != nil || result.Items[len(listed)-1].Tools != nil {
		t.Fatal("missing and unprobed metadata must remain unknown")
	}
	for range 2 {
		code, body := call(t, app, http.MethodPost, "v1/chat", []byte(fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"test"}]}`, later)))
		if code != http.StatusForbidden || !strings.Contains(string(body), `"model_incompatible"`) {
			t.Fatalf("the selected model was not checked: %s", body)
		}
	}
	readList()
	last := result.Items[len(listed)-1]
	if last.Chat || last.Tools == nil || *last.Tools || shows.Load() != ollamaDetailsLimit+1 || chats.Load() != 0 {
		t.Fatal("lazy metadata was not reused on chat and discovery")
	}
	endpoint := app.providers.find("ollama-local")
	endpoint.discoveryMu.Lock()
	endpoint.listed, endpoint.expiresAt = false, time.Time{}
	endpoint.ollamaPicks["model-1"].expires = time.Now().Add(-time.Second)
	endpoint.discoveryMu.Unlock()
	readList()
	if shows.Load() != ollamaDetailsLimit+2 || !result.Items[len(listed)-1].Incompatible || !result.Items[0].Chat {
		t.Fatal("successful bulk and lazy metadata should outlive a discovery cycle")
	}
	for i := range listed {
		listed[i]["id"] = fmt.Sprintf("new-model-%d", i)
	}
	listed[len(listed)-1]["id"] = laterAfterRefresh
	catalogJSON.Store(jsonBytes(t, map[string]any{"data": listed}))
	endpoint.discoveryMu.Lock()
	endpoint.listed, endpoint.expiresAt = false, time.Time{}
	endpoint.discoveryMu.Unlock()
	readList()
	code, body := call(t, app, http.MethodPost, "v1/chat", []byte(fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"test"}]}`, laterAfterRefresh)))
	if code != http.StatusForbidden || !strings.Contains(string(body), `"model_incompatible"`) || shows.Load() != 2*ollamaDetailsLimit+3 {
		t.Fatalf("cache churn crowded out the later selected model: %s", body)
	}
	draft := contract.ProviderTestRequest{Provider: "ollama-local", Model: laterAfterRefresh, Models: []string{laterAfterRefresh}}
	code, checked := checkAs(t, app, "Admin", checkBody(t, draft), server)
	if code != http.StatusOK || checked.TestedModel != laterAfterRefresh || checked.ChatProblem == nil ||
		*checked.ChatProblem != *errNoCompatibleModels || checked.TestedTools || chats.Load() != 0 {
		t.Fatalf("Check skipped the selected model's Ollama details: %+v", checked)
	}
}

func TestTruncatedModelsPreferUsableChoices(t *testing.T) {
	models := make([]contract.Model, maxListedModels+1)
	models[len(models)-1] = contract.Model{ID: "usable", Chat: true}
	if got := listedModels(models); len(got) != maxListedModels || got[0].ID != "usable" ||
		slices.ContainsFunc(models[:maxListedModels], func(model contract.Model) bool { return model.Chat }) {
		t.Fatal("incompatible entries hid the usable model or reordered the cached list")
	}
}
