package plugin

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestOverflowLimit(t *testing.T) {
	for message, want := range map[string]int{
		"This model's maximum context length is 8192 tokens. However, you requested 9100 tokens (9000 in the messages, 100 in the completion).": 8192,
		"maximum context length is 128000 tokens":                                              128000,
		"prompt is too long: 200500 tokens > 200000 maximum":                                   200000,
		"prompt is too long: 16384 tokens > 16384 maximum":                                     0,
		"prompt is too long: 16000 tokens > 16384 maximum":                                     0,
		"maximum context length is 16384 tokens. You requested 16384 tokens.":                  0,
		"maximum context length is 16384 tokens. However, you requested 8000 tokens.":          0,
		"maximum context length is 16384 tokens. Your messages resulted in 12000 tokens.":      0,
		"maximum context length is 16384 tokens. Your messages resulted in 17000 tokens.":      16384,
		"maximum context length is 16384 tokens. You requested 9999999999999999999999 tokens.": 0,
		"model_context_window_exceeded":                                                        0,
		"requested 132000 tokens":                                                              0,
		"maximum context length is 0 tokens":                                                   0,
		"maximum context length is -10 tokens":                                                 0,
		"maximum context length is 12,345 tokens":                                              0,
		"maximum context length is 1e6 tokens":                                                 0,
		"maximum context length is 1.5 tokens":                                                 0,
		"maximum context length is 10000001 tokens":                                            0,
		"maximum context length is 99999999999999999999 tokens":                                0,
		"maximum context length is 1\u200b23 tokens":                                           0,
		"maximum context length is 0123 tokens":                                                0,
		"quoted maximum context length is 128000 tokens":                                       0,
		"maximum context length is 123 tokens per minute":                                      0,

		"This endpoint's maximum context length is 32768 tokens.":           32768,
		"Quoted: This endpoint's maximum context length is 32768 tokens.":   0,
		"This endpoint's maximum context length is 32768 tokens per minute": 0,
	} {
		if got := overflowLimit(message); got != want {
			t.Errorf("%q got %d want %d", message, got, want)
		}
	}
}

func TestContextLimitNeedsAnUnchangedMessage(t *testing.T) {
	m := &modelEndpoint{key: "sk-" + strings.Repeat("q", 28)}
	if got := m.parseFailure([]byte(`{"error":"maximum context length is 128000 tokens"}`)); got.contextLimit != 128000 {
		t.Fatalf("bare limit: %+v", got)
	}
	tail := "maximum context length is 128000 tokens. However, you requested 129000 tokens with " + m.key
	if overflowLimit(tail) != 128000 || m.parseFailure([]byte(fmt.Sprintf(`{"error":{"message":%q}}`, tail))).contextLimit != 0 {
		t.Fatal("learned from a screened message")
	}
	failure := m.parseFailure([]byte(`{"error":{"message":"maximum context length is 1\u200b23 tokens"}}`))
	if failure.contextLimit != 0 {
		t.Fatal("normalized a malformed limit")
	}
}

func TestContextOverflowReachesChatAndCachedCatalog(t *testing.T) {
	fake := newFakeProvider(t, listOf(catalog), status(http.StatusBadRequest, `{"error":{"code":"context_length_exceeded","message":"This model's maximum context length is 8192 tokens."}}`))
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: modelID}}}, nil)
	code, body := call(t, app, http.MethodPost, "v1/chat", []byte(`{"provider":"custom","messages":[{"role":"user","content":"test"}]}`))
	var failure contract.ErrorResponse
	if code == http.StatusOK || json.Unmarshal(body, &failure) != nil || failure.Error.ContextTokens != 8192 {
		t.Fatalf("missing chat limit %d %s", code, body)
	}
	code, body = call(t, app, http.MethodGet, "v1/models?provider=custom", nil)
	var list struct{ Items []contract.Model }
	if code != http.StatusOK || json.Unmarshal(body, &list) != nil || len(list.Items) == 0 || list.Items[0].ReportedTokens != 8192 || list.Items[0].ContextExpiresAt == 0 {
		t.Fatalf("missing learned limit %s", body)
	}
}

func TestFixedPromptHint(t *testing.T) {
	for raw, want := range map[string]int{
		"0": 0, "1": 1, "10000000": 10000000, "10000001": 0, "-1": 0, "9000.5": 0, "999999999999999999999": 0, `"9000"`: 0, "false": 0, "null": 0, "[]": 0, "{}": 0,
	} {
		var request contract.ChatRequest
		body := strings.NewReader(`{"messages":[{"role":"user","content":"test"}],"fixedPromptTokens":` + raw + "}")
		if err := contract.DecodeRequest(body, chatBodyLimit, &request); err != nil || int(request.FixedPromptTokens) != want {
			t.Errorf("%s: got %d, %v", raw, request.FixedPromptTokens, err)
		}
	}
}

func TestVLLMOverflowAndPayloadTooLarge(t *testing.T) {
	const message = "This endpoint's maximum context length is 16384 tokens. However, you requested 20000 tokens (19000 in the messages, 1000 in the completion)."
	for _, tc := range []struct {
		status  int
		message string
		want    int
	}{
		{http.StatusBadRequest, message, 16384},
		{http.StatusRequestEntityTooLarge, message, 16384},
		{http.StatusRequestEntityTooLarge, "Request body exceeds server limit.", 0},
	} {
		fake := newFakeProvider(t, listOf(`{"data":[{"id":"fixture-model"}]}`), status(tc.status, fmt.Sprintf(`{"error":{"message":%q}}`, tc.message)))
		app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: modelID}}}, nil)
		endpoint := app.providers.enabled[0]
		if endpoint.contextTokens != 32768 {
			t.Fatalf("wrong fallback %d", endpoint.contextTokens)
		}
		body := jsonBytes(t, map[string]any{"provider": "custom", "fixedPromptTokens": 1200, "messages": []map[string]string{{"role": "system", "content": strings.Repeat("s", 3600)}, {"role": "user", "content": strings.Repeat("x", 53400)}}})
		code, data := call(t, app, http.MethodPost, "v1/chat", body)
		var result contract.ErrorResponse
		if code != http.StatusBadGateway || json.Unmarshal(data, &result) != nil || result.Error.Code != contract.CodeUpstreamError || result.Error.ContextTokens != tc.want || endpoint.contextLimits[modelID].tokens != tc.want {
			t.Fatalf("upstream %d: got %d %s", tc.status, code, data)
		}
		if tc.want == 0 && !strings.Contains(result.Error.Message, "status 413") {
			t.Fatalf("lost generic 413: %s", data)
		}
	}
}

func TestFixedPromptRejectsLowReports(t *testing.T) {
	for _, limit := range []int{1, 8192} {
		fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, body []byte) {
			if strings.Contains(string(body), "fixedPromptTokens") {
				t.Error("sent local estimate upstream")
			}
			status(http.StatusBadRequest, fmt.Sprintf(`{"error":{"message":"maximum context length is %d tokens"}}`, limit))(w, body)
		})
		app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: modelID}}}, nil)
		code, body := call(t, app, http.MethodPost, "v1/chat", []byte(`{"provider":"custom","fixedPromptTokens":8193,"messages":[{"role":"user","content":"test"}]}`))
		var failure contract.ErrorResponse
		if code == http.StatusOK || json.Unmarshal(body, &failure) != nil || failure.Error.Code != contract.CodeUpstreamError || failure.Error.ContextTokens != 0 || len(app.providers.enabled[0].contextLimits) != 0 {
			t.Fatalf("unexpected rejection %d %s", code, body)
		}
	}
}

func TestReportedLimitBoundsAndExpiry(t *testing.T) {
	now := time.Now()
	m := &modelEndpoint{now: func() time.Time { return now }}
	for _, tc := range [][2]int{{1, 0}, {8191, 0}, {8192, 8193}} {
		if m.contextOverflow("one", tc[0], tc[1]) != nil || len(m.contextLimits) > 0 {
			t.Fatalf("accepted %v", tc)
		}
	}
	models := []contract.Model{{ID: "one", ContextTokens: 50000}}
	m.contextOverflow("one", 8192, 8192)
	now = now.Add(time.Hour - time.Millisecond)
	if got := m.withCachedCapabilities(models)[0]; got.ReportedTokens != 8192 || got.ContextExpiresAt != now.UnixMilli()+1 {
		t.Fatalf("early expiry %+v", got)
	}
	now = now.Add(time.Millisecond)
	if got := m.withCachedCapabilities(models)[0]; got.ReportedTokens != 0 || got.ContextTokens != 50000 || len(m.contextLimits) != 0 {
		t.Fatalf("stale limit %+v", got)
	}
}

func TestStatusIncludesSettingsVersion(t *testing.T) {
	updated := time.Date(2026, 12, 12, 1, 2, 3, 123, time.UTC)
	instance, err := NewApp(t.Context(), backend.AppInstanceSettings{Updated: updated})
	if err != nil {
		t.Fatal(err)
	}
	app := instance.(*App)
	defer app.Dispose()
	code, body := call(t, app, http.MethodGet, "v1/status", nil)
	var result contract.Status
	if code != http.StatusOK || json.Unmarshal(body, &result) != nil || result.SettingsUpdated != updated.Format(time.RFC3339Nano) {
		t.Fatalf("missing settings version %d %s", code, body)
	}
}

func TestContextSettingsMigration(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"contextTokens":32768}`: false,
		`{"contextTokens":65536}`: true,
		`{"providers":{"custom":{"enabled":true,"contextTokens":32768}}}`:                          false,
		`{"providers":{"custom":{"enabled":true,"contextTokens":32768,"contextConfigured":true}}}`: true,
	} {
		set := newProviderSet(backend.AppInstanceSettings{JSONData: json.RawMessage(raw)})
		defer set.dispose()
		if got := set.enabled[0].contextConfigured; got != want {
			t.Errorf("%s configured=%v", raw, got)
		}
	}
}

func TestContextOverflowScopeAndBound(t *testing.T) {
	m := &modelEndpoint{now: time.Now}
	other := &modelEndpoint{now: time.Now}
	original := []contract.Model{{ID: "one", ContextTokens: 100}, {ID: "two"}}
	m.contextOverflow("one", 8192, 8192)
	got := m.withCachedCapabilities(original)
	if got[0].ReportedTokens != 8192 || got[1].ReportedTokens != 0 || other.withCachedCapabilities(original)[0].ReportedTokens != 0 {
		t.Fatalf("wrong scope %+v", got)
	}
	for i := range 2 * maxContextLimits {
		m.contextOverflow(fmt.Sprint(i), 12000, 0)
	}
	if len(m.contextLimits) != maxContextLimits || m.contextLimits[fmt.Sprint(2*maxContextLimits-1)].tokens != 12000 {
		t.Fatal("cache failed to retain the latest limit within the bound")
	}
}

func TestContextOverflowInStreams(t *testing.T) {
	for _, tc := range []struct {
		wire  providerWire
		frame string
	}{
		{wireResponses, `{"type":"error","code":"context_length_exceeded","message":"maximum context length is 8192 tokens"}`},
		{wireCompletions, `{"error":{"message":"maximum context length is 8192 tokens"}}`},
		{wireResponses, `{"type":"response.failed","response":{"error":{"code":"context_length_exceeded","message":"maximum context length is 8192 tokens"}}}`},
		{wireMessages, `{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 9000 tokens > 8192 maximum"}}`},
	} {
		wire, frame := tc.wire, tc.frame
		m := &modelEndpoint{now: time.Now, spec: providerSpec{wire: wire}}
		rejected := m.chatStream(strings.NewReader("data: "+frame+"\n\n"), contract.ChatRequest{Model: "one", FixedPromptTokens: 8193})
		event, failure := rejected()
		if (failure == nil && event.Type != contract.EventError) || len(m.contextLimits) != 0 {
			t.Fatalf("%s accepted a limit below the fixed prompt size", wire)
		}
		next := m.chatStream(strings.NewReader("data: "+frame+"\n\n"), contract.ChatRequest{Model: "one"})
		_, err := next()
		problem, ok := err.(*contract.Error)
		if !ok || problem.ContextTokens != 8192 || m.contextLimits["one"].tokens != 8192 {
			t.Errorf("%s did not propagate the limit: %v", wire, err)
		}
	}
}
