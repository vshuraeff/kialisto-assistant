package plugin

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const providerKey = "fixture-provider-key-0123456789"

func TestModelRequestChecksClientOrigin_G704(t *testing.T) {
	client, err := netpolicy.New(netpolicy.Config{Endpoint: "https://models.example.org/v1"})
	if err != nil {
		t.Fatal(err)
	}
	m := modelEndpoint{client: client, baseURL: &url.URL{Scheme: "https", Host: "models.example.org"}}
	req, problem := m.newRequest(t.Context(), http.MethodGet, "models", url.Values{"page": {"2"}}, "application/json", nil)
	if problem != nil || req.URL.RequestURI() != "/models?page=2" {
		t.Fatal("lost the root path or query on the approved origin")
	}
	for _, raw := range []string{"https://other.example.org", "https://10.0.0.1", "https://127.0.0.1", "http://models.example.org", "https://models.example.org:8080"} {
		base, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		m.baseURL = base
		if req, problem := m.newRequest(t.Context(), http.MethodGet, "models", nil, "application/json", nil); problem == nil || req != nil {
			t.Errorf("constructed a request outside the approved origin %s", raw)
		}
	}
}

// completionsUpstream is a fake chat completions API under /v1.
func completionsUpstream(t *testing.T, check func(r *http.Request, body []byte)) (*httptest.Server, *atomic.Int64) {
	t.Helper()
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		body, _ := io.ReadAll(r.Body)
		check(r, body)
		switch r.URL.Path {
		case "/v1/models":
			io.WriteString(w, catalog)
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "text/event-stream")
			io.WriteString(w, textChunk+finishChunk+done)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	return server, &requests
}

func TestProviderKeyStaysWithItsOrigin(t *testing.T) {
	for _, spec := range providerCatalog {
		for _, tt := range []struct {
			name string
			// the origin and the provider of the stored credential
			origin func(server string) string
			field  string
			sent   bool
		}{
			{name: "own origin", origin: func(server string) string { return server }, field: spec.id, sent: true},
			{name: "other origin", origin: func(string) string { return "https://models.example.com" }, field: spec.id},
			{name: "other port", origin: func(server string) string { return server[:strings.LastIndex(server, ":")] + ":1" }, field: spec.id},
			{name: "key of another provider", origin: func(server string) string { return server }, field: "other"},
		} {
			t.Run(spec.id+"/"+tt.name, func(t *testing.T) {
				key := providerKey
				if spec.wire == wireMessages {
					// messagesUpstream checks the headers of the Messages API
					key = messagesKey
				}
				check := func(r *http.Request, _ []byte) {
					auth, apiKey := r.Header.Get("Authorization"), r.Header.Get("X-Api-Key")
					switch {
					case spec.wire != wireMessages && tt.sent && (auth != "Bearer "+providerKey || apiKey != ""):
						t.Error("the key did not reach its own origin")
					case spec.wire != wireMessages && !tt.sent && (auth != "" || apiKey != ""):
						t.Error("the key left for another origin")
					}
				}
				server, requests := completionsUpstream(t, check)
				if spec.wire == wireMessages {
					server, requests = messagesUpstream(t, func(http.ResponseWriter, []byte) {})
				}
				// the default model of the upstream, so that Ready says that the list came
				settings := providerSettings{Enabled: true, DefaultModel: modelID}
				if spec.wire == wireMessages {
					settings.DefaultModel = messagesModel
				}
				if spec.baseURL == "" {
					settings.Endpoint = server.URL + "/v1"
				} else {
					pointProvider(t, spec.id, server.URL+"/v1")
				}
				app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{spec.id: settings}},
					map[string]string{providerCredentialField + tt.field: credentialFor(t, tt.origin(server.URL), key)})
				status, body := call(t, app, http.MethodGet, "v1/providers", nil)
				var list contract.ProvidersResponse
				if status != http.StatusOK || json.Unmarshal(body, &list) != nil || len(list.Providers) != 1 || list.DefaultProvider != spec.id {
					t.Fatalf("unexpected provider list %s", body)
				}
				got := list.Providers[0]
				if got.KeySet != tt.sent || bytes.Contains(body, []byte(key)) {
					t.Fatal("the key state is wrong")
				}
				if !tt.sent && spec.keyRequired {
					// a provider that needs a key sends nothing without one
					want := "Enter the API key of " + spec.label + " in the plugin settings."
					if got.Ready || got.Problem == nil || got.Problem.Message != want || requests.Load() != 0 {
						t.Fatal("a provider without its key was used")
					}
					return
				}
				// messagesUpstream counts chats only, and Ready means that it gave its model list
				if !got.Ready || (spec.wire != wireMessages && requests.Load() == 0) {
					t.Fatalf("the provider is not ready: %+v", got.Problem)
				}
			})
		}
	}
}

func TestProviderListNamesNoAddress(t *testing.T) {
	anthropic, _ := messagesUpstream(t, func(http.ResponseWriter, []byte) {})
	local, _ := completionsUpstream(t, func(*http.Request, []byte) {})
	custom, _ := completionsUpstream(t, func(*http.Request, []byte) {})
	app := providersApp(t, pluginSettings{
		Providers: map[string]providerSettings{
			"custom":       {Enabled: true, Endpoint: custom.URL + "/v1", DefaultModel: modelID, ContextTokens: 64000},
			"anthropic":    {Enabled: true},
			"ollama-local": {Enabled: true, Endpoint: local.URL + "/v1"},
			"openai":       {Enabled: false},
		},
		DefaultProvider: "custom",
	}, map[string]string{
		providerCredentialField + "anthropic": credentialFor(t, anthropic.URL, messagesKey),
		providerCredentialField + "custom":    credentialFor(t, custom.URL, providerKey),
	})
	status, body := call(t, app, http.MethodGet, "v1/providers", nil)
	var list contract.ProvidersResponse
	if status != http.StatusOK || json.Unmarshal(body, &list) != nil {
		t.Fatal("no provider list")
	}
	want := contract.ProvidersResponse{DefaultProvider: "custom", Providers: contract.List[contract.ProviderStatus]{
		{ID: "anthropic", Label: "Claude API (Anthropic)", ModelStatus: contract.ModelStatus{
			ComponentStatus: contract.ComponentStatus{Ready: true}, KeySet: true, DefaultModel: messagesModel, ContextTokens: defaultContextTokens}},
		// two models and no default: a turn has to name one
		{ID: "ollama-local", Label: "Ollama (local)", ModelStatus: contract.ModelStatus{
			ComponentStatus: contract.ComponentStatus{Problem: &contract.Error{
				Code: contract.CodeModelNotAllowed, Message: "Select a model advertised by the configured endpoint.", Field: "model"}},
			ContextTokens: defaultContextTokens, OtherModels: true}},
		{ID: "custom", Label: "Custom OpenAI-compatible", ModelStatus: contract.ModelStatus{
			ComponentStatus: contract.ComponentStatus{Ready: true}, KeySet: true, DefaultModel: modelID, ContextTokens: 64000, ContextConfigured: true}},
	}}
	if got, _ := json.Marshal(list); !bytes.Equal(got, jsonBytes(t, want)) {
		t.Fatalf("got %s", got)
	}
	_, statusBody := call(t, app, http.MethodGet, "v1/status", nil)
	var state contract.Status
	if json.Unmarshal(statusBody, &state) != nil || state.Model.DefaultModel != modelID || state.Model.ContextTokens != 64000 {
		t.Fatal("the status does not describe the default provider")
	}
	for _, server := range []*httptest.Server{anthropic, local, custom} {
		host := strings.TrimPrefix(server.URL, "http://")
		for _, leak := range []string{host, messagesKey, providerKey, "api.anthropic.com", "127.0.0.1"} {
			if bytes.Contains(body, []byte(leak)) || bytes.Contains(statusBody, []byte(leak)) {
				t.Fatal("a provider answer names an address or a key")
			}
		}
	}
}

func TestProviderAndModelRefusal(t *testing.T) {
	var chatBodies [][]byte
	server := responsesUpstream(t, catalog, func(w http.ResponseWriter, body []byte) {
		chatBodies = append(chatBodies, body)
		eventStream(w, responsesText("second-model", "OK"))
	})
	pointProvider(t, "openai", server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"openai": {Enabled: true, Models: []string{" second-model ", ""}},
	}}, map[string]string{providerCredentialField + "openai": credentialFor(t, server.URL, providerKey)})

	status, body := call(t, app, http.MethodGet, "v1/models?provider=openai", nil)
	var models contract.ListResponse[contract.Model]
	if status != http.StatusOK || json.Unmarshal(body, &models) != nil || len(models.Items) != 1 || models.Items[0].ID != "second-model" {
		t.Fatalf("the allowlist did not filter the models: %s", body)
	}
	notEnabled := &contract.Error{Code: contract.CodeInvalidRequest, Field: "provider",
		Message: "The model provider Custom OpenAI-compatible is not enabled. An administrator can enable it in the settings of this plugin."}
	unknown := &contract.Error{Code: contract.CodeInvalidRequest, Field: "provider", Message: "Select a model provider that an administrator enabled."}
	status, body = call(t, app, http.MethodGet, "v1/models?provider=custom", nil)
	requireError(t, status, body, notEnabled)
	status, body = call(t, app, http.MethodGet, "v1/models?provider=%3Cscript%3E", nil)
	requireError(t, status, body, unknown)

	for _, tt := range []struct {
		input string
		want  *contract.Error
	}{
		{`{"provider":"custom","messages":[{"role":"user","content":"x"}]}`, notEnabled},
		{`{"provider":"nothing","messages":[{"role":"user","content":"x"}]}`, unknown},
		{`{"provider":"openai","model":"fixture-model","messages":[{"role":"user","content":"x"}]}`,
			&contract.Error{Code: contract.CodeModelNotAllowed, Message: "Select a model advertised by the configured endpoint.", Field: "model"}},
	} {
		status, body := call(t, app, http.MethodPost, "v1/chat", []byte(tt.input))
		requireError(t, status, body, tt.want)
	}
	if len(chatBodies) != 0 {
		t.Fatal("a refused chat reached the provider")
	}

	// the fields of this plugin stay here
	input := `{"provider":"openai","model":"second-model","messages":[{"role":"user","content":"x"},` +
		`{"role":"assistant","content":"y","providerState":"{\"provider\":\"anthropic\"}"},{"role":"user","content":"z"}]}`
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(input))
	var sent map[string]json.RawMessage
	if status != http.StatusOK || !bytes.HasSuffix(output, []byte(done)) || len(chatBodies) != 1 || json.Unmarshal(chatBodies[0], &sent) != nil ||
		sent["provider"] != nil || bytes.Contains(chatBodies[0], []byte("providerState")) || string(sent["model"]) != `"second-model"` {
		t.Fatalf("unexpected upstream body %s", chatBodies)
	}
}

func TestDefaultProviderSettings(t *testing.T) {
	server, _ := completionsUpstream(t, func(*http.Request, []byte) {})
	endpoint := server.URL + "/v1"
	for _, tt := range []struct {
		name        string
		settings    pluginSettings
		defaultID   string
		problem     string
		chatProblem bool
	}{
		{name: "none enabled", settings: pluginSettings{Providers: map[string]providerSettings{"custom": {Endpoint: endpoint}}},
			problem: "Enable a model provider in the plugin settings.", chatProblem: true},
		{name: "default not enabled", settings: pluginSettings{
			Providers:       map[string]providerSettings{"custom": {Enabled: true, Endpoint: endpoint, DefaultModel: modelID}},
			DefaultProvider: "openai",
		}, problem: "The default model provider is not enabled. An administrator can choose another one in the settings of this plugin.", chatProblem: true},
		{name: "first enabled is the default", settings: pluginSettings{Providers: map[string]providerSettings{
			"custom":       {Enabled: true, Endpoint: "http://127.0.0.1:1/v1"},
			"ollama-local": {Enabled: true, Endpoint: endpoint, DefaultModel: modelID},
		}}, defaultID: "ollama-local"},
		{name: "the legacy fields are ignored", settings: pluginSettings{
			modelSettings: modelSettings{Endpoint: "http://127.0.0.1:1/v1", DefaultModel: "second-model"},
			Providers:     map[string]providerSettings{"custom": {Enabled: true, Endpoint: endpoint, DefaultModel: modelID}},
		}, defaultID: "custom"},
		{name: "legacy", settings: pluginSettings{modelSettings: modelSettings{Endpoint: endpoint, DefaultModel: modelID}}, defaultID: "custom"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			app := providersApp(t, tt.settings, nil)
			_, body := call(t, app, http.MethodGet, "v1/status", nil)
			var state contract.Status
			if json.Unmarshal(body, &state) != nil || (tt.problem == "") != state.Model.Ready ||
				(tt.problem != "" && state.Model.Problem.Message != tt.problem) || (tt.problem == "" && state.Model.DefaultModel != modelID) {
				t.Fatalf("unexpected status %s", body)
			}
			health, err := app.CheckHealth(t.Context(), nil)
			if err != nil || (health.Message == tt.problem) != (tt.problem != "") {
				t.Fatal("the health check does not describe the default provider")
			}
			_, body = call(t, app, http.MethodGet, "v1/providers", nil)
			var list contract.ProvidersResponse
			if json.Unmarshal(body, &list) != nil || list.DefaultProvider != tt.defaultID {
				t.Fatalf("unexpected default provider in %s", body)
			}
			status, _ := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			if (status != http.StatusOK) != tt.chatProblem {
				t.Fatalf("chat without a provider gave %d", status)
			}
		})
	}
}

func TestFixedProviderFollowsOperatorPolicy(t *testing.T) {
	server, requests := messagesUpstream(t, func(http.ResponseWriter, []byte) {})
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://models.example.com")
	_, body := call(t, messagesApp(t, server), http.MethodGet, "v1/providers", nil)
	var list contract.ProvidersResponse
	if json.Unmarshal(body, &list) != nil || len(list.Providers) != 1 || list.Providers[0].Ready ||
		list.Providers[0].Problem.Code != contract.CodeDestinationDenied || requests.Load() != 0 {
		t.Fatalf("a fixed provider passed the operator origin list: %s", body)
	}
}

func TestLegacyKeyIsTheKeyOfCustom(t *testing.T) {
	const newKey = "fixture-new-custom-key-0123456789"
	for _, tt := range []struct {
		name   string
		secure func(origin string) map[string]string
		want   string
	}{
		{"legacy key", func(origin string) map[string]string {
			return map[string]string{"modelCredential": credentialFor(t, origin, providerKey)}
		}, providerKey},
		{"saved key wins", func(origin string) map[string]string {
			return map[string]string{
				legacyModelField:                   credentialFor(t, origin, providerKey),
				providerCredentialField + "custom": credentialFor(t, origin, newKey),
			}
		}, newKey},
		{"legacy key of another origin", func(string) map[string]string {
			return map[string]string{legacyModelField: credentialFor(t, "https://models.example.com", providerKey)}
		}, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server, _ := completionsUpstream(t, func(r *http.Request, _ []byte) {
				want := ""
				if tt.want != "" {
					want = "Bearer " + tt.want
				}
				if r.Header.Get("Authorization") != want {
					t.Error("wrong key for the custom provider")
				}
			})
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
				"custom": {Enabled: true, Endpoint: server.URL + "/v1", DefaultModel: modelID},
			}}, tt.secure(server.URL))
			status, _ := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			if status != http.StatusOK {
				t.Fatalf("chat gave %d", status)
			}
		})
	}
}

func TestFixedProviderIgnoresAnAddressInItsSettings(t *testing.T) {
	var elsewhere atomic.Int64
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere.Add(1) }))
	t.Cleanup(other.Close)
	server, requests := completionsUpstream(t, func(r *http.Request, _ []byte) {
		if r.Header.Get("Authorization") != "Bearer "+providerKey {
			t.Error("the key did not reach the origin of the provider")
		}
	})
	pointProvider(t, "openai", server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"openai": {Enabled: true, Endpoint: other.URL + "/v1", CAPEM: "not a certificate"},
	}}, map[string]string{providerCredentialField + "openai": credentialFor(t, server.URL, providerKey)})
	status, body := call(t, app, http.MethodGet, "v1/models?provider=openai", nil)
	if status != http.StatusOK || elsewhere.Load() != 0 || requests.Load() != 1 {
		t.Fatalf("a provider with a fixed origin used the address of its settings: %d %s", status, body)
	}
}

func TestDiscoveryLeavesOutModelIDsThatCannotBeStored(t *testing.T) {
	longest, over := strings.Repeat("é", contract.MaxModelIDLength), strings.Repeat("m", contract.MaxModelIDLength+1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"data":[{"id":"`+longest+`"},{"id":"`+over+`"},{"id":"short"}]}`)
	}))
	t.Cleanup(server.Close)
	pointProvider(t, "openai", server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": {Enabled: true}}},
		map[string]string{providerCredentialField + "openai": credentialFor(t, server.URL, providerKey)})
	status, body := call(t, app, http.MethodGet, "v1/models?provider=openai", nil)
	var models contract.ListResponse[contract.Model]
	if status != http.StatusOK || json.Unmarshal(body, &models) != nil || len(models.Items) != 2 ||
		models.Items[0].ID != longest || models.Items[1].ID != "short" {
		t.Fatalf("got %d %.300s", status, body)
	}
	// a chat that names the longer id is refused as a model that is not offered
	status, body = call(t, app, http.MethodPost, "v1/chat", []byte(`{"provider":"openai","model":"`+over+`","messages":[{"role":"user","content":"x"}]}`))
	requireError(t, status, body, &contract.Error{Code: contract.CodeModelNotAllowed, Message: "Select a model advertised by the configured endpoint.", Field: "model"})

	// an endpoint with only longer ids says so in plain words
	only := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"data":[{"id":"`+over+`"}]}`)
	}))
	t.Cleanup(only.Close)
	pointProvider(t, "openai", only.URL+"/v1")
	app = providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": {Enabled: true}}},
		map[string]string{providerCredentialField + "openai": credentialFor(t, only.URL, providerKey)})
	status, body = call(t, app, http.MethodGet, "v1/models?provider=openai", nil)
	requireError(t, status, body, &contract.Error{Code: contract.CodeUpstreamError,
		Message: "The model endpoint advertised only model ids longer than 512 characters, which this plugin does not take."})
}

// a default model that the provider retired leaves the provider usable with the models that it still offers
func TestRetiredDefaultModelLeavesTheOtherModels(t *testing.T) {
	server, _ := completionsUpstream(t, func(*http.Request, []byte) {})
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"custom": {Enabled: true, Endpoint: server.URL + "/v1", DefaultModel: "retired-model"},
	}}, nil)
	_, body := call(t, app, http.MethodGet, "v1/providers", nil)
	var list contract.ProvidersResponse
	if json.Unmarshal(body, &list) != nil || len(list.Providers) != 1 {
		t.Fatalf("no provider list: %s", body)
	}
	retired := modelNotOffered("retired-model", "")
	if got := list.Providers[0]; got.Ready || !got.OtherModels || got.Problem == nil || *got.Problem != *retired {
		t.Fatalf("got %+v", got)
	}
	// both models that the provider still offers answer when a turn names them
	for _, model := range []string{modelID, "second-model"} {
		status, output := call(t, app, http.MethodPost, "v1/chat", []byte(`{"model":"`+model+`","messages":[{"role":"user","content":"x"}]}`))
		if turn := readTurn(t, output); status != http.StatusOK || turn.content != "hello" || !turn.done {
			t.Fatalf("the model %s did not answer: %+v", model, turn.problem)
		}
	}
	// a turn without a model still asks for the default
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	requireError(t, status, output, retired)

	// an authentication failure also blocks a chat
	failing := newFakeProvider(t, func(w http.ResponseWriter) { w.WriteHeader(http.StatusUnauthorized) }, answer("OK"))
	app = providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"custom": {Enabled: true, Endpoint: failing.server.URL + "/v1", DefaultModel: "retired-model"},
	}}, nil)
	_, body = call(t, app, http.MethodGet, "v1/providers", nil)
	list = contract.ProvidersResponse{}
	if json.Unmarshal(body, &list) != nil || len(list.Providers) != 1 || list.Providers[0].Ready || list.Providers[0].OtherModels ||
		list.Providers[0].Problem == nil || list.Providers[0].Problem.Code != contract.CodeUpstreamAuthFailed {
		t.Fatalf("an authentication failure was not surfaced: %s", body)
	}
}

// a provider without a default model that offers several models is ready only for a turn that names one of them, as
// the chat that asks the user for a model
func TestSeveralModelsWithoutADefaultWaitForAPick(t *testing.T) {
	server, _ := completionsUpstream(t, func(*http.Request, []byte) {})
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"custom": {Enabled: true, Endpoint: server.URL + "/v1"},
	}}, nil)
	_, body := call(t, app, http.MethodGet, "v1/providers", nil)
	var list contract.ProvidersResponse
	if json.Unmarshal(body, &list) != nil || len(list.Providers) != 1 {
		t.Fatalf("no provider list: %s", body)
	}
	pick := &contract.Error{Code: contract.CodeModelNotAllowed, Message: "Select a model advertised by the configured endpoint.", Field: "model"}
	if got := list.Providers[0]; got.Ready || !got.OtherModels || got.DefaultModel != "" || got.Problem == nil || *got.Problem != *pick {
		t.Fatalf("got %+v", got)
	}
	_, body = call(t, app, http.MethodGet, "v1/status", nil)
	var status contract.Status
	if json.Unmarshal(body, &status) != nil || status.Model.Ready || !status.Model.OtherModels {
		t.Fatalf("the status differs from the provider list: %s", body)
	}
	// for the health check of Grafana the endpoint works: a user picks a model
	if health, err := app.CheckHealth(t.Context(), &backend.CheckHealthRequest{}); err != nil ||
		health.Status != backend.HealthStatusOk || health.Message != "The model endpoint is ready. Each user picks one of its models in the chat." {
		t.Fatalf("health %+v %v", health, err)
	}
	// a turn without a model fails as the status said, and one that names a model of the list answers
	status2, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	requireError(t, status2, output, pick)
	for _, model := range []string{modelID, "second-model"} {
		code, output := call(t, app, http.MethodPost, "v1/chat", []byte(`{"model":"`+model+`","messages":[{"role":"user","content":"x"}]}`))
		if turn := readTurn(t, output); code != http.StatusOK || turn.content != "hello" || !turn.done {
			t.Fatalf("the model %s did not answer: %+v", model, turn.problem)
		}
	}

	// with one model, that model answers without a pick
	single := newFakeProvider(t, listOf(`{"data":[{"id":"only-model"}]}`), answer("OK"))
	app = providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"custom": {Enabled: true, Endpoint: single.server.URL + "/v1"},
	}}, nil)
	_, body = call(t, app, http.MethodGet, "v1/providers", nil)
	list = contract.ProvidersResponse{}
	if json.Unmarshal(body, &list) != nil || !list.Providers[0].Ready || list.Providers[0].OtherModels || list.Providers[0].DefaultModel != "only-model" {
		t.Fatalf("a single model needs no pick: %s", body)
	}
}

// ollama cloud reports the tokens of a streamed turn only when asked, and a custom server can refuse the field
func TestCompletionsStreamUsage(t *testing.T) {
	for _, tt := range []struct {
		id   string
		sent bool
	}{{"ollama-cloud", true}, {"openrouter", false}, {"ollama-local", true}, {"custom", false}} {
		t.Run(tt.id, func(t *testing.T) {
			// the usage comes in a chunk of its own, without choices, after the finish
			usage := "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":3,\"total_tokens\":15}}\n\n"
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) { eventStream(w, textChunk+finishChunk+usage+done) })
			settings := providerSettings{Enabled: true, DefaultModel: modelID}
			spec, _ := catalogSpec(tt.id)
			if spec.baseURL == "" {
				settings.Endpoint = fake.server.URL + "/v1"
			} else {
				pointProvider(t, tt.id, fake.server.URL+"/v1")
			}
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{tt.id: settings}},
				map[string]string{providerCredentialField + tt.id: credentialFor(t, fake.server.URL, providerKey)})
			_, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			if turn := readTurn(t, output); !turn.done || turn.usage == nil || *turn.usage != (contract.ChatUsage{PromptTokens: 12, CompletionTokens: 3, TotalTokens: 15}) {
				t.Fatalf("the usage did not reach the browser: %+v", turn)
			}
			_, chats := fake.seen()
			var sent map[string]json.RawMessage
			if len(chats) != 1 || json.Unmarshal(chats[0], &sent) != nil {
				t.Fatal("no chat")
			}
			if got := string(sent["stream_options"]); (got == `{"include_usage":true}`) != tt.sent || (!tt.sent && got != "") {
				t.Fatalf("stream_options %q", got)
			}
		})
	}
}

// a refusal of an OpenAI model and a stop by the content filter end the turn with what happened, not as an answer
func TestRefusalAndContentFilterEndTheTurn(t *testing.T) {
	declinedTurn := &contract.Error{Code: contract.CodeUpstreamError, Message: "The model declined this request."}
	filtered := &contract.Error{Code: contract.CodeUpstreamError, Message: "The content filter of the model provider stopped this answer."}
	for _, tt := range []struct {
		name, stream string
		problem      *contract.Error
	}{
		{"refusal", "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":null,\"refusal\":\"I can't help with that.\"}}]}\n\n" +
			finishChunk + done, declinedTurn},
		{"content filter after a part of the answer", textChunk + "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"content_filter\"}]}\n\n" + done, filtered},
		{"an empty refusal field", "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\",\"refusal\":null}}]}\n\n" + finishChunk + done, nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) { eventStream(w, tt.stream) })
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
				"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: modelID},
			}}, nil)
			status, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			turn := readTurn(t, output)
			if status != http.StatusOK || (tt.problem == nil) != (turn.problem == nil) || (tt.problem != nil && *turn.problem != *tt.problem) ||
				turn.done != (tt.problem == nil) || bytes.Contains(output, []byte("help with that")) {
				t.Fatalf("got %+v", turn)
			}
		})
	}
}
