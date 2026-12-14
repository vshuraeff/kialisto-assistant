package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const typedKey = "fixture-typed-provider-key-0123456789"

// fakeProvider is a model server of either API. It records the key of each request and the body of each chat.
type fakeProvider struct {
	server *httptest.Server
	lists  atomic.Int64
	mu     sync.Mutex
	keys   []string
	chats  [][]byte
}

func newFakeProvider(t *testing.T, list func(w http.ResponseWriter), chat func(w http.ResponseWriter, body []byte)) *fakeProvider {
	t.Helper()
	f := &fakeProvider{}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if key == "" {
			key = r.Header.Get("X-Api-Key")
		}
		f.mu.Lock()
		f.keys = append(f.keys, key)
		f.mu.Unlock()
		switch {
		case strings.HasSuffix(r.URL.Path, "/models"):
			f.lists.Add(1)
			list(w)
		case strings.HasSuffix(r.URL.Path, "/chat/completions"), strings.HasSuffix(r.URL.Path, "/messages"), strings.HasSuffix(r.URL.Path, "/responses"):
			f.mu.Lock()
			f.chats = append(f.chats, body)
			f.mu.Unlock()
			chat(w, body)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeProvider) seen() (keys []string, chats [][]byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.keys...), append([][]byte(nil), f.chats...)
}

func listOf(body string) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) { io.WriteString(w, body) }
}

func TestOpenAICheckRequiresExplicitModel(t *testing.T) {
	fake := newFakeProvider(t, listOf(`{"data":[{"id":"gpt-6.3-astra","created":300},{"id":"gpt-5-mini","created":100}]}`), func(w http.ResponseWriter, _ []byte) {
		eventStream(w, responsesText("gpt-5-mini", "OK"))
	})
	pointProvider(t, "openai", fake.server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": {Enabled: true, DefaultModel: "gpt-6.3-astra"}}}, nil)
	body := checkBody(t, contract.ProviderTestRequest{Provider: "openai", Key: typedKey, Model: "gpt-6.3-astra"})
	code, catalog := providerPostAs(t, app, "Admin", "v1/providers/models", body, fake.server)
	if _, chats := fake.seen(); code != http.StatusOK || len(catalog.Models) != 2 || catalog.TestedModel != "" || len(chats) != 0 {
		t.Fatal("loading models must only return the catalog")
	}
	for _, model := range []string{"", "  ", "gpt-5-mini"} {
		body := checkBody(t, contract.ProviderTestRequest{Provider: "openai", Key: typedKey, Model: model})
		code, got := checkAs(t, app, "Admin", body, fake.server)
		_, chats := fake.seen()
		if code != 200 || len(got.Models) != 2 || got.TestedModel != strings.TrimSpace(model) {
			t.Fatalf("unexpected result %+v", got)
		}
		if model != "gpt-5-mini" {
			if len(chats) != 0 {
				t.Fatal("an empty selection triggered a chat")
			}
			continue
		}
		var sent struct{ Model string }
		if len(chats) != 1 || json.Unmarshal(chats[0], &sent) != nil || sent.Model != model {
			t.Fatal("expected exactly one request to the selected model")
		}
	}
}

const toolEnd = "data: " + `{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}` + "\n\n"

func TestProviderCheckProbesToolsOnEveryWire(t *testing.T) {
	for _, tt := range []struct {
		provider, tools, plain, refusal string
		refusalStatus                   int
	}{
		{"custom", callChunk(0, "call_a", "check_", "") + argumentsChunk(0, "tools", "{}") + toolEnd + done,
			streamOf(textChunk, finishChunk), `{"error":"fixture-model does not support tools"}`, http.StatusBadRequest},
		{"openrouter", callChunk(0, "call_a", "check_tools", "{}") + toolEnd + done,
			streamOf(textChunk, finishChunk), `{"error":{"message":"No endpoints found that support tool use."}}`, http.StatusNotFound},
		{"openai", sse(`{"type":"response.completed","response":{"id":"resp_tool","output":[{"type":"function_call","id":"fc_tool","call_id":"call_a","name":"check_tools","arguments":"{}","status":"completed"}]}}`),
			responsesText(modelID, "OK"), `{"error":{"code":"unsupported_parameter","param":"tools"}}`, http.StatusBadRequest},
		{"anthropic", sse(
			`{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_a","name":"check_tools","input":{}}}`,
			`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}`,
			`{"type":"content_block_stop","index":0}`, `{"type":"message_delta","delta":{"stop_reason":"tool_use"}}`, `{"type":"message_stop"}`),
			messagesAnswer("OK"), `{"type":"error","error":{"type":"invalid_request_error","message":"This model does not support tool calling."}}`, http.StatusUnprocessableEntity},
	} {
		t.Run(tt.provider, func(t *testing.T) {
			var turn atomic.Int32
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) {
				switch turn.Add(1) {
				case 1:
					eventStream(w, tt.tools)
				case 2:
					eventStream(w, tt.plain)
				case 3:
					status(tt.refusalStatus, tt.refusal)(w, nil)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			})
			request := contract.ProviderTestRequest{Provider: tt.provider, Model: modelID, Key: providerKey}
			if tt.provider == "custom" {
				request.Endpoint = text(fake.server.URL + "/v1")
			} else {
				pointProvider(t, tt.provider, fake.server.URL+"/v1")
			}
			app := providersApp(t, pluginSettings{}, nil)
			for i, want := range []contract.ErrorCode{"", "", contract.CodeModelIncompatible, contract.CodeModelNotAllowed} {
				if i == 1 {
					request.Key = typedKey
				}
				code, got := checkAs(t, app, "Admin", checkBody(t, request), fake.server)
				var problem contract.ErrorCode
				if got.ChatProblem != nil {
					problem = got.ChatProblem.Code
				}
				if code != http.StatusOK || got.TestedModel != modelID || got.ModelsProblem != nil ||
					got.TestedTools != (i == 0) || problem != want || (i == 1 && got.Reply == "") {
					t.Fatalf("turn %d: status %d, %+v", i+1, code, got)
				}
			}
		})
	}
}

func TestProviderCheckNoArguments(t *testing.T) {
	for _, args := range []string{`""`, `"{}"`, `null`} {
		t.Run(args, func(t *testing.T) {
			call := `{"index":0,"function":{"name":"check_tools","arguments":` + args + `}}`
			stream := sse(`{"choices":[{"index":0,"delta":{"tool_calls":[`+call+`]}}]}`) + toolEnd + done
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) {
				eventStream(w, stream)
			})
			request := contract.ProviderTestRequest{Provider: "custom", Model: modelID, Endpoint: text(fake.server.URL + "/v1")}
			code, result := checkAs(t, providersApp(t, pluginSettings{}, nil), "Admin", checkBody(t, request), fake.server)
			if code != http.StatusOK || result.ChatProblem != nil || !result.TestedTools {
				t.Fatalf("completed no-argument call was not recognized: %d %+v", code, result)
			}
			if turn := runScreened(t, "", stream); len(turn.calls) != 1 || turn.calls[0].args != "{}" {
				t.Fatalf("runtime did not return the same empty object: %+v", turn.calls)
			}
		})
	}
	cut := streamOf(callChunk(0, "call_a", "check_tools", ""), strings.Replace(toolEnd, "tool_calls", "length", 1))
	if turn := runScreened(t, "", cut); len(turn.calls) != 1 || turn.calls[0].args != "" {
		t.Fatalf("runtime filled in truncated arguments: %+v", turn.calls)
	}
}

func TestProviderCheckRejectsInvalidToolEvidence(t *testing.T) {
	tool := callChunk(0, "call_a", "check_tools", "{}")
	for _, tt := range []struct {
		name, stream string
		failed       bool
	}{
		{"no call", toolEnd + done, false},
		{"wrong tool", callChunk(0, "call_a", "unoffered", "{}") + toolEnd + done, false},
		{"invalid arguments", callChunk(0, "call_a", "check_tools", "{") + toolEnd + done, false},
		{"string containing null", callChunk(0, "call_a", "check_tools", "null") + toolEnd + done, false},
		{"unexpected arguments", callChunk(0, "call_a", "check_tools", `{"extra":true}`) + toolEnd + done, false},
		{"wrong choice", strings.ReplaceAll(tool+toolEnd, `"index":0`, `"index":1`) + finishChunk + done, false},
		{"stopped", tool + finishChunk + done, false},
		{"empty stream with done", done, true},
		{"missing finish", tool, true},
		{"malformed", tool + toolEnd + "data: malformed\n\n" + done, true},
		{"late error", tool + toolEnd + sse(`{"error":{"message":"failed"}}`), true},
		{"key in tool arguments", callChunk(0, "call_a", "check_tools", `{"key":"`+providerKey+`"}`) + toolEnd + done, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) { eventStream(w, tt.stream) })
			request := contract.ProviderTestRequest{Provider: "custom", Model: modelID, Key: providerKey, Endpoint: text(fake.server.URL + "/v1")}
			code, result := checkAs(t, providersApp(t, pluginSettings{}, nil), "Admin", checkBody(t, request), fake.server)
			if code != http.StatusOK || result.TestedTools || (result.ChatProblem != nil) != tt.failed {
				t.Fatalf("unexpected Check result: %d %+v", code, result)
			}
		})
	}
}

func TestProviderCheckUsesExactCatalogToolEvidencePastCutoff(t *testing.T) {
	var models strings.Builder
	models.WriteString(`{"data":[`)
	for i := range maxListedModels {
		fmt.Fprintf(&models, `{"id":"model-%d"},`, i)
	}
	models.WriteString(`{"id":"supports-tools","supported_parameters":["tools"]}]}`)
	fake := newFakeProvider(t, listOf(models.String()), answer("OK"))
	pointProvider(t, "openrouter", fake.server.URL+"/v1")
	app := providersApp(t, pluginSettings{}, nil)
	for _, model := range []string{"supports-tools", "model-0"} {
		request := contract.ProviderTestRequest{Provider: "openrouter", Model: model, Key: providerKey}
		code, result := checkAs(t, app, "Admin", checkBody(t, request), fake.server)
		if code != http.StatusOK || result.ChatProblem != nil || result.ModelsProblem != nil ||
			result.TestedModel != model || result.TestedTools != (model == "supports-tools") ||
			slices.ContainsFunc(result.Models, func(model contract.Model) bool { return model.ID == "supports-tools" }) {
			t.Fatalf("unexpected tool evidence for %s: status %d, chat problem %v, tested tools %t", model, code, result.ChatProblem, result.TestedTools)
		}
	}
}

func TestCustomCheckAndRuntimeAgreeWithoutCatalog(t *testing.T) {
	fake := newFakeProvider(t, func(w http.ResponseWriter) { w.WriteHeader(http.StatusNotFound) },
		func(w http.ResponseWriter, body []byte) {
			if bytes.Contains(body, []byte(`"name":"check_tools"`)) {
				eventStream(w, callChunk(0, "call_a", "check_tools", "{}")+toolEnd+done)
				return
			}
			answer("OK")(w, body)
		})
	endpoint := fake.server.URL + "/v1"
	draft := contract.ProviderTestRequest{Provider: "custom", Endpoint: &endpoint, Model: modelID}
	code, checked := checkAs(t, providersApp(t, pluginSettings{}, nil), "Admin", checkBody(t, draft), fake.server)
	if code != http.StatusOK || checked.ModelsProblem == nil || checked.ChatProblem != nil || !checked.TestedTools ||
		checked.TestedModel != modelID {
		t.Fatalf("the explicit Check did not prove tools: %+v", checked)
	}
	for _, tt := range []struct {
		allowed, shown []string
	}{
		{nil, []string{modelID}},
		{[]string{modelID, "another-model", "name-" + providerKey, modelID}, []string{modelID, "another-model"}},
	} {
		settings := providerSettings{Enabled: true, Endpoint: endpoint, DefaultModel: modelID, Models: tt.allowed}
		app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": settings}},
			map[string]string{providerCredentialField + "custom": credentialFor(t, fake.server.URL, providerKey)})
		code, body := call(t, app, http.MethodGet, "v1/providers", nil)
		var providers contract.ProvidersResponse
		if code != http.StatusOK || json.Unmarshal(body, &providers) != nil || len(providers.Providers) != 1 ||
			!providers.Providers[0].Ready || providers.Providers[0].DefaultModel != modelID {
			t.Fatalf("configured provider was not usable: %d %s", code, body)
		}
		code, body = call(t, app, http.MethodGet, "v1/models", nil)
		var listed contract.ModelList
		if bytes.Contains(body, []byte(providerKey)) {
			t.Fatal("the picker exposed the key in a configured model id")
		}
		if code != http.StatusOK || json.Unmarshal(body, &listed) != nil || !slices.Equal(modelIDs(listed.Items), tt.shown) {
			t.Fatalf("the picker did not get the configured models: %d %s", code, body)
		}
		code, body = call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
		if turn := readTurn(t, body); code != http.StatusOK || !turn.done || turn.content != "OK" {
			t.Fatalf("the runtime did not use the checked model: %d %+v", code, turn)
		}
		_, chats := fake.seen()
		var sent contract.ChatRequest
		if json.Unmarshal(chats[len(chats)-1], &sent) != nil || sent.Model != modelID {
			t.Fatalf("the runtime requested model %q, want %q", sent.Model, modelID)
		}
		code, body = call(t, app, http.MethodPost, "v1/chat", []byte(`{"model":"another-model","messages":[{"role":"user","content":"x"}]}`))
		if len(tt.allowed) == 0 {
			requireError(t, code, body, &contract.Error{Code: contract.CodeModelNotAllowed, Message: "Select a model advertised by the configured endpoint.", Field: "model"})
		} else if turn := readTurn(t, body); code != http.StatusOK || !turn.done || turn.content != "OK" {
			t.Fatalf("the allowlisted model was not used: %d %+v", code, turn)
		}
	}
}

func TestCheckAndChatRejectUnlistedDefault(t *testing.T) {
	const alias = "fixture-model:latest"
	for _, spec := range providerCatalog {
		t.Run(spec.id, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) {
				eventStream(w, callChunk(0, "call_a", "check_tools", "{}")+toolEnd+done)
			})
			settings := providerSettings{Enabled: true, DefaultModel: alias}
			request := contract.ProviderTestRequest{Provider: spec.id, Model: alias, Key: typedKey}
			if spec.baseURL == "" {
				settings.Endpoint = fake.server.URL + "/v1"
				request.Endpoint = &settings.Endpoint
			} else {
				pointProvider(t, spec.id, fake.server.URL+"/v1")
			}
			code, checked := checkAs(t, providersApp(t, pluginSettings{}, nil), "Admin", checkBody(t, request), fake.server)
			want := modelNotOffered(alias, "")
			if code != http.StatusOK || checked.ModelsProblem != nil || checked.TestedModel != alias ||
				checked.ChatProblem == nil || *checked.ChatProblem != *want || checked.TestedTools {
				t.Errorf("wrong Check verdict for the unlisted alias: %d %+v", code, checked)
			}
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{spec.id: settings}},
				map[string]string{providerCredentialField + spec.id: credentialFor(t, fake.server.URL, typedKey)})
			code, body := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			requireError(t, code, body, want)
			if _, chats := fake.seen(); len(chats) != 0 {
				t.Fatalf("expected no chats for an unlisted alias, got %d", len(chats))
			}
		})
	}
}

func TestCheckUsesDraftAllowlist(t *testing.T) {
	for _, missing := range []bool{false, true} {
		list := listOf(catalog)
		if missing {
			list = func(w http.ResponseWriter) { w.WriteHeader(http.StatusNotFound) }
		}
		fake := newFakeProvider(t, list, func(w http.ResponseWriter, _ []byte) {
			eventStream(w, callChunk(0, "call_a", "check_tools", "{}")+toolEnd+done)
		})
		settings := providerSettings{Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: modelID, Models: []string{modelID}}
		app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": settings}}, nil)
		request := contract.ProviderTestRequest{Provider: "custom", Model: modelID, Models: []string{"second-model"}}
		code, checked := checkAs(t, app, "Admin", checkBody(t, request), fake.server)
		if _, chats := fake.seen(); code != http.StatusOK || len(chats) != 0 || checked.TestedTools ||
			checked.ChatProblem == nil || checked.ChatProblem.Code != contract.CodeModelNotAllowed {
			t.Errorf("Check ignored the draft restriction (missing list %t): %+v", missing, checked)
		}
		request.Model = "second-model"
		code, checked = checkAs(t, app, "Admin", checkBody(t, request), fake.server)
		if code != http.StatusOK || checked.ChatProblem != nil || !checked.TestedTools || checked.TestedModel != request.Model ||
			(checked.ModelsProblem != nil) != missing || (!missing && len(checked.Models) != 2) {
			t.Fatalf("Check lost an allowed draft model or filtered the full list: %+v", checked)
		}
	}
}

func TestCheckHonorsLearnedToolRefusalWhenCatalogFails(t *testing.T) {
	fake := newFakeProvider(t, func(w http.ResponseWriter) { w.WriteHeader(http.StatusInternalServerError) },
		func(w http.ResponseWriter, _ []byte) { eventStream(w, responsesText(modelID, "OK")) })
	pointProvider(t, "openai", fake.server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": {Enabled: true, DefaultModel: modelID}}},
		map[string]string{providerCredentialField + "openai": credentialFor(t, fake.server.URL, providerKey)})
	endpoint := app.providers.find("openai")
	endpoint.unsupportedTools = map[string]time.Time{modelID: time.Now().Add(time.Minute)}
	request := contract.ProviderTestRequest{Provider: "openai", Model: modelID}
	status, result := checkAs(t, app, "Admin", checkBody(t, request), fake.server)
	_, chats := fake.seen()
	if status != http.StatusOK || result.ModelsProblem == nil || result.TestedModel != modelID || result.ChatProblem == nil ||
		*result.ChatProblem != *errModelIncompatible || len(chats) != 0 {
		t.Fatalf("catalog failure skipped the learned refusal: %+v, %d chats", result, len(chats))
	}
	request.Key = typedKey
	status, result = checkAs(t, app, "Admin", checkBody(t, request), fake.server)
	_, chats = fake.seen()
	if status != http.StatusOK || result.ModelsProblem == nil || result.TestedTools || len(chats) != 0 ||
		result.ChatProblem == nil || *result.ChatProblem != *result.ModelsProblem {
		t.Fatalf("a different key should see only the list failure and skip the probe: %+v, %d chats", result, len(chats))
	}
}

// answer is a chat completions stream with the text.
func answer(text string) func(http.ResponseWriter, []byte) {
	return func(w http.ResponseWriter, _ []byte) {
		content, _ := json.Marshal(text)
		eventStream(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":"+string(content)+"}}]}\n\n"+finishChunk+done)
	}
}

func status(code int, body string) func(http.ResponseWriter, []byte) {
	return func(w http.ResponseWriter, _ []byte) {
		w.WriteHeader(code)
		io.WriteString(w, body)
	}
}

// checkAs sends a check as a user with the role and gives the status and the answer, which never names an address or a
// key.
func checkAs(t *testing.T, app *App, role, body string, servers ...*httptest.Server) (int, contract.ProviderTestResponse) {
	t.Helper()
	return providerPostAs(t, app, role, "v1/providers/test", body, servers...)
}

func providerPostAs(t *testing.T, app *App, role, path, body string, servers ...*httptest.Server) (int, contract.ProviderTestResponse) {
	t.Helper()
	request := resourceRequest(http.MethodPost, path, []byte(body))
	request.PluginContext.OrgID = 1
	request.PluginContext.User = &backend.User{Login: "fixture-admin", Role: role}
	var code int
	var output []byte
	err := app.CallResource(t.Context(), request, backend.CallResourceResponseSenderFunc(func(r *backend.CallResourceResponse) error {
		if code == 0 {
			code = r.Status
		}
		output = append(output, r.Body...)
		return nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{typedKey, providerKey, messagesKey, "127.0.0.1", "http://", "https://"} {
		if bytes.Contains(output, []byte(leak)) {
			t.Fatalf("the answer names an address or a key: %s", output)
		}
	}
	for _, server := range servers {
		if bytes.Contains(output, []byte(strings.TrimPrefix(server.URL, "http://"))) {
			t.Fatal("the answer names the address of the provider")
		}
	}
	var response contract.ProviderTestResponse
	if code == http.StatusOK && json.Unmarshal(output, &response) != nil {
		t.Fatalf("invalid answer %s", output)
	}
	if code != http.StatusOK {
		var envelope contract.ErrorResponse
		if json.Unmarshal(output, &envelope) != nil {
			t.Fatalf("invalid error %s", output)
		}
		response.ChatProblem = &envelope.Error
	}
	return code, response
}

func checkBody(t *testing.T, request contract.ProviderTestRequest) string {
	t.Helper()
	return string(jsonBytes(t, request))
}

func TestProviderCheckIsForOrganizationAdmins(t *testing.T) {
	fake := newFakeProvider(t, listOf(catalog), answer("OK"))
	app := providersApp(t, pluginSettings{}, nil)
	body := checkBody(t, contract.ProviderTestRequest{Provider: "custom", Model: modelID, Endpoint: text(fake.server.URL + "/v1")})
	for _, role := range []string{"Viewer", "Editor", "None", ""} {
		code, response := checkAs(t, app, role, body, fake.server)
		if code != http.StatusForbidden || response.ChatProblem.Code != contract.CodeForbidden {
			t.Fatalf("a check as %q gave %d", role, code)
		}
	}
	if keys, _ := fake.seen(); len(keys) != 0 {
		t.Fatal("a check of a user who is not an administrator reached the provider")
	}
	code, response := checkAs(t, app, "Admin", body, fake.server)
	if code != http.StatusOK || response.ModelsProblem != nil || response.ChatProblem != nil || response.Reply != "OK" ||
		response.TestedModel != modelID || response.LatencyMs < 1 || len(response.Models) != 2 {
		t.Fatalf("the check of an administrator failed: %d %+v", code, response)
	}
}

// The route takes the largest request that Validate accepts: an allowlist of the most ids of the longest length, with
// a key, a URL and a model of their longest and a CA certificate.
func TestProviderCheckTakesTheLargestValidDraft(t *testing.T) {
	app := providersApp(t, pluginSettings{}, nil)
	pem := strings.Repeat(strings.Repeat("A", 64)+"\n", 16<<10/65)
	for name, fill := range map[string]string{
		// a JSON encoder sends these as \u0001, which is the longest form of a character
		"escaped characters":    "\x01",
		"characters of 4 bytes": "😀",
	} {
		t.Run(name, func(t *testing.T) {
			models := make([]string, contract.MaxProviderTestModels)
			for i := range models {
				models[i] = fmt.Sprintf("%03d", i) + strings.Repeat(fill, contract.MaxModelIDLength-3)
			}
			// an unknown provider, so that the request reaches no server once it is read
			request := contract.ProviderTestRequest{
				Provider: "fixture-provider",
				Key:      strings.Repeat("\x01", contract.MaxProviderKeySize),
				Endpoint: text(strings.Repeat("\x01", 2048)),
				CAPEM:    text("-----BEGIN CERTIFICATE-----\n" + pem + "-----END CERTIFICATE-----\n"),
				Model:    strings.Repeat(fill, contract.MaxModelIDLength),
				Models:   models,
			}
			if err := request.Validate(); err != nil {
				t.Fatalf("the draft is not valid: %v", err)
			}
			body := checkBody(t, request)
			if len(body) <= 64<<10 {
				t.Fatalf("the draft has only %d bytes", len(body))
			}
			code, response := checkAs(t, app, "Admin", body)
			if code != http.StatusBadRequest || response.ChatProblem.Field != "provider" {
				t.Fatalf("a draft of %d bytes was not read: %d %+v", len(body), code, response.ChatProblem)
			}
		})
	}
}

func TestProviderCheckSendsTheKeyToTheOriginOfTheProviderOnly(t *testing.T) {
	for _, spec := range providerCatalog {
		for _, typed := range []bool{true, false} {
			name := spec.id + "/stored key"
			if typed {
				name = spec.id + "/typed key"
			}
			t.Run(name, func(t *testing.T) {
				list, chat := listOf(catalog), answer("OK")
				switch spec.wire {
				case wireMessages:
					list = listOf(`{"data":[{"type":"model","id":"claude-fixture","display_name":"Fixture"}],"has_more":false}`)
					chat = func(w http.ResponseWriter, _ []byte) { eventStream(w, messagesAnswer("OK")) }
				case wireResponses:
					chat = func(w http.ResponseWriter, _ []byte) { eventStream(w, responsesText(modelID, "OK")) }
				}
				fake := newFakeProvider(t, list, chat)
				// a provider with a fixed URL takes no URL and no CA certificate from the request
				elsewhere := newFakeProvider(t, list, chat)
				request := contract.ProviderTestRequest{Provider: spec.id, Model: modelID}
				if spec.wire == wireMessages {
					request.Model = messagesModel
				}
				settings := providerSettings{Enabled: true}
				if spec.baseURL == "" {
					request.Endpoint = text(fake.server.URL + "/v1")
					settings.Endpoint = fake.server.URL + "/v1"
				} else {
					pointProvider(t, spec.id, fake.server.URL+"/v1")
					request.Endpoint, request.CAPEM = text(elsewhere.server.URL+"/v1"), text("not a certificate")
				}
				secure := map[string]string{providerCredentialField + spec.id: credentialFor(t, fake.server.URL, providerKey)}
				want := providerKey
				if typed {
					request.Key, want = " "+typedKey+" ", typedKey
				}
				app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{spec.id: settings}}, secure)
				code, response := checkAs(t, app, "Admin", checkBody(t, request), fake.server, elsewhere.server)
				keys, chats := fake.seen()
				requestCount := 2
				if spec.id == "ollama-local" || spec.id == "ollama-cloud" {
					requestCount += len(response.Models)
				}
				if code != http.StatusOK || response.ModelsProblem != nil || response.ChatProblem != nil || response.Reply != "OK" ||
					len(keys) != requestCount || slices.ContainsFunc(keys, func(key string) bool { return key != want }) || len(chats) != 1 {
					t.Fatalf("the check did not use the key with its provider: %d %+v", code, response)
				}
				if other, _ := elsewhere.seen(); len(other) != 0 {
					t.Fatal("a provider with a fixed URL used the URL of the request")
				}
			})
		}
	}
}

func TestProviderCheckKeepsAStoredKeyWithItsOrigin(t *testing.T) {
	for _, id := range []string{"custom", "ollama-local"} {
		t.Run(id, func(t *testing.T) {
			saved := newFakeProvider(t, listOf(catalog), answer("OK"))
			entered := newFakeProvider(t, listOf(catalog), answer("OK"))
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
				id: {Enabled: true, Endpoint: saved.server.URL + "/v1"},
			}}, map[string]string{providerCredentialField + id: credentialFor(t, saved.server.URL, providerKey)})
			// the URL of the form, not saved yet: the stored key stays with its own origin
			body := checkBody(t, contract.ProviderTestRequest{Provider: id, Model: modelID, Endpoint: text(entered.server.URL + "/v1")})
			code, response := checkAs(t, app, "Admin", body, saved.server, entered.server)
			keys, _ := entered.seen()
			requestCount := 2
			if id == "ollama-local" {
				requestCount += len(response.Models)
			}
			if code != http.StatusOK || response.ChatProblem != nil || len(keys) != requestCount || slices.ContainsFunc(keys, func(key string) bool { return key != "" }) {
				t.Fatalf("the stored key left for the URL of the form: %+v", keys)
			}
			if other, _ := saved.seen(); len(other) != 0 {
				t.Fatal("the check used the saved URL instead of the URL of the form")
			}
			// a typed key goes to the URL of the form
			body = checkBody(t, contract.ProviderTestRequest{Provider: id, Model: modelID, Endpoint: text(entered.server.URL + "/v1"), Key: typedKey})
			checkAs(t, app, "Admin", body, saved.server, entered.server)
			if keys, _ = entered.seen(); len(keys) != 2*requestCount || slices.ContainsFunc(keys[requestCount:], func(key string) bool { return key != typedKey }) {
				t.Fatal("the typed key did not reach the URL of the form")
			}
			// without a URL in the request, the saved one is used with its key
			checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: id, Model: modelID}), saved.server, entered.server)
			if keys, _ = saved.seen(); len(keys) != requestCount || slices.ContainsFunc(keys, func(key string) bool { return key != providerKey }) {
				t.Fatal("the saved URL did not get its stored key")
			}
		})
	}
}

// "Remove the saved key" checks the provider as the save leaves it: with no key, even at the origin of the stored key
func TestProviderCheckWithoutTheStoredKey(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Header.Get("Authorization") != "Bearer "+providerKey:
			w.WriteHeader(http.StatusUnauthorized)
		case strings.HasSuffix(r.URL.Path, "/models"):
			io.WriteString(w, catalog)
		default:
			answer("OK")(w, nil)
		}
	}))
	t.Cleanup(server.Close)
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"custom": {Enabled: true, Endpoint: server.URL + "/v1"},
	}}, map[string]string{providerCredentialField + "custom": credentialFor(t, server.URL, providerKey)})
	request := contract.ProviderTestRequest{Provider: "custom", Endpoint: text(server.URL + "/v1")}
	if _, response := checkAs(t, app, "Admin", checkBody(t, request), server); response.ModelsProblem != nil || response.ChatProblem != nil {
		t.Fatalf("the check with the stored key failed: %+v", response)
	}
	request.WithoutStoredKey = true
	_, response := checkAs(t, app, "Admin", checkBody(t, request), server)
	if response.ModelsProblem == nil || response.ModelsProblem.Code != contract.CodeUpstreamAuthFailed || response.TestedModel != "" {
		t.Fatalf("the check without the stored key used it: %+v", response)
	}
}

// a test chat counts only with the end of its stream, and a refusal or the content filter is no answer, as in a chat
func TestProviderCheckWantsAFinishedTestChat(t *testing.T) {
	for name, chat := range map[string]func(http.ResponseWriter, []byte){
		"closes at once": func(w http.ResponseWriter, _ []byte) {
			if connection, _, err := http.NewResponseController(w).Hijack(); err == nil {
				connection.Close()
			}
		},
		"zero bytes": func(w http.ResponseWriter, _ []byte) { eventStream(w, "") },
		"partial text, then EOF": func(w http.ResponseWriter, _ []byte) {
			eventStream(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"O\"}}]}\n\n")
		},
		"refusal": func(w http.ResponseWriter, _ []byte) {
			eventStream(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"refusal\":\"No.\"}}]}\n\n"+finishChunk+done)
		},
		"content filter": func(w http.ResponseWriter, _ []byte) {
			eventStream(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"O\"},\"finish_reason\":\"content_filter\"}]}\n\n"+done)
		},
		"text over the read limit, then EOF": func(w http.ResponseWriter, _ []byte) { eventStream(w, overReadLimit) },
		"text over the read limit, then a refusal": func(w http.ResponseWriter, _ []byte) {
			eventStream(w, overReadLimit+"data: {\"choices\":[{\"index\":0,\"delta\":{\"refusal\":\"No.\"}}]}\n\n"+finishChunk+done)
		},
		"text over the read limit, then an error": func(w http.ResponseWriter, _ []byte) {
			eventStream(w, overReadLimit+"data: {\"error\":{\"message\":\"overloaded\"}}\n\n")
		},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(catalog), chat)
			app := providersApp(t, pluginSettings{}, nil)
			body := checkBody(t, contract.ProviderTestRequest{Provider: "custom", Model: modelID, Endpoint: text(fake.server.URL + "/v1")})
			code, response := checkAs(t, app, "Admin", body, fake.server)
			if code != http.StatusOK || response.ChatProblem == nil || response.Reply != "" || response.TestedModel != modelID {
				t.Fatalf("an unfinished test chat passed: %d %+v", code, response)
			}
		})
	}
}

// overReadLimit is a chunk with more text than a check reads, with or without a key
var overReadLimit = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"" +
	strings.Repeat("x", 4*maxTestReplyLength+len(providerKey)+10) + "\"}}]}\n\n"

// the timeout of the check ends a stream that goes on after the read limit and never ends
func TestProviderCheckEndsAStreamWithoutEnd(t *testing.T) {
	fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) {
		eventStream(w, overReadLimit)
		for range 2000 {
			if _, err := io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"}}]}\n\n"); err != nil {
				return
			}
			http.NewResponseController(w).Flush()
			time.Sleep(5 * time.Millisecond)
		}
	})
	spec, _ := catalogSpec("custom")
	endpoint := newModelEndpoint(spec, providerSettings{Endpoint: fake.server.URL + "/v1"}, credentialFor(t, fake.server.URL, providerKey), providerTestTimeout)
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	if reply, calledTool, problem := endpoint.testChat(ctx, modelID, nil); reply != "" || calledTool || problem == nil || problem.Code != contract.CodeUpstreamTimeout {
		t.Fatalf("got %q %+v", reply, problem)
	}
}

func TestProviderCheckUsesTheLegacyKeyOfCustom(t *testing.T) {
	fake := newFakeProvider(t, listOf(catalog), answer("OK"))
	app := providersApp(t, pluginSettings{modelSettings: modelSettings{Endpoint: fake.server.URL + "/v1"}},
		map[string]string{modelCredentialField: credentialFor(t, fake.server.URL, providerKey)})
	checkAs(t, app, "Admin", `{"provider":"custom","model":"fixture-model"}`, fake.server)
	if keys, _ := fake.seen(); len(keys) != 2 || keys[0] != providerKey {
		t.Fatal("the legacy key was not used for the custom provider")
	}
}

func TestProviderCheckSteps(t *testing.T) {
	long := strings.Repeat("é", maxTestReplyLength+50)
	for _, tt := range []struct {
		name          string
		list          func(http.ResponseWriter)
		chat          func(http.ResponseWriter, []byte)
		modelsProblem string
		chats         int
		tested        string
		reply         string
		chatProblem   string
	}{
		{name: "auth rejected", list: func(w http.ResponseWriter) { w.WriteHeader(http.StatusUnauthorized) }, chat: answer("OK"),
			tested: modelID, modelsProblem: "The model endpoint rejected authentication.",
			chatProblem: "The model endpoint rejected authentication."},
		{name: "list missing, chat works", list: func(w http.ResponseWriter) { w.WriteHeader(http.StatusNotFound) }, chat: answer("OK"),
			modelsProblem: "The server has no model list at this address. Check the address.", chats: 1,
			tested: "typed-model", reply: "OK"},
		{name: "list and chat missing", list: func(w http.ResponseWriter) { w.WriteHeader(http.StatusNotFound) }, chat: status(http.StatusNotFound, ""),
			modelsProblem: "The server has no model list at this address. Check the address.", chats: 1,
			tested: modelID, chatProblem: "The server has no model list at this address. Check the address."},
		{name: "list missing and no model", list: func(w http.ResponseWriter) { w.WriteHeader(http.StatusNotFound) }, chat: answer("OK"),
			modelsProblem: "The server has no model list at this address. Check the address."},
		{name: "no selection skips chat despite dated models", list: listOf(`{"data":[{"id":"old","created":100},{"id":"new","created":300},{"id":"text-embedding-new","created":900}]}`),
			chat: answer("OK")},
		{name: "custom model with a filtered name can be checked by id", list: listOf(`{"data":[{"id":"fixture-model"},{"id":"text-embedding-3-small"}]}`), chat: answer("OK"),
			tested: "text-embedding-3-small",
			chats:  1, reply: "OK"},
		{name: "model not offered", list: listOf(catalog), chat: status(http.StatusNotFound, ""), chats: 1, tested: modelID,
			chatProblem: `The provider does not offer the model "fixture-model". Pick another model for the assistant and check again.`},
		{name: "model refuses the chat", list: listOf(catalog), chat: status(http.StatusBadRequest, `{"error":{"message":"no"}}`), chats: 1,
			tested: modelID, chatProblem: `The model server did not accept the request for fixture-model: no. Pick another model for the assistant and check again.`},
		{name: "no credit", list: listOf(catalog), chat: status(http.StatusPaymentRequired, `{"error":{"code":402}}`), chats: 1, tested: modelID,
			chatProblem: "No credit left on the Custom OpenAI-compatible account, or it reached its spending limit. Add credit or raise the limit in the billing settings of the account, then try again."},
		{name: "spending limit of OpenAI", list: listOf(catalog), chat: status(http.StatusTooManyRequests, `{"error":{"code":"project_spend_limit_exceeded","type":"requests"}}`),
			chats: 1, tested: modelID,
			chatProblem: "No credit left on the Custom OpenAI-compatible account, or it reached its spending limit. Add credit or raise the limit in the billing settings of the account, then try again."},
		{name: "quota of OpenAI", list: listOf(catalog), chat: status(http.StatusTooManyRequests, `{"error":{"code":null,"type":"insufficient_quota"}}`),
			chats: 1, tested: modelID,
			chatProblem: "No credit left on the Custom OpenAI-compatible account, or it reached its spending limit. Add credit or raise the limit in the billing settings of the account, then try again."},
		{name: "rate limit", list: listOf(catalog), chat: status(http.StatusTooManyRequests, `{"error":{"code":"rate_limit_exceeded"}}`), chats: 1,
			tested: modelID, chatProblem: "The model provider's rate limit was reached. Wait a moment and try again."},
		{name: "reply cut by the answer limit", list: listOf(catalog), chat: func(w http.ResponseWriter, _ []byte) {
			eventStream(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"thinking\"},\"finish_reason\":\"length\"}]}\n\n"+done)
		}, chats: 1, tested: modelID},
		{name: "long reply", list: listOf(catalog), chat: answer(long), chats: 1, tested: modelID, reply: long[:2*maxTestReplyLength]},
		{name: "reply with the key", list: listOf(catalog), chat: answer("the key is " + providerKey), chats: 1, tested: modelID,
			chatProblem: "The test reply held the API key, so it is not shown."},
		{name: "long reply that ends with the start of the key", list: listOf(catalog),
			chat: answer(strings.Repeat("x", maxTestReplyLength-5) + providerKey[:5] + "-not-the-rest"), chats: 1, tested: modelID,
			reply: strings.Repeat("x", maxTestReplyLength-5)},
		{name: "short reply that ends with the start of the key", list: listOf(catalog), chat: answer("OK " + providerKey[:8]), chats: 1,
			tested: modelID, reply: "OK"},
		{name: "leading space and a read limit that cuts the key", list: listOf(catalog), chat: func(w http.ResponseWriter, _ []byte) {
			// the first chunk fills the read limit, so the rest of the key is never read
			first, _ := json.Marshal(strings.Repeat(" ", 4*maxTestReplyLength+len(providerKey)-13) + "OK " + providerKey[:10])
			rest, _ := json.Marshal(providerKey[10:])
			eventStream(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":"+string(first)+"}}]}\n\n"+
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":"+string(rest)+"}}]}\n\n"+finishChunk+done)
		}, chats: 1, tested: modelID, reply: "OK"},
		{name: "text over the read limit, then the end", list: listOf(catalog), chat: func(w http.ResponseWriter, _ []byte) {
			eventStream(w, overReadLimit+done)
		}, chats: 1, tested: modelID, reply: strings.Repeat("x", maxTestReplyLength)},
		{name: "text over the read limit, then the finish", list: listOf(catalog), chat: func(w http.ResponseWriter, _ []byte) {
			eventStream(w, overReadLimit+"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"y\"}}]}\n\n"+finishChunk+done)
		}, chats: 1, tested: modelID, reply: strings.Repeat("x", maxTestReplyLength)},
		{name: "reply with hidden characters", list: listOf(catalog), chat: answer("O\u200bK\u202e\nfine"), chats: 1, tested: modelID,
			reply: "OK fine"},
		{name: "key behind a zero-width character", list: listOf(catalog), chat: answer("key " + providerKey[:5] + "\u200b" + providerKey[5:]),
			chats: 1, tested: modelID, chatProblem: "The test reply held the API key, so it is not shown."},
		{name: "key behind a variation selector", list: listOf(catalog), chat: answer("key " + providerKey[:5] + "\ufe0f" + providerKey[5:]),
			chats: 1, tested: modelID, chatProblem: "The test reply held the API key, so it is not shown."},
		{name: "key behind a Hangul filler", list: listOf(catalog), chat: answer("key " + providerKey[:5] + "\u3164" + providerKey[5:]),
			chats: 1, tested: modelID, chatProblem: "The test reply held the API key, so it is not shown."},
		{name: "start of the key before a default ignorable character", list: listOf(catalog),
			chat: answer("OK " + providerKey[:10] + "\u115f"), chats: 1, tested: modelID, reply: "OK"},
		{name: "not a stream", list: listOf(catalog), chat: status(http.StatusOK, `{"choices":[]}`), chats: 1, tested: modelID,
			chatProblem: "The model endpoint did not return an event stream."},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := newFakeProvider(t, tt.list, tt.chat)
			app := providersApp(t, pluginSettings{}, nil)
			request := contract.ProviderTestRequest{Provider: "custom", Endpoint: text(fake.server.URL + "/v1"), Key: providerKey, Model: tt.tested}
			code, response := checkAs(t, app, "Admin", checkBody(t, request), fake.server)
			_, chats := fake.seen()
			problem := func(e *contract.Error) string {
				if e == nil {
					return ""
				}
				return e.Message
			}
			if code != http.StatusOK || problem(response.ModelsProblem) != tt.modelsProblem || len(chats) != tt.chats ||
				response.TestedModel != tt.tested || response.Reply != tt.reply || problem(response.ChatProblem) != tt.chatProblem {
				t.Fatalf("got %d %+v, chats %d", code, response, len(chats))
			}
			if tt.chatProblem == "" && tt.tested != "" && response.LatencyMs < 1 {
				t.Fatal("a working chat has no time")
			}
		})
	}
}

func TestProviderCheckChatRequest(t *testing.T) {
	for _, tt := range []struct {
		id, limit string
	}{
		{"ollama-cloud", `"max_tokens":256,"stream":true,"stream_options":{"include_usage":true}`},
		{"openrouter", `"max_tokens":256,"stream":true`},
		{"custom", `"max_tokens":256,"stream":true`},
	} {
		t.Run(tt.id, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(catalog), answer("OK"))
			request := contract.ProviderTestRequest{Provider: tt.id, Model: modelID, Key: typedKey}
			if tt.id == "custom" {
				request.Endpoint = text(fake.server.URL + "/v1")
			} else {
				pointProvider(t, tt.id, fake.server.URL+"/v1")
			}
			checkAs(t, providersApp(t, pluginSettings{}, nil), "Admin", checkBody(t, request), fake.server)
			_, chats := fake.seen()
			want := `{"messages":[{"role":"user","content":"Call the check_tools tool with no arguments."}],"model":"fixture-model",` +
				`"tools":[{"type":"function","function":{"name":"check_tools","description":"Confirm that the model can call a tool.","parameters":{"type":"object","properties":{},"additionalProperties":false}}}],"tool_choice":"auto",` + tt.limit + `}`
			if len(chats) != 1 || string(chats[0]) != want {
				t.Fatalf("got %s", chats)
			}
		})
	}
}

func messagesAnswer(text string) string {
	content, _ := json.Marshal(text)
	return sse(
		`{"type":"message_start","message":{"id":"msg_1","model":"claude-fixture","usage":{"input_tokens":5}}}`,
		`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
		`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":`+string(content)+`}}`,
		`{"type":"content_block_stop","index":0}`,
		`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}`,
		`{"type":"message_stop"}`,
	)
}

func TestProviderCheckOfTheMessagesAPI(t *testing.T) {
	var body []byte
	server, chats := messagesUpstream(t, func(w http.ResponseWriter, received []byte) {
		body = received
		eventStream(w, messagesAnswer("OK"))
	})
	app := providersApp(t, pluginSettings{}, map[string]string{providerCredentialField + "anthropic": credentialFor(t, server.URL, messagesKey)})
	code, response := checkAs(t, app, "Admin", `{"provider":"anthropic","model":"claude-fixture"}`, server)
	want := `{"model":"claude-fixture","max_tokens":64,"messages":[{"role":"user","content":[{"type":"text","text":"Call the check_tools tool with no arguments."}]}],` +
		`"tools":[{"name":"check_tools","description":"Confirm that the model can call a tool.","input_schema":{"type":"object","properties":{},"additionalProperties":false},"eager_input_streaming":true}],"tool_choice":{"type":"auto"},"stream":true}`
	if code != http.StatusOK || response.Reply != "OK" || response.TestedModel != messagesModel || chats.Load() != 1 || string(body) != want {
		t.Fatalf("got %d %+v %s", code, response, body)
	}
	if len(response.Models) != 1 || response.Models[0].DisplayName != "Fixture" || !response.Models[0].Chat {
		t.Fatalf("the models of the Messages API: %+v", response.Models)
	}
}

func TestProviderCheckRefusals(t *testing.T) {
	app := providersApp(t, pluginSettings{}, nil)
	for _, tt := range []struct {
		name, body string
		code       int
		want       contract.ErrorCode
	}{
		{"body over the limit", `{"provider":"custom","caPEM":"` + strings.Repeat("a", contract.MaxProviderTestSize) + `"}`, http.StatusRequestEntityTooLarge, contract.CodePayloadTooLarge},
		{"unknown field", `{"provider":"custom","` + typedKey + `":1}`, http.StatusBadRequest, contract.CodeInvalidRequest},
		{"no provider", `{"key":"x"}`, http.StatusBadRequest, contract.CodeInvalidRequest},
		{"unknown provider", `{"provider":"elsewhere"}`, http.StatusBadRequest, contract.CodeInvalidRequest},
		{"key too long", `{"provider":"custom","key":"` + strings.Repeat("k", contract.MaxProviderKeySize+1) + `"}`, http.StatusBadRequest, contract.CodeInvalidRequest},
		{"address too long", `{"provider":"custom","endpoint":"https://models.example/` + strings.Repeat("p", 2048) + `"}`, http.StatusBadRequest, contract.CodeInvalidRequest},
		{"model id too long", `{"provider":"custom","model":"` + strings.Repeat("m", contract.MaxModelIDLength+1) + `"}`, http.StatusBadRequest, contract.CodeInvalidRequest},
	} {
		t.Run(tt.name, func(t *testing.T) {
			code, response := checkAs(t, app, "Admin", tt.body)
			if code != tt.code || response.ChatProblem.Code != tt.want {
				t.Fatalf("got %d %+v", code, response.ChatProblem)
			}
		})
	}
	// a provider that needs a key says so without a request
	code, response := checkAs(t, app, "Admin", `{"provider":"openai"}`)
	if code != http.StatusOK || response.ModelsProblem == nil || response.ModelsProblem.Message != "Enter the API key of OpenAI API in the plugin settings." {
		t.Fatalf("got %+v", response)
	}
}

func TestProviderCheckRunsOncePerProvider(t *testing.T) {
	release, listed := make(chan struct{}), make(chan struct{}, 1)
	fake := newFakeProvider(t, func(w http.ResponseWriter) {
		listed <- struct{}{}
		// a second check that is let through ends after a while, so that the test fails instead of waiting
		select {
		case <-release:
		case <-time.After(5 * time.Second):
		}
		io.WriteString(w, catalog)
	}, answer("OK"))
	app := providersApp(t, pluginSettings{}, nil)
	body := checkBody(t, contract.ProviderTestRequest{Provider: "custom", Model: modelID, Endpoint: text(fake.server.URL + "/v1")})
	first := make(chan int)
	go func() {
		code, _ := checkAs(t, app, "Admin", body, fake.server)
		first <- code
	}()
	<-listed
	code, response := checkAs(t, app, "Admin", body, fake.server)
	if code != http.StatusTooManyRequests || response.ChatProblem.Code != contract.CodeTooManyRequests {
		t.Fatalf("a second check of the same provider gave %d", code)
	}
	close(release)
	if <-first != http.StatusOK {
		t.Fatal("the first check failed")
	}
	if code, _ = checkAs(t, app, "Admin", body, fake.server); code != http.StatusOK {
		t.Fatal("the provider stayed busy after its check")
	}
}

func TestModelListShapesOfTheProviders(t *testing.T) {
	for _, tt := range []struct {
		id   string
		list string
		want []contract.Model
	}{
		// https://platform.claude.com/docs/en/api/models-list
		{"anthropic", `{"data":[{"type":"model","id":"claude-new","display_name":"Claude New","created_at":"2026-11-24T00:00:00Z","max_input_tokens":200000,"max_tokens":64000,"capabilities":{"thinking":{"supported":false},"image_input":{"supported":true},"async_tools":{"supported":false}}},{"type":"model","id":"claude-old","display_name":"Claude Old","created_at":"1970-01-01T00:00:00Z","max_input_tokens":null,"max_tokens":null,"capabilities":null}],"has_more":false,"first_id":"claude-new","last_id":"claude-old"}`,
			[]contract.Model{
				{ID: "claude-new", DisplayName: "Claude New", ContextTokens: 200000, Created: 1795478400, Chat: true, MaxOutputTokens: 64000, Reasoning: knownCapability(false), Images: knownCapability(true)},
				{ID: "claude-old", DisplayName: "Claude Old", Chat: true},
			}},
		// https://developers.openai.com/api/reference/resources/models/methods/list
		{"openai", `{"object":"list","data":[{"id":"gpt-5.2-mini","object":"model","created":1765000000,"owned_by":"openai"},{"id":"text-embedding-3-small","object":"model","created":1705948997,"owned_by":"system"},{"id":"gpt-4o-mini-tts","object":"model","created":1742403959,"owned_by":"system"},{"id":"omni-moderation-latest","object":"model","created":1731689265,"owned_by":"system"},{"id":"gpt-image-1","object":"model","created":1745517030,"owned_by":"system"},{"id":"whisper-1","object":"model","created":1677532384,"owned_by":"openai-internal"}]}`,
			[]contract.Model{
				{ID: "gpt-5.2-mini", Created: 1765000000, Chat: true},
				{ID: "text-embedding-3-small", Created: 1705948997},
				{ID: "gpt-4o-mini-tts", Created: 1742403959},
				{ID: "omni-moderation-latest", Created: 1731689265},
				{ID: "gpt-image-1", Created: 1745517030},
				{ID: "whisper-1", Created: 1677532384},
			}},
		// https://openrouter.ai/docs/api/api-reference/models/get-models
		{"openrouter", `{"data":[{"id":"vendor/chat-model","canonical_slug":"vendor/chat-model-2026","name":"Vendor: Chat Model","created":1692901234,"context_length":128000,"architecture":{"input_modalities":["text","image"],"output_modalities":["text"],"modality":"text+image->text","tokenizer":"GPT"},"supported_parameters":["temperature","tools","tool_choice","max_tokens"],"reasoning":{"default_enabled":false}},{"id":"vendor/no-tools","name":"Vendor: No Tools","created":1692901000,"context_length":null,"architecture":{"input_modalities":["text"],"output_modalities":["text"],"modality":"text->text"},"supported_parameters":["temperature","max_tokens"]},{"id":"vendor/embedder","name":"Vendor: Embedder","created":1692900000,"context_length":8192,"architecture":{"input_modalities":["text"],"output_modalities":["embeddings"],"modality":"text->embeddings"},"supported_parameters":[]},{"id":"vendor/painter","name":"Vendor: Painter","created":1692900500,"context_length":8192,"architecture":{"input_modalities":["text"],"output_modalities":["image"],"modality":"text->image"},"supported_parameters":["tools"]}],"links":{"next":null},"total_count":4}`,
			[]contract.Model{
				{ID: "vendor/chat-model", DisplayName: "Vendor: Chat Model", ContextTokens: 128000, Created: 1692901234, Chat: true, Tools: knownCapability(true), Reasoning: knownCapability(true), Images: knownCapability(true)},
				// the others cannot work as the assistant, so the list leaves them out
			}},
		// https://docs.ollama.com/api/openai-compatibility
		{"ollama-local", `{"object":"list","data":[{"id":"llama3.2:3b","object":"model","created":1733000000,"owned_by":"library"},{"id":"nomic-embed-text:latest","object":"model","created":1732000000,"owned_by":"library"}]}`,
			[]contract.Model{
				{ID: "llama3.2:3b", Created: 1733000000, Chat: true},
				{ID: "nomic-embed-text:latest", Created: 1732000000},
			}},
		// a value of another type leaves out that field and not the list
		{"custom", `{"data":[{"id":"odd","name":7,"display_name":["x"],"created":"yesterday","created_at":12,"architecture":"text","supported_parameters":"tools"}]}`,
			[]contract.Model{{ID: "odd", Chat: true}}},
	} {
		t.Run(tt.id, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(tt.list), answer("OK"))
			spec, _ := catalogSpec(tt.id)
			endpoint := newModelEndpoint(spec, providerSettings{Endpoint: fake.server.URL + "/v1"}, credentialFor(t, fake.server.URL, providerKey), providerTestTimeout)
			if spec.baseURL != "" {
				spec.baseURL = fake.server.URL + "/v1"
				endpoint = newModelEndpoint(spec, providerSettings{}, credentialFor(t, fake.server.URL, providerKey), providerTestTimeout)
			}
			read, problem := endpoint.listModels(t.Context(), catalogPolicy{}, nil)
			models := read.models
			for i := range tt.want {
				tt.want[i].Wire = string(spec.wire)
			}
			if problem != nil || !reflect.DeepEqual(models, tt.want) {
				t.Fatalf("got %+v %v", models, problem)
			}
		})
	}
}

func TestModelListOffersModelsThatCanChat(t *testing.T) {
	list := `{"data":[{"id":"fixture-model"},{"id":"text-embedding-3-small"},{"id":"whisper-1"}]}`
	for _, tt := range []struct {
		name     string
		settings providerSettings
		want     []string
	}{
		{"models that can chat", providerSettings{}, []string{"fixture-model"}},
		{"and the default model", providerSettings{DefaultModel: "whisper-1"}, []string{"fixture-model", "whisper-1"}},
		{"the allowlist by id", providerSettings{Models: []string{"text-embedding-3-small"}, DefaultModel: "text-embedding-3-small"}, []string{"text-embedding-3-small"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(list), answer("OK"))
			settings := tt.settings
			settings.Enabled, settings.Endpoint = true, fake.server.URL+"/v1"
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": settings}}, nil)
			_, body := call(t, app, http.MethodGet, "v1/models", nil)
			var models contract.ListResponse[contract.Model]
			if json.Unmarshal(body, &models) != nil {
				t.Fatal("no model list")
			}
			var ids []string
			for _, model := range models.Items {
				if !model.Chat || model.Incompatible {
					t.Errorf("%s should be a usable suggestion", model.ID)
				}
				ids = append(ids, model.ID)
			}
			if strings.Join(ids, ",") != strings.Join(tt.want, ",") {
				t.Fatalf("got %v", ids)
			}
		})
	}
}

func TestCompletionsAnswerLimit(t *testing.T) {
	fake := newFakeProvider(t, listOf(catalog), answer("OK"))
	pointProvider(t, "openrouter", fake.server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openrouter": {Enabled: true, DefaultModel: modelID}}},
		map[string]string{providerCredentialField + "openrouter": credentialFor(t, fake.server.URL, providerKey)})
	call(t, app, http.MethodPost, "v1/chat", []byte(`{"messages":[{"role":"user","content":"x"}],"max_tokens":300}`))
	call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	_, chats := fake.seen()
	var limited, open map[string]json.RawMessage
	if len(chats) != 2 || json.Unmarshal(chats[0], &limited) != nil || json.Unmarshal(chats[1], &open) != nil ||
		string(limited["max_tokens"]) != "300" || len(limited) != 4 || open["max_tokens"] != nil {
		t.Fatalf("got %s", chats)
	}
}

func TestBillingErrorOfTheMessagesStream(t *testing.T) {
	problem := streamError("billing_error")
	if problem.Message != "No credit left on the Claude API (Anthropic) account, or it reached its spending limit. Add credit or raise the limit in the billing settings of the account, then try again." {
		t.Fatalf("got %v", problem)
	}
}

func TestModelNamesAreScreenedAndBounded(t *testing.T) {
	for _, tt := range []struct {
		name, list string
		want       string
		problem    bool
	}{
		{"a name that holds the key", `{"data":[{"id":"m","name":"name ` + providerKey + `"}]}`, "", true},
		{"a name that is too long", `{"data":[{"id":"m","name":"` + strings.Repeat("n", maxDisplayNameLength+1) + `"}]}`, "", false},
		{"a name of the longest length", `{"data":[{"id":"m","name":"` + strings.Repeat("n", maxDisplayNameLength) + `"}]}`, strings.Repeat("n", maxDisplayNameLength), false},
		// a name that could look like that of another model
		{"a name with a bidi override", `{"data":[{"id":"m","name":"Fixture \u202eledom"}]}`, "", false},
		{"a name with a zero-width character", `{"data":[{"id":"m","name":"GPT\u200b 5"}]}`, "", false},
		{"a name with a control character", `{"data":[{"id":"m","name":"GPT\u0007 5"}]}`, "", false},
		{"an id with a format character", `{"data":[{"id":"gpt-\u202e5"},{"id":"m","name":"Plain"}]}`, "Plain", false},
		{"a name with a variation selector", `{"data":[{"id":"m","name":"GPT\ufe0f 5"}]}`, "", false},
		{"a name with a Hangul filler", `{"data":[{"id":"m","name":"GPT\u3164 5"}]}`, "", false},
		{"a name with a line separator", `{"data":[{"id":"m","name":"GPT\u2028 5"}]}`, "", false},
		{"an id with a paragraph separator", `{"data":[{"id":"gpt-\u20295"},{"id":"m","name":"Plain"}]}`, "Plain", false},
		{"an id with a Hangul filler", `{"data":[{"id":"gpt\uffa05"},{"id":"m","name":"Plain"}]}`, "Plain", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(tt.list), answer("OK"))
			spec, _ := catalogSpec("custom")
			endpoint := newModelEndpoint(spec, providerSettings{Endpoint: fake.server.URL + "/v1"}, credentialFor(t, fake.server.URL, providerKey), providerTestTimeout)
			read, problem := endpoint.listModels(t.Context(), catalogPolicy{}, nil)
			models := read.models
			if (problem != nil) != tt.problem || (!tt.problem && (len(models) != 1 || models[0].DisplayName != tt.want)) {
				t.Fatalf("got %+v %v", models, problem)
			}
		})
	}
}

func TestModelListIsBounded(t *testing.T) {
	// a catalog in another order than before, whose default model and another model come after the bound
	var list strings.Builder
	list.WriteString(`{"data":[`)
	for i := maxListedModels; i >= 0; i-- {
		fmt.Fprintf(&list, `{"id":"model-%d"},`, i)
	}
	list.WriteString(`{"id":"later-model"}]}`)
	fake := newFakeProvider(t, listOf(list.String()), answer("OK"))
	last := "model-0"
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: last},
	}}, nil)
	// the picker gets the first models of the list, and that the list is cut
	_, body := call(t, app, http.MethodGet, "v1/models", nil)
	var shown contract.ModelList
	if json.Unmarshal(body, &shown) != nil || len(shown.Items) != maxListedModels || !shown.Truncated ||
		slices.ContainsFunc(shown.Items, func(model contract.Model) bool { return model.ID == last }) {
		t.Fatalf("got %d models, truncated %v", len(shown.Items), shown.Truncated)
	}
	// the default after the bound is still offered, and so is a model that a turn names there
	_, body = call(t, app, http.MethodGet, "v1/providers", nil)
	var providers contract.ProvidersResponse
	if json.Unmarshal(body, &providers) != nil || !providers.Providers[0].Ready {
		t.Fatalf("the default after the bound counts as retired: %s", body)
	}
	for _, input := range []string{chatInput, `{"model":"later-model","messages":[{"role":"user","content":"x"}]}`} {
		status, output := call(t, app, http.MethodPost, "v1/chat", []byte(input))
		if turn := readTurn(t, output); status != http.StatusOK || !turn.done || turn.content != "OK" {
			t.Fatalf("%s was refused: %+v", input, turn.problem)
		}
	}
	// an allowed model after the bound is listed
	app = providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: last, Models: []string{"later-model"}},
	}}, nil)
	_, body = call(t, app, http.MethodGet, "v1/models", nil)
	if string(body) != `{"items":[{"id":"later-model","chat":true,"wire":"chat_completions"}]}`+"\n" {
		t.Fatalf("got %s", body)
	}
	// a list that fits is not marked as cut
	small := newFakeProvider(t, listOf(catalog), answer("OK"))
	app = providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": {Enabled: true, Endpoint: small.server.URL + "/v1"}}}, nil)
	_, body = call(t, app, http.MethodGet, "v1/models", nil)
	if string(body) != `{"items":[{"id":"fixture-model","contextTokens":32000,"chat":true,"wire":"chat_completions"},{"id":"second-model","chat":true,"wire":"chat_completions"}]}`+"\n" {
		t.Fatalf("got %s", body)
	}
	// and the check gives the administrator the same bound
	_, response := checkAs(t, providersApp(t, pluginSettings{}, nil), "Admin",
		checkBody(t, contract.ProviderTestRequest{Provider: "custom", Endpoint: text(fake.server.URL + "/v1"), Model: last}), fake.server)
	if len(response.Models) != maxListedModels || response.TestedModel != last || response.ChatProblem != nil {
		t.Fatalf("the check gave %d models, %+v", len(response.Models), response.ChatProblem)
	}
}

// The model list of OpenAI gives no kind of model. The ids below are those of
// https://developers.openai.com/api/docs/models/all as read on 2026-12-12, and gpt-5-search-api and
// gpt-6.3-astra-healthcare are of the list that the API gave the lab on that day (exchange opinion p1-089).
func TestOpenAIModelsThatAreNoGeneralChatModel(t *testing.T) {
	other := []string{
		"gpt-live-1.1", "gpt-realtime-2.1", "gpt-realtime-translate", "gpt-live-transcribe", "gpt-audio-1.5", "gpt-4o-mini-tts",
		"whisper-1", "gpt-image-1", "text-embedding-3-small", "omni-moderation-latest", "davinci-002", "babbage-002",
		"gpt-4o-search-preview", "gpt-5-search-api", "o3-deep-research",
		"computer-use-preview", "gpt-6.3-astra-healthcare",
	}
	chat := []string{
		"gpt-6.3-astra", "gpt-5.5", "gpt-5.5-2026-04-23", "gpt-5.4-mini", "gpt-oss-120b", "o3",
		"gpt-5.3-codex", "codex-mini-latest",
	}
	var data []string
	for _, id := range append(slices.Clone(other), chat...) {
		data = append(data, `{"id":"`+id+`","object":"model","created":1765000000,"owned_by":"openai"}`)
	}
	fake := newFakeProvider(t, listOf(`{"object":"list","data":[`+strings.Join(data, ",")+`]}`), answer("OK"))
	chats := func(id string) map[string]bool {
		spec, _ := catalogSpec(id)
		endpoint := newModelEndpoint(spec, providerSettings{Endpoint: fake.server.URL + "/v1"}, credentialFor(t, fake.server.URL, providerKey), providerTestTimeout)
		if spec.baseURL != "" {
			spec.baseURL = fake.server.URL + "/v1"
			endpoint = newModelEndpoint(spec, providerSettings{}, credentialFor(t, fake.server.URL, providerKey), providerTestTimeout)
		}
		read, problem := endpoint.listModels(t.Context(), catalogPolicy{}, nil)
		if problem != nil {
			t.Fatal(problem)
		}
		kinds := map[string]bool{}
		for _, model := range read.models {
			kinds[model.ID] = model.Chat
		}
		return kinds
	}
	openai := chats("openai")
	for _, id := range other {
		if openai[id] {
			t.Errorf("%s is offered as a chat model", id)
		}
	}
	for _, id := range chat {
		if !openai[id] {
			t.Errorf("%s is not offered as a chat model", id)
		}
	}
	// the patterns of OpenAI do not apply to the models of another server
	custom := chats("custom")
	for _, id := range []string{"gpt-live-1.1", "gpt-5-search-api", "gpt-5.3-codex", "o3-deep-research", "gpt-6.3-astra-healthcare"} {
		if !custom[id] {
			t.Errorf("%s of a custom server is not offered as a chat model", id)
		}
	}
}

type infoCapture struct {
	log.Logger
	messages [][]any
}

func (c *infoCapture) Info(message string, args ...any) {
	c.messages = append(c.messages, append([]any{message}, args...))
}

func TestProviderCheckIsLoggedWithoutKeyOrPath(t *testing.T) {
	previous := backend.Logger
	capture := &infoCapture{Logger: previous}
	backend.Logger = capture
	t.Cleanup(func() { backend.Logger = previous })
	fake := newFakeProvider(t, listOf(catalog), answer("OK"))
	body := checkBody(t, contract.ProviderTestRequest{Provider: "custom", Endpoint: text(fake.server.URL + "/fixture-path/v1"), Key: typedKey})
	checkAs(t, providersApp(t, pluginSettings{}, nil), "Admin", body, fake.server)
	want := [][]any{{"Model provider check", "org", int64(1), "user", "fixture-admin", "provider", "custom",
		"host", strings.TrimPrefix(fake.server.URL, "http://")}}
	if !reflect.DeepEqual(capture.messages, want) {
		t.Fatalf("got %v", capture.messages)
	}
}
