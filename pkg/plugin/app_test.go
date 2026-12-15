package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const (
	modelID     = "fixture-model"
	chatInput   = `{"messages":[{"role":"user","content":"fixture"}]}`
	catalog     = `{"data":[{"id":"fixture-model","context_length":32000},{"id":"second-model"}]}`
	textChunk   = "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n"
	finishChunk = "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n\n"
	done        = "data: [DONE]\n\n"
)

func appWith(t *testing.T, settings modelSettings, credential modelCredential) *App {
	t.Helper()
	appSettings := backend.AppInstanceSettings{
		JSONData:                jsonBytes(t, settings),
		DecryptedSecureJSONData: map[string]string{legacyModelField: string(jsonBytes(t, credential))},
	}
	instance, err := NewApp(t.Context(), appSettings)
	if err != nil {
		t.Fatal(err)
	}
	app := instance.(*App)
	t.Cleanup(app.Dispose)
	return app
}

func jsonBytes(t *testing.T, value any) []byte {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func sendResource(ctx context.Context, app *App, method, path string, body []byte, sender backend.CallResourceResponseSenderFunc) error {
	return app.CallResource(ctx, resourceRequest(method, path, body), sender)
}

func resourceRequest(method, path string, body []byte) *backend.CallResourceRequest {
	return &backend.CallResourceRequest{
		PluginContext: backend.PluginContext{PluginVersion: "0.1.0", User: &backend.User{Login: "fixture-user"}},
		Path:          path, Method: method, Body: body,
		Headers: map[string][]string{
			"Authorization": {"Bearer " + "fixture-grafana-auth"},
			"X-Grafana-Id":  {"fixture-grafana-identity"},
			"Cookie":        {"session=fixture"},
		},
	}
}

func call(t *testing.T, app *App, method, path string, body []byte) (int, []byte) {
	t.Helper()
	// the race detector instruments the full 16 MiB boundary fixtures.
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	var status int
	var output []byte
	err := sendResource(ctx, app, method, path, body, func(r *backend.CallResourceResponse) error {
		if status == 0 {
			status = r.Status
		}
		output = append(output, r.Body...)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return status, output
}

func requireError(t *testing.T, status int, body []byte, want *contract.Error) {
	t.Helper()
	wantStatus, wantEnvelope := contract.ToErrorResponse(want)
	if status != wantStatus || !bytes.Equal(bytes.TrimSpace(body), jsonBytes(t, wantEnvelope)) {
		t.Fatalf("unexpected error response: status %d, expected %d and code %s", status, wantStatus, want.Code)
	}
}

func TestUnconfiguredStatusAndHealth(t *testing.T) {
	instance, err := NewApp(t.Context(), backend.AppInstanceSettings{})
	if err != nil {
		t.Fatal(err)
	}
	app := instance.(*App)
	t.Cleanup(app.Dispose)
	status, body := call(t, app, http.MethodGet, "v1/status", nil)
	fixture, err := os.ReadFile("../../src/config/testdata/status-unconfigured.json")
	if err != nil {
		t.Fatal(err)
	}
	var expected, actual contract.Status
	if json.Unmarshal(fixture, &expected) != nil || json.Unmarshal(body, &actual) != nil {
		t.Fatal("invalid status JSON")
	}
	// the browser fixture predates the optional storage fields.
	expected.Storage.Kind, expected.Storage.Volatile = "memory", true
	if status != http.StatusOK || !reflect.DeepEqual(actual, expected) {
		t.Fatal("unconfigured status differs from the browser parser fixture")
	}
	health, err := app.CheckHealth(t.Context(), nil)
	if err != nil || health.Status != backend.HealthStatusError || health.Message != expected.Model.Problem.Message {
		t.Fatal("health did not give the same configuration problem")
	}
}

func TestModelCredentialBindingAndOutboundHeaders(t *testing.T) {
	key := "fixture-model-key-" + fmt.Sprint(os.Getpid())
	for _, tt := range []struct {
		name, basePath   string
		credentialOrigin func(string) string
		wantAuth         bool
	}{
		{name: "path change", basePath: "/new/v1", credentialOrigin: func(origin string) string { return origin }, wantAuth: true},
		{name: "changed port", basePath: "/prefix/v1", credentialOrigin: func(string) string { return "http://127.0.0.1:1" }},
		{name: "changed scheme", basePath: "/prefix/v1", credentialOrigin: func(origin string) string { return strings.Replace(origin, "http:", "https:", 1) }},
		{name: "changed host", basePath: "/prefix/v1", credentialOrigin: func(origin string) string { return strings.Replace(origin, "127.0.0.1", "127.0.0.2", 1) }},
		{name: "unbound key", basePath: "/v1", credentialOrigin: func(string) string { return "" }},
		{name: "keyless", basePath: "/v1"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != tt.basePath+"/models" || r.Method != http.MethodGet {
					t.Error("wrong discovery path or method")
				}
				want := ""
				if tt.wantAuth {
					want = "Bearer " + key
				}
				if r.Header.Get("Authorization") != want || r.Header.Get("X-Grafana-Id") != "" || r.Header.Get("Cookie") != "" {
					t.Error("wrong outbound credential or unexpected Grafana identity")
				}
				io.WriteString(w, catalog)
			}))
			defer server.Close()
			var credential modelCredential
			if tt.credentialOrigin != nil {
				credential = modelCredential{Origin: tt.credentialOrigin(server.URL), Key: key}
			}
			endpoint := server.URL + tt.basePath
			app := appWith(t, modelSettings{Endpoint: endpoint, DefaultModel: modelID}, credential)
			status, body := call(t, app, http.MethodGet, "v1/status", nil)
			var state contract.Status
			if status != http.StatusOK || json.Unmarshal(body, &state) != nil || !state.Model.Ready ||
				state.Model.DefaultModel != modelID || state.Model.KeySet != tt.wantAuth ||
				bytes.Contains(body, []byte(key)) || bytes.Contains(body, []byte(endpoint)) {
				t.Fatal("unexpected status or leaked settings")
			}
			status, body = call(t, app, http.MethodGet, "v1/models", nil)
			var models contract.ListResponse[contract.Model]
			if status != http.StatusOK || json.Unmarshal(body, &models) != nil || len(models.Items) != 2 ||
				models.Items[0] != (contract.Model{ID: modelID, ContextTokens: 32000, Chat: true, Wire: "chat_completions"}) {
				t.Fatal("unexpected model response")
			}
			health, err := app.CheckHealth(t.Context(), nil)
			if err != nil || health.Status != backend.HealthStatusOk {
				t.Fatal("health check did not verify available models")
			}
		})
	}
}

func TestModelDiscoveryErrorsAreSanitized(t *testing.T) {
	key := fmt.Sprintf("fixture-model-key-%d", os.Getpid())
	var redirectHits atomic.Int64
	redirect := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { redirectHits.Add(1) }))
	defer redirect.Close()
	for _, tt := range []struct {
		name   string
		handle http.HandlerFunc
		code   contract.ErrorCode
	}{
		{"upstream 401", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			io.WriteString(w, key)
		}, contract.CodeUpstreamAuthFailed},
		{"upstream 429", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusTooManyRequests)
		}, contract.CodeUpstreamError},
		{"redirect", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, redirect.URL, 307) }, contract.CodeUpstreamError},
		{"non-JSON", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, key) }, contract.CodeUpstreamError},
		{"echoed key in model id", func(w http.ResponseWriter, _ *http.Request) {
			json.NewEncoder(w).Encode(map[string]any{"data": []contract.Model{{ID: key}}})
		}, contract.CodeUpstreamError},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server := httptest.NewServer(tt.handle)
			defer server.Close()
			app := appWith(t, modelSettings{Endpoint: server.URL}, modelCredential{Origin: server.URL, Key: key})
			status, body := call(t, app, http.MethodGet, "v1/models", nil)
			wantStatus, _ := contract.ToErrorResponse(&contract.Error{Code: tt.code})
			var reply contract.ErrorResponse
			if status != wantStatus || json.Unmarshal(body, &reply) != nil || reply.Error.Code != tt.code ||
				reply.Error.Message == "" || bytes.Contains(body, []byte(key)) {
				t.Fatal("upstream error was not safely translated")
			}
			health, err := app.CheckHealth(t.Context(), nil)
			if err != nil || health.Status != backend.HealthStatusError || health.Message != reply.Error.Message {
				t.Fatal("health check did not surface the safe failure cause")
			}
		})
	}
	if redirectHits.Load() != 0 {
		t.Fatal("a redirect was followed")
	}
}

func TestModelPrivateCAAndOperatorPolicy(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, catalog) }))
	defer server.Close()
	app := appWith(t, modelSettings{Endpoint: server.URL}, modelCredential{})
	status, body := call(t, app, http.MethodGet, "v1/models", nil)
	requireError(t, status, body, &contract.Error{Code: contract.CodeUpstreamUnreachable, Message: "The model endpoint's TLS certificate could not be verified."})
	certificate := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", server.URL)
	app = appWith(t, modelSettings{Endpoint: server.URL + "/v1", CAPEM: string(certificate)}, modelCredential{})
	status, _ = call(t, app, http.MethodGet, "v1/models", nil)
	if status != http.StatusOK {
		t.Fatal("discovery with the configured private CA failed")
	}
	u, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	u.Scheme = "http"
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", u.String())
	app = appWith(t, modelSettings{Endpoint: server.URL}, modelCredential{})
	status, body = call(t, app, http.MethodGet, "v1/models", nil)
	requireError(t, status, body, &contract.Error{Code: contract.CodeDestinationDenied, Message: "The model destination is denied by the outbound policy."})
}

func chatUpstream(t *testing.T, serveChat http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/prefix/v1/models":
			io.WriteString(w, catalog)
		case "/prefix/v1/chat/completions":
			w.Header().Set("Content-Type", "text/event-stream")
			serveChat(w, r)
		default:
			t.Error("unrecognized upstream URL")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func TestChatModelRestriction(t *testing.T) {
	var calls atomic.Int64
	server := chatUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var request struct {
			Model  string
			Stream bool
		}
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&request) != nil || request.Model != modelID ||
			!request.Stream || r.Header.Get("X-Grafana-Id") != "" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected upstream request")
		}
		io.WriteString(w, done)
	})
	settings := modelSettings{Endpoint: server.URL + "/prefix/v1"}
	for _, tt := range []struct {
		defaultID, requested string
		status               int
	}{
		{"", "", http.StatusForbidden},
		{"", "unadvertised", http.StatusForbidden},
		{"unadvertised", "", http.StatusForbidden},
		{modelID, "", http.StatusOK},
		{"", modelID, http.StatusOK},
	} {
		settings.DefaultModel = tt.defaultID
		app := appWith(t, settings, modelCredential{})
		input := chatInput[:len(chatInput)-1] + `,"model":"` + tt.requested + `"}`
		status, body := call(t, app, http.MethodPost, "v1/chat", []byte(input))
		if status != tt.status {
			t.Fatalf("got %d, want %d", status, tt.status)
		}
		switch {
		case tt.status == http.StatusOK:
		case tt.defaultID != "":
			requireError(t, status, body, &contract.Error{
				Code: contract.CodeModelNotAllowed,
				Message: "The model server does not offer the model \"unadvertised\". " +
					"An administrator can choose another one in the settings of this plugin.",
			})
		default:
			requireError(t, status, body, &contract.Error{Code: contract.CodeModelNotAllowed, Message: "Select a model advertised by the configured endpoint.", Field: "model"})
		}
	}
	if calls.Load() != 2 {
		t.Fatal("unadvertised models were forwarded")
	}
}

func TestMissingModelIsNamed(t *testing.T) {
	const gone = "The model server does not offer the model \"fixture-model\" any more. " +
		"An administrator can choose another one in the settings of this plugin."
	for _, tt := range []struct {
		status int
		want   contract.Error
	}{
		{http.StatusNotFound, contract.Error{Code: contract.CodeModelNotAllowed, Message: gone}},
		{http.StatusGone, contract.Error{Code: contract.CodeModelNotAllowed, Message: gone}},
		{http.StatusInternalServerError, contract.Error{Code: contract.CodeUpstreamError, Message: "The model server answered with an error (status 500)."}},
	} {
		server := chatUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tt.status)
			io.WriteString(w, "fixture-model was retired: private text of the server")
		})
		app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{})
		status, body := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
		requireError(t, status, body, &tt.want)
	}
}

func TestStatusNamesAModelThatIsNotListed(t *testing.T) {
	key := fmt.Sprintf("fixture-model-key-%d", os.Getpid())
	server := chatUpstream(t, nil)
	for _, tt := range []struct{ configured, want string }{
		{"retired-model", "The model server does not offer the model \"retired-model\". An administrator can choose another one in the settings of this plugin."},
		{"model-" + key, "Select a model advertised by the configured endpoint."},
	} {
		app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: tt.configured},
			modelCredential{Origin: server.URL, Key: key})
		_, body := call(t, app, http.MethodGet, "v1/status", nil)
		var state contract.Status
		if json.Unmarshal(body, &state) != nil || state.Model.Ready || state.Model.Problem == nil ||
			state.Model.Problem.Code != contract.CodeModelNotAllowed || state.Model.Problem.Message != tt.want {
			t.Fatal("the status did not explain the missing model")
		}
	}
}

func TestMissingModelListIsNotAMissingModel(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	for _, model := range []string{"", modelID} {
		app := appWith(t, modelSettings{Endpoint: server.URL, DefaultModel: model}, modelCredential{})
		// the second turn uses the cached discovery result
		for range 2 {
			status, body := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			requireError(t, status, body, errUpstreamMissing)
		}
	}
}

func TestSingleAdvertisedModelIsTheDefault(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/models" {
			io.WriteString(w, `{"data":[{"id":"fixture-model"}]}`)
			return
		}
		var request contract.ChatRequest
		if r.URL.Path != "/chat/completions" || json.NewDecoder(r.Body).Decode(&request) != nil || request.Model != modelID {
			t.Error("the only advertised model was not selected")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, done)
	}))
	defer server.Close()
	app := appWith(t, modelSettings{Endpoint: server.URL}, modelCredential{})
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	if status != http.StatusOK || string(output) != done {
		t.Fatal("chat failed with the only advertised model")
	}
}

func TestChatRequestBoundaries(t *testing.T) {
	var calls atomic.Int64
	server := chatUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		length, err := io.Copy(io.Discard, r.Body)
		if err != nil || length != chatBodyLimit {
			t.Errorf("outbound body was %d bytes, want %d", length, chatBodyLimit)
		}
		io.WriteString(w, done)
	})
	app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{})
	start, end := `{"messages":[{"role":"user","content":"`, `"}]}`
	added := len(`,"model":"` + modelID + `","stream":true`)
	exact := start + strings.Repeat("a", chatBodyLimit-len(start)-len(end)-added) + end
	for _, tt := range []struct {
		name, body string
		wantStatus int
	}{
		{"inbound exact", exact + strings.Repeat(" ", added), http.StatusOK},
		{"inbound over", exact + strings.Repeat(" ", added+1), http.StatusRequestEntityTooLarge},
		{"outbound exact", exact, http.StatusOK},
		{"outbound over", exact[:len(exact)-len(end)] + "a" + end, http.StatusRequestEntityTooLarge},
	} {
		t.Run(tt.name, func(t *testing.T) {
			status, _ := call(t, app, http.MethodPost, "v1/chat", []byte(tt.body))
			if status != tt.wantStatus {
				t.Fatalf("got status %d, want %d", status, tt.wantStatus)
			}
		})
	}
	if calls.Load() != 2 {
		t.Fatal("an oversized body reached the model")
	}
}

func TestChatFlushAndCancellation(t *testing.T) {
	key := fmt.Sprintf("fixture-model-key-%d", os.Getpid())
	priorLogger := log.DefaultLogger
	logger := &responseLogger{Logger: log.NewNullLogger(), key: key}
	log.DefaultLogger = logger
	t.Cleanup(func() { log.DefaultLogger = priorLogger })
	for _, sendFailure := range []bool{false, true} {
		t.Run(fmt.Sprint("send failure ", sendFailure), func(t *testing.T) {
			first := make(chan struct{})
			upstreamClosed := make(chan struct{})
			server := chatUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				defer close(upstreamClosed)
				io.WriteString(w, textChunk[:11])
				w.(http.Flusher).Flush()
				io.WriteString(w, textChunk[11:])
				w.(http.Flusher).Flush()
				select {
				case <-first:
				case <-r.Context().Done():
					return
				}
				<-r.Context().Done()
			})
			app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID},
				modelCredential{Origin: server.URL, Key: key})
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			count := 0
			err := sendResource(ctx, app, http.MethodPost, "v1/chat", []byte(chatInput), func(res *backend.CallResourceResponse) error {
				count++
				if count == 1 {
					close(first)
				}
				contentType := http.Header(res.Headers).Get("Content-Type")
				if res.Status != http.StatusOK || contentType != "text/event-stream" || !bytes.Contains(res.Body, []byte("hello")) {
					t.Error("first response was not a complete flushed SSE chunk")
				}
				if sendFailure {
					return fmt.Errorf("fixture write failure: %s", key)
				}
				cancel()
				return nil
			})
			if count != 1 || (err != nil) != sendFailure || ctx.Err() == context.DeadlineExceeded {
				t.Fatal("the first event did not flush or cancellation did not stop the stream")
			}
			if logger.leaked || (err != nil && strings.Contains(err.Error(), key)) {
				t.Fatal("a resource send failure exposed the configured model key")
			}
			select {
			case <-upstreamClosed:
			case <-time.After(time.Second):
				t.Fatal("upstream was left open")
			}
		})
	}
}

type responseLogger struct {
	log.Logger
	key    string
	leaked bool
}

func (l *responseLogger) Error(message string, args ...any) {
	l.leaked = l.leaked || strings.Contains(message, l.key) || strings.Contains(fmt.Sprint(args...), l.key)
}

func TestChatTerminalEvents(t *testing.T) {
	key := fmt.Sprintf("fixture-model-key-%d", os.Getpid())
	partialCall := "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"function\":{\"name\":\"read_data\",\"arguments\":\"{\"}}]}}]}\n\n"
	upstreamError := fmt.Sprintf("data: {\"error\":{\"code\":\"forbidden\",\"message\":%q}}\n\n", key)
	echoedKey := fmt.Sprintf("data: {\"choices\":[{\"delta\":{\"content\":%q}}]}\n\n", key)
	tests := []struct {
		name, input string
		want        []contract.StreamEventType
		message     string
	}{
		{"done", textChunk + done, []contract.StreamEventType{contract.EventChunk, contract.EventDone}, ""},
		{"finish then EOF", textChunk + finishChunk, []contract.StreamEventType{contract.EventChunk, contract.EventChunk}, ""},
		{"truncated tool call", partialCall, []contract.StreamEventType{contract.EventChunk, contract.EventError}, "The model stream ended before the turn completed."},
		{"malformed", partialCall + "data: {\n\n" + done, []contract.StreamEventType{contract.EventChunk, contract.EventError}, "The model endpoint returned a malformed stream event."},
		{"upstream error", textChunk + upstreamError + done, []contract.StreamEventType{contract.EventChunk, contract.EventError}, "The model endpoint reported an error during the turn."},
		{"echoed key", echoedKey + done, []contract.StreamEventType{contract.EventError}, "The model endpoint could not complete the request."},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server := chatUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer "+key {
					t.Error("the model credential was missing")
				}
				io.WriteString(w, tt.input)
			})
			app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{Origin: server.URL, Key: key})
			status, body := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			if status != http.StatusOK || bytes.Contains(body, []byte(key)) {
				t.Fatal("unexpected HTTP status or credential disclosure")
			}
			decoder := contract.NewStreamDecoder(bytes.NewReader(body))
			for _, want := range tt.want {
				got, err := decoder.Next()
				if err != nil || got.Type != want {
					t.Fatalf("got %s, %v, want %s", got.Type, err, want)
				}
				if want == contract.EventError && (got.Error.Code != contract.CodeUpstreamError || got.Error.Message != tt.message) {
					t.Fatal("terminal error did not use the plugin's code and message")
				}
			}
			if _, err := decoder.Next(); !errors.Is(err, io.EOF) || (tt.message != "" && bytes.Contains(body, []byte(done))) {
				t.Fatal("unexpected events after stream termination")
			}
		})
	}
}

func TestChatNormalizedOverflowStopsUpstream(t *testing.T) {
	var fixture struct{ Terminal string }
	body, err := os.ReadFile("../../testdata/contract/stream-encode.json")
	if err != nil || json.Unmarshal(body, &fixture) != nil {
		t.Fatal("could not load the contract's stream encoding fixture")
	}
	// the tool call of the fixture would go out in a frame of its own, so here the content alone grows past the limit:
	// each U+2028 takes 3 bytes upstream and 6 bytes encoded
	overflow := "data: {\"choices\":[{\"delta\":{\"content\":\"" + strings.Repeat("\u2028", contract.MaxStreamEventSize/4) + "\"}}]}\n\n"
	for _, prefix := range []string{"", textChunk} {
		t.Run(fmt.Sprint("previous chunk ", prefix != ""), func(t *testing.T) {
			stopped := make(chan struct{})
			server := chatUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				io.WriteString(w, prefix+overflow)
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(stopped)
			})
			app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID}, modelCredential{})
			status, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			if status != http.StatusOK || !bytes.HasSuffix(output, []byte(fixture.Terminal)) || bytes.Contains(output, []byte(done)) {
				t.Fatal("the encoder's bounded error did not terminate the stream")
			}
			select {
			case <-stopped:
			case <-time.After(time.Second):
				t.Fatal("overflow did not stop reading upstream")
			}
		})
	}
}

func TestChatDeadlineWhileStreaming(t *testing.T) {
	server := chatUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, textChunk)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	app := appWith(t, modelSettings{Endpoint: server.URL + "/prefix/v1", DefaultModel: modelID, TimeoutSeconds: 1}, modelCredential{})
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	d := contract.NewStreamDecoder(bytes.NewReader(output))
	chunk, chunkErr := d.Next()
	event, err := d.Next()
	if status != http.StatusOK || chunkErr != nil || chunk.Type != contract.EventChunk || err != nil ||
		event.Type != contract.EventError || event.Error.Code != contract.CodeUpstreamTimeout || bytes.Contains(output, []byte(done)) {
		t.Fatal("the configured deadline did not terminate the streaming response")
	}
}
