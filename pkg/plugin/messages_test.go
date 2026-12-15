package plugin

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

var updateGolden = flag.Bool("update", false, "write the golden files of the tests")

const (
	messagesModel = "claude-fixture"
	messagesKey   = "fixture-anthropic-key-0123456789"
)

func text(value string) *string { return &value }

// pointProvider sends the requests of a provider with a fixed URL to a local server for the test.
func pointProvider(t *testing.T, id, baseURL string) {
	t.Helper()
	for i := range providerCatalog {
		if providerCatalog[i].id == id {
			original := providerCatalog[i].baseURL
			providerCatalog[i].baseURL = baseURL
			t.Cleanup(func() { providerCatalog[i].baseURL = original })
			return
		}
	}
	t.Fatalf("no provider %s", id)
}

func providersApp(t *testing.T, settings pluginSettings, secure map[string]string) *App {
	t.Helper()
	instance, err := NewApp(t.Context(), backend.AppInstanceSettings{JSONData: jsonBytes(t, settings), DecryptedSecureJSONData: secure})
	if err != nil {
		t.Fatal(err)
	}
	app := instance.(*App)
	t.Cleanup(app.Dispose)
	return app
}

func credentialFor(t *testing.T, origin, key string) string {
	t.Helper()
	return string(jsonBytes(t, modelCredential{Origin: origin, Key: key}))
}

// messagesUpstream is a fake Messages API. It checks the headers of every request, lists one model and answers a chat
// with answer.
func messagesUpstream(t *testing.T, answer func(w http.ResponseWriter, body []byte)) (*httptest.Server, *atomic.Int64) {
	t.Helper()
	var chats atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") != messagesKey || r.Header.Get("Anthropic-Version") != anthropicVersion ||
			r.Header.Get("Authorization") != "" {
			t.Error("wrong authentication headers for the Messages API")
		}
		switch r.URL.Path {
		case "/v1/models":
			if r.URL.Query().Get("limit") != "1000" {
				t.Error("the model list was not asked for in one page")
			}
			io.WriteString(w, `{"data":[{"type":"model","id":"claude-fixture","display_name":"Fixture","max_input_tokens":200000,"max_tokens":32000}],"has_more":false,"first_id":"claude-fixture","last_id":"claude-fixture"}`)
		case "/v1/messages":
			chats.Add(1)
			body, err := io.ReadAll(r.Body)
			if err != nil || r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" {
				t.Error("wrong chat request")
			}
			answer(w, body)
		default:
			t.Error("unexpected path")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	pointProvider(t, "anthropic", server.URL+"/v1")
	return server, &chats
}

func messagesApp(t *testing.T, server *httptest.Server) *App {
	t.Helper()
	return providersApp(t, pluginSettings{
		Providers: map[string]providerSettings{"anthropic": {Enabled: true, DefaultModel: messagesModel}},
	}, map[string]string{providerCredentialField + "anthropic": credentialFor(t, server.URL, messagesKey)})
}

func eventStream(w http.ResponseWriter, body string) {
	w.Header().Set("Content-Type", "text/event-stream")
	io.WriteString(w, body)
}

// sse writes events of the Messages API in its wire shape.
func sse(events ...string) string {
	var out strings.Builder
	for _, event := range events {
		var head struct{ Type string }
		json.Unmarshal([]byte(event), &head)
		fmt.Fprintf(&out, "event: %s\ndata: %s\n\n", head.Type, event)
	}
	return out.String()
}

// browserTurn is what the browser joins from a chat stream.
type browserTurn struct {
	content, reasoning, finish, state string
	calls                             []contract.ToolCallDelta
	usage                             *contract.ChatUsage
	problem                           *contract.Error
	done                              bool
}

func readTurn(t *testing.T, output []byte) browserTurn {
	t.Helper()
	var turn browserTurn
	decoder := contract.NewStreamDecoder(bytes.NewReader(output))
	for {
		event, err := decoder.Next()
		if err == io.EOF {
			return turn
		}
		if err != nil {
			t.Fatal(err)
		}
		switch event.Type {
		case contract.EventDone:
			turn.done = true
		case contract.EventError:
			turn.problem = event.Error
		case contract.EventMalformed:
			// the provider state frame, which providerStateOf reads
		case contract.EventChunk:
			for _, choice := range event.Chunk.Choices {
				if choice.Delta.Content != nil {
					turn.content += *choice.Delta.Content
				}
				if choice.Delta.ReasoningContent != nil {
					turn.reasoning += *choice.Delta.ReasoningContent
				}
				turn.calls = append(turn.calls, choice.Delta.ToolCalls...)
				if choice.FinishReason != nil {
					turn.finish = *choice.FinishReason
				}
			}
			if event.Chunk.Usage != nil {
				turn.usage = event.Chunk.Usage
			}
		default:
			t.Fatalf("unexpected %s event", event.Type)
		}
	}
}

// providerStateOf reads the provider state of the raw stream: one frame that holds nothing else, right before [DONE].
func providerStateOf(t *testing.T, output []byte) string {
	t.Helper()
	frames := strings.Split(strings.TrimSuffix(string(output), "\n\n"), "\n\n")
	state := ""
	for i, frame := range frames {
		var fields map[string]string
		data, ok := strings.CutPrefix(frame, "data: {\"providerState\"")
		if !ok {
			continue
		}
		if json.Unmarshal([]byte("{\"providerState\""+data), &fields) != nil || len(fields) != 1 || state != "" ||
			i != len(frames)-2 || frames[i+1] != "data: [DONE]" {
			t.Fatalf("a provider state frame of the wrong shape or place: %.200s", frame)
		}
		state = fields["providerState"]
	}
	return state
}

func TestMessagesStreamConversion(t *testing.T) {
	fixture, err := os.ReadFile("testdata/messages/stream-tools.sse")
	if err != nil {
		t.Fatal(err)
	}
	var sent []json.RawMessage
	server, _ := messagesUpstream(t, func(w http.ResponseWriter, body []byte) {
		sent = append(sent, body)
		eventStream(w, string(fixture))
	})
	app := messagesApp(t, server)
	input := `{"provider":"anthropic","messages":[{"role":"system","content":"You help with Grafana."},{"role":"user","content":"error rate?"}],"temperature":0.2,"tool_choice":"required",` +
		`"tools":[{"type":"function","function":{"name":"query_prometheus","parameters":{"type":"object"}}}]}`
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(input))
	turn := readTurn(t, output)
	wantArguments := `{"expr": "sum(rate(http_requests_total{job=\"checkout\"}[5m]))", "range": true}`
	if status != http.StatusOK || turn.problem != nil || !turn.done || turn.finish != "tool_calls" ||
		turn.content != "I will query Prometheus." || turn.reasoning != "The user wants the error rate of the checkout service." ||
		len(turn.calls) != 2 || turn.calls[0].ID != "toolu_01first" || turn.calls[0].Function.Name != "query_prometheus" ||
		*turn.calls[0].Function.Arguments != wantArguments || turn.calls[1].ID != "toolu_01second" ||
		*turn.calls[1].Function.Arguments != "{}" {
		t.Fatalf("unexpected turn %+v", turn)
	}
	if *turn.usage != (contract.ChatUsage{PromptTokens: 2060, CompletionTokens: 87, TotalTokens: 2147}) {
		t.Fatalf("usage %+v", *turn.usage)
	}
	var request map[string]json.RawMessage
	if len(sent) != 1 || json.Unmarshal(sent[0], &request) != nil || string(request["max_tokens"]) != "32000" ||
		string(request["stream"]) != "true" || request["temperature"] != nil || request["thinking"] != nil ||
		// a forced tool is refused while the model thinks
		string(request["tool_choice"]) != `{"type":"auto"}` {
		t.Fatalf("unexpected upstream request %s", sent)
	}

	var first contract.ChatRequest
	json.Unmarshal([]byte(input), &first)
	state := providerStateOf(t, output)
	wantState := `{"provider":"anthropic","model":"claude-fixture","context":"` + stateContext(first) + `","content":[` +
		`{"type":"thinking","thinking":"The user wants the error rate of the checkout service.","signature":"EqQBCgIYAhIMfixturesignature"},` +
		`{"type":"text","text":"I will query Prometheus."},` +
		`{"type":"tool_use","id":"toolu_01first","name":"query_prometheus","input":{"expr":"sum(rate(http_requests_total{job=\"checkout\"}[5m]))","range":true}},` +
		`{"type":"tool_use","id":"toolu_01second","name":"list_dashboards","input":{}}]}`
	if state != wantState {
		t.Fatalf("provider state\n got %s\nwant %s", state, wantState)
	}

	// the next request carries the state, and the blocks go back as they came with the same system prompt and tools
	next := contract.ChatRequest{Provider: "anthropic", Tools: first.Tools, Messages: []contract.ChatMessage{
		first.Messages[0],
		{Role: contract.RoleUser, Content: text("error rate?")},
		{Role: contract.RoleAssistant, Content: text("I will query Prometheus."), ProviderState: state, ToolCalls: []contract.ToolCall{
			{ID: "toolu_01first", Type: "function", Function: contract.FunctionCall{Name: "query_prometheus", Arguments: wantArguments}},
			{ID: "toolu_01second", Type: "function", Function: contract.FunctionCall{Name: "list_dashboards", Arguments: "{}"}},
		}},
		{Role: contract.RoleTool, ToolCallID: "toolu_01first", Content: text("0.02")},
		{Role: contract.RoleTool, ToolCallID: "toolu_01second", Content: text("[]")},
	}}
	if status, _ := call(t, app, http.MethodPost, "v1/chat", jsonBytes(t, next)); status != http.StatusOK || len(sent) != 2 {
		t.Fatal("second turn failed")
	}
	var replayed struct {
		Messages []struct {
			Role    string
			Content []json.RawMessage
		}
	}
	if json.Unmarshal(sent[1], &replayed) != nil || len(replayed.Messages) != 3 {
		t.Fatalf("unexpected second request %s", sent[1])
	}
	var stateBlocks providerState
	json.Unmarshal([]byte(state), &stateBlocks)
	got, _ := json.Marshal(replayed.Messages[1].Content)
	want, _ := json.Marshal(stateBlocks.Content)
	if !bytes.Equal(got, want) || !bytes.Contains(sent[1], []byte(`"content":[{"type":"tool_result","tool_use_id":"toolu_01first","content":"0.02"},{"type":"tool_result","tool_use_id":"toolu_01second","content":"[]"}]`)) {
		t.Fatalf("the state was not replayed unchanged:\n%s", sent[1])
	}
}

func TestMessagesRequestGolden(t *testing.T) {
	// the context, which the request gives below
	state := `{"provider":"anthropic","model":"claude-fixture","context":"CONTEXT","content":[{"type":"thinking","thinking":"","signature":"sig-1"},{"type":"redacted_thinking","data":"opaque"},{"type":"text","text":"Checking."},{"type":"tool_use","id":"toolu_2","name":"run_sql","input":{"sql":"select 1"}}]}`
	otherModel := strings.Replace(state, "claude-fixture", "claude-other", 1)
	otherCalls := strings.Replace(state, "toolu_2", "toolu_9", 1)
	otherProvider := strings.Replace(state, `"provider":"anthropic"`, `"provider":"openrouter"`, 1)
	temperature := 0.5
	request := contract.ChatRequest{
		Model: messagesModel, Provider: "anthropic", ToolChoice: "required", Temperature: &temperature,
		Messages: []contract.ChatMessage{
			{Role: contract.RoleSystem, Content: text("You help with Grafana.")},
			{Role: contract.RoleSystem, Content: text("Mode: dashboard.")},
			{Role: contract.RoleUser, Content: text("Show the error rate.")},
			{Role: contract.RoleUser, Content: text("")},
			{Role: contract.RoleAssistant, Content: text(""), ToolCalls: []contract.ToolCall{
				{ID: "toolu_1a", Type: "function", Function: contract.FunctionCall{Name: "query", Arguments: `{ "expr": "up" }`}},
				{ID: "toolu_1b", Type: "function", Function: contract.FunctionCall{Name: "query", Arguments: `{"expr": "up"`}},
			}},
			{Role: contract.RoleTool, ToolCallID: "toolu_1a", Content: text("1")},
			{Role: contract.RoleTool, ToolCallID: "toolu_1b", Content: text("")},
			{Role: contract.RoleUser, Content: text("And from SQL?")},
			{Role: contract.RoleAssistant, Content: text("Checking."), ProviderState: state, ToolCalls: []contract.ToolCall{
				{ID: "toolu_2", Type: "function", Function: contract.FunctionCall{Name: "run_sql", Arguments: `{"sql":"select 1"}`}},
			}},
			{Role: contract.RoleTool, ToolCallID: "toolu_2", Content: text("1 row")},
			{Role: contract.RoleAssistant, Content: text("Checking."), ProviderState: otherModel, ToolCalls: []contract.ToolCall{
				{ID: "toolu_2", Type: "function", Function: contract.FunctionCall{Name: "run_sql", Arguments: `{"sql":"select 1"}`}},
			}},
			{Role: contract.RoleTool, ToolCallID: "toolu_2", Content: text("1 row")},
			{Role: contract.RoleAssistant, Content: text("Checking."), ProviderState: otherCalls, ToolCalls: []contract.ToolCall{
				{ID: "toolu_2", Type: "function", Function: contract.FunctionCall{Name: "run_sql", Arguments: `{"sql":"select 1"}`}},
			}},
			{Role: contract.RoleTool, ToolCallID: "toolu_2", Content: text("1 row")},
			{Role: contract.RoleAssistant, Content: text("Checking."), ProviderState: otherProvider, ToolCalls: []contract.ToolCall{
				{ID: "toolu_2", Type: "function", Function: contract.FunctionCall{Name: "run_sql", Arguments: `{"sql":"select 1"}`}},
			}},
			{Role: contract.RoleTool, ToolCallID: "toolu_2", Content: text("1 row")},
			{Role: contract.RoleAssistant, Content: text("Edited answer."), ProviderState: state},
			{Role: contract.RoleUser, Content: text("Thanks.")},
		},
		Tools: []contract.ToolDefinition{{Type: "function", Function: contract.FunctionDefinition{
			Name: "query", Description: "Runs PromQL.", Parameters: json.RawMessage(`{"type":"object","properties":{"expr":{"type":"string"}}}`),
		}}},
	}
	for i, message := range request.Messages {
		request.Messages[i].ProviderState = strings.ReplaceAll(message.ProviderState, "CONTEXT", stateContext(request))
	}
	body, replayed := messagesBody(request, 64000, true)
	got, err := json.MarshalIndent(body, "", "  ")
	if err != nil || !replayed {
		t.Fatal("the request was not converted with its state")
	}
	const golden = "testdata/messages/request.golden.json"
	if *updateGolden {
		if err := os.WriteFile(golden, append(got, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(golden)
	if err != nil || !bytes.Equal(append(got, '\n'), want) {
		t.Fatalf("the request differs from %s:\n%s", golden, got)
	}
	plain, replayed := messagesBody(request, 64000, false)
	if data, _ := json.Marshal(plain); replayed || bytes.Contains(data, []byte("thinking")) {
		t.Fatal("a request without replay still holds the state")
	}
}

const (
	startEvent    = `{"type":"message_start","message":{"id":"msg_1","model":"claude-fixture","usage":{"input_tokens":5,"output_tokens":1}}}`
	textStart     = `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`
	textDelta     = `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}`
	blockStop     = `{"type":"content_block_stop","index":0}`
	toolStart     = `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"query","input":{}}}`
	brokenInput   = `{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"expr\": \"up"}}`
	messageStop   = `{"type":"message_stop"}`
	stopWith      = `{"type":"message_delta","delta":{"stop_reason":"%s"},"usage":{"output_tokens":3}}`
	thinkingStart = `{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}`
)

func TestMessagesStreamEnds(t *testing.T) {
	for _, tt := range []struct {
		name, body, finish string
		problem            *contract.Error
		calls              int
	}{
		{name: "end of turn", body: sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "end_turn"), messageStop), finish: "stop"},
		{name: "answer limit", body: sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "max_tokens"), messageStop), finish: "length"},
		{name: "refusal", body: sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "refusal"), messageStop),
			problem: &contract.Error{Code: contract.CodeUpstreamError, Message: "The model declined this request."}},
		{name: "overloaded", body: sse(startEvent, `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`), problem: overloaded()},
		{name: "rate limit", body: sse(startEvent, `{"type":"error","error":{"type":"rate_limit_error","message":"`+messagesKey+`"}}`), problem: rateLimited()},
		{name: "other error", body: sse(startEvent, `{"type":"error","error":{"type":"api_error","message":"internal detail"}}`),
			problem: &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint reported an error during the turn."}},
		{name: "tool input that is not JSON", body: sse(startEvent, toolStart, brokenInput, blockStop, fmt.Sprintf(stopWith, "tool_use"), messageStop),
			problem: &contract.Error{Code: contract.CodeUpstreamError, Message: "The model wrote tool arguments that are not valid JSON."}},
		{name: "tool input cut by the answer limit", body: sse(startEvent, toolStart, brokenInput, blockStop, fmt.Sprintf(stopWith, "max_tokens"), messageStop), finish: "length"},
		{name: "key in a signature", body: sse(startEvent, thinkingStart,
			`{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"x`+messagesKey+`"}}`,
			blockStop, fmt.Sprintf(stopWith, "end_turn"), messageStop), finish: "stop"},
		{name: "end before the finish", body: sse(startEvent, textStart, textDelta),
			problem: &contract.Error{Code: contract.CodeUpstreamError, Message: "The model stream ended before the turn completed."}},
		{name: "malformed event", body: sse(startEvent) + "event: content_block_delta\ndata: {not json\n\n",
			problem: &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint returned a malformed stream event."}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server, _ := messagesUpstream(t, func(w http.ResponseWriter, _ []byte) { eventStream(w, tt.body) })
			status, output := call(t, messagesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
			turn := readTurn(t, output)
			if status != http.StatusOK || turn.finish != tt.finish || len(turn.calls) != tt.calls ||
				(tt.problem == nil) != (turn.problem == nil) || (tt.problem != nil && *turn.problem != *tt.problem) ||
				turn.done != (tt.problem == nil) || bytes.Contains(output, []byte(messagesKey)) || providerStateOf(t, output) != "" {
				t.Fatalf("unexpected turn %+v", turn)
			}
		})
	}
}

// the last round of a turn offers the tools with tool_choice none, so that the model answers in text
func TestMessagesToolChoice(t *testing.T) {
	toolAnswer := sse(startEvent, toolStart, blockStop, fmt.Sprintf(stopWith, "tool_use"), messageStop)
	textAnswer := sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "end_turn"), messageStop)
	for _, tt := range []struct{ choice, sent string }{
		{"none", `{"type":"none"}`},
		{"auto", `{"type":"auto"}`},
		{"", `{"type":"auto"}`},
		{"required", `{"type":"auto"}`},
	} {
		t.Run(tt.choice, func(t *testing.T) {
			var sent json.RawMessage
			server, _ := messagesUpstream(t, func(w http.ResponseWriter, body []byte) {
				var request struct {
					ToolChoice json.RawMessage `json:"tool_choice"`
				}
				json.Unmarshal(body, &request)
				sent = request.ToolChoice
				// a model that calls a tool whenever it may
				if string(request.ToolChoice) == `{"type":"none"}` {
					eventStream(w, textAnswer)
				} else {
					eventStream(w, toolAnswer)
				}
			})
			request := contract.ChatRequest{Provider: "anthropic", ToolChoice: tt.choice,
				Messages: []contract.ChatMessage{{Role: contract.RoleUser, Content: text("error rate?")}},
				Tools: []contract.ToolDefinition{{Type: "function", Function: contract.FunctionDefinition{
					Name: "query", Parameters: json.RawMessage(`{"type":"object"}`),
				}}},
			}
			app := messagesApp(t, server)
			status, output := call(t, app, http.MethodPost, "v1/chat", jsonBytes(t, request))
			turn := readTurn(t, output)
			if status != http.StatusOK || string(sent) != tt.sent {
				t.Fatalf("tool_choice %s went out as %s", tt.choice, sent)
			}
			if tt.choice == "none" && (turn.content != "partial" || len(turn.calls) != 0 || turn.finish != "stop") {
				t.Fatalf("the last round did not answer in text: %+v", turn)
			}
		})
	}
	// without tools there is nothing to choose, and the API takes no tool_choice
	body, _ := messagesBody(contract.ChatRequest{Model: messagesModel, ToolChoice: "none",
		Messages: []contract.ChatMessage{{Role: contract.RoleUser, Content: text("Hi")}}}, 1024, true)
	if body.ToolChoice != nil {
		t.Fatal("tool_choice went out without tools")
	}
}

func TestMessagesStatusProblems(t *testing.T) {
	for _, tt := range []struct {
		status int
		want   *contract.Error
	}{
		{http.StatusBadRequest, &contract.Error{Code: contract.CodeUpstreamError, Message: "Claude API (Anthropic) did not accept the request for Fixture (status 400)."}},
		{http.StatusUnauthorized, &contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The model endpoint rejected authentication."}},
		{http.StatusForbidden, &contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The model endpoint rejected authentication."}},
		{http.StatusNotFound, modelNotOffered(messagesModel, " any more")},
		{http.StatusTooManyRequests, rateLimited()},
		{statusOverloaded, overloaded()},
		{http.StatusInternalServerError, &contract.Error{Code: contract.CodeUpstreamError, Message: "Claude API (Anthropic) answered with an error (status 500)."}},
		{http.StatusGatewayTimeout, &contract.Error{Code: contract.CodeUpstreamTimeout, Message: "The model request timed out."}},
	} {
		t.Run(fmt.Sprint(tt.status), func(t *testing.T) {
			server, chats := messagesUpstream(t, func(w http.ResponseWriter, _ []byte) {
				w.WriteHeader(tt.status)
				io.WriteString(w, `{"type":"error","error":{"type":"x","message":"`+messagesKey+`"}}`)
			})
			status, body := call(t, messagesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
			requireError(t, status, body, tt.want)
			if chats.Load() != 1 {
				t.Fatal("a request without state was sent again")
			}
		})
	}
}

func TestMessagesReplayIsDroppedWhenRefused(t *testing.T) {
	var bodies [][]byte
	server, chats := messagesUpstream(t, func(w http.ResponseWriter, body []byte) {
		bodies = append(bodies, body)
		if bytes.Contains(body, []byte("thinking")) {
			// the API refuses a thinking block whose conversation changed
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		eventStream(w, sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "end_turn"), messageStop))
	})
	request := contract.ChatRequest{Messages: []contract.ChatMessage{
		{Role: contract.RoleUser, Content: text("Hi")},
		{Role: contract.RoleAssistant, Content: text("Hello.")},
		{Role: contract.RoleUser, Content: text("More")},
	}}
	request.Messages[1].ProviderState = `{"provider":"anthropic","model":"claude-fixture","context":"` + stateContext(request) +
		`","content":[{"type":"thinking","thinking":"","signature":"sig"},{"type":"text","text":"Hello."}]}`
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	f.app.providers.dispose()
	f.app.providers = newProviderSet(backend.AppInstanceSettings{JSONData: jsonBytes(t, pluginSettings{Providers: map[string]providerSettings{"anthropic": {Enabled: true, DefaultModel: messagesModel}}}), DecryptedSecureJSONData: map[string]string{providerCredentialField + "anthropic": credentialFor(t, server.URL, messagesKey)}})
	var status int
	var output []byte
	req := &backend.CallResourceRequest{PluginContext: c.pluginContext(), Method: http.MethodPost, Path: "v1/chat", URL: "/v1/chat", Headers: c.headers(), Body: jsonBytes(t, request)}
	if err := f.app.CallResource(t.Context(), req, backend.CallResourceResponseSenderFunc(func(res *backend.CallResourceResponse) error {
		if status == 0 {
			status = res.Status
		}
		output = append(output, res.Body...)
		return nil
	})); err != nil {
		t.Fatal(err)
	}
	f.app.usage.close()
	var attempts []store.UsageLedger
	checkStore(t, fixtureDB(t, f.app).Where("org_id = ?", 1).Order("status").Find(&attempts).Error)
	if len(attempts) != 2 || attempts[0].RequestID == attempts[1].RequestID ||
		attempts[0].Status != "error" || attempts[0].InputUncached != nil ||
		attempts[1].Status != "ok" || attempts[1].InputUncached == nil || *attempts[1].InputUncached != 5 {
		t.Fatal("replay attempts were not accounted separately")
	}
	if turn := readTurn(t, output); status != http.StatusOK || !turn.done || chats.Load() != 2 ||
		!bytes.Contains(bodies[1], []byte(`{"role":"assistant","content":[{"type":"text","text":"Hello."}]}`)) {
		t.Fatal("the chat was not sent again without the state")
	}
}

func TestProviderStateSizeLimit(t *testing.T) {
	for _, tt := range []struct {
		name, piece string
		sent        bool
	}{
		// a state under the limit, in a frame over it, as the browser reads the state as a JSON string
		{"frame over the limit", strings.Repeat(`"`, 150_000), false},
		// a state larger than 768 KiB in a frame that fits
		{"frame that fits", strings.Repeat("x", 400_000), true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			piece := tt.piece
			delta := `{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":` + string(jsonBytes(t, piece)) + `}}`
			body := sse(startEvent, thinkingStart, delta, delta, blockStop, fmt.Sprintf(stopWith, "end_turn"), messageStop)
			server, _ := messagesUpstream(t, func(w http.ResponseWriter, _ []byte) { eventStream(w, body) })
			status, output := call(t, messagesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
			if turn := readTurn(t, output); status != http.StatusOK || !turn.done || turn.finish != "stop" ||
				len(turn.reasoning) != 2*len(piece) || (providerStateOf(t, output) != "") != tt.sent {
				t.Fatalf("got the state %v for the turn %+v, want it %v", providerStateOf(t, output) != "", turn.problem, tt.sent)
			}
		})
	}
}

func TestReplayBlocksAreReadStrictly(t *testing.T) {
	const thinking = `{"type":"thinking","thinking":"plan","signature":"sig"}`
	const redacted = `{"type":"redacted_thinking","data":"opaque"}`
	const answer = `{"type":"text","text":"Checking."}`
	const use = `{"type":"tool_use","id":"toolu_1","name":"run_sql","input":{"sql":"select 1"}}`
	stateOf := func(blocks ...string) string {
		return `{"provider":"anthropic","model":"claude-fixture","context":"ctx","content":[` + strings.Join(blocks, ",") + `]}`
	}
	message := func(state string) contract.ChatMessage {
		return contract.ChatMessage{Role: contract.RoleAssistant, Content: text("Checking."), ProviderState: state, ToolCalls: []contract.ToolCall{
			{ID: "toolu_1", Type: "function", Function: contract.FunctionCall{Name: "run_sql", Arguments: `{ "sql": "select 1" }`}},
		}}
	}
	blocks, ok := replayBlocks(message(stateOf(thinking, redacted, answer, use)), messagesModel, "ctx")
	if got, _ := json.Marshal(blocks); !ok || string(got) != "["+strings.Join([]string{thinking, redacted, answer, use}, ",")+"]" {
		t.Fatalf("a state that agrees with the message was not replayed: %v %s", ok, got)
	}
	// the browser reads the arguments as a JSON value, so other escapes and number forms say the same
	same := message(stateOf(thinking, answer, strings.Replace(use, `"select 1"}`, `"select 1","limit":1}`, 1)))
	same.ToolCalls[0].Function.Arguments = `{"sql":"select \u0031","limit":1.0}`
	if _, ok := replayBlocks(same, messagesModel, "ctx"); !ok {
		t.Fatal("a state whose input says the same in other JSON text was not replayed")
	}
	for _, tt := range []struct{ name, state string }{
		{"repeated key", stateOf(`{"type":"thinking","thinking":"plan","signature":"sig","signature":"other"}`, answer, use)},
		{"key in another case", stateOf(`{"type":"thinking","Thinking":"plan","signature":"sig"}`, answer, use)},
		{"state key in another case", strings.Replace(stateOf(thinking, answer, use), `"model"`, `"Model"`, 1)},
		{"repeated state key", strings.Replace(stateOf(thinking, answer, use), `"model":"claude-fixture"`, `"model":"claude-fixture","model":"claude-fixture"`, 1)},
		{"unknown field", stateOf(thinking, `{"type":"text","text":"Checking.","cache_control":{"type":"ephemeral"}}`, use)},
		{"unknown state field", strings.Replace(stateOf(thinking, answer, use), `{"provider"`, `{"extra":1,"provider"`, 1)},
		{"missing field", stateOf(`{"type":"thinking","thinking":"plan"}`, answer, use)},
		{"null field", stateOf(`{"type":"redacted_thinking","data":null}`, answer, use)},
		{"other tool name", stateOf(thinking, answer, strings.Replace(use, "run_sql", "drop_table", 1))},
		{"other tool input", stateOf(thinking, answer, strings.Replace(use, "select 1", "select 2", 1))},
		{"other tool id", stateOf(thinking, answer, strings.Replace(use, "toolu_1", "toolu_2", 1))},
		{"other text", stateOf(thinking, strings.Replace(answer, "Checking.", "Done.", 1), use)},
		{"tool call missing from the state", stateOf(thinking, answer)},
		{"more tool calls in the state", stateOf(thinking, answer, use, strings.Replace(use, "toolu_1", "toolu_2", 1))},
		{"other context", strings.Replace(stateOf(thinking, answer, use), `"ctx"`, `"other"`, 1)},
		{"no context", strings.Replace(stateOf(thinking, answer, use), `"context":"ctx",`, "", 1)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if _, ok := replayBlocks(message(tt.state), messagesModel, "ctx"); ok {
				t.Fatal("the state was replayed")
			}
		})
	}
}

func TestProviderStateWithEscapedKeyIsLeftOut(t *testing.T) {
	escaped := `\u0066` + messagesKey[1:]
	body := sse(startEvent,
		`{"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"x`+escaped+`"}}`, blockStop,
		strings.Replace(textStart, `"index":0`, `"index":1`, 1), strings.Replace(textDelta, `"index":0`, `"index":1`, 1),
		strings.Replace(blockStop, `"index":0`, `"index":1`, 1), fmt.Sprintf(stopWith, "end_turn"), messageStop)
	server, _ := messagesUpstream(t, func(w http.ResponseWriter, _ []byte) { eventStream(w, body) })
	status, output := call(t, messagesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
	if turn := readTurn(t, output); status != http.StatusOK || !turn.done || turn.content != "partial" || providerStateOf(t, output) != "" {
		t.Fatalf("a state with the escaped key went out: %+v %s", turn.problem, output)
	}
}

func TestToolResultsComeFirstInTheirTurn(t *testing.T) {
	body, _ := messagesBody(contract.ChatRequest{Model: messagesModel, Messages: []contract.ChatMessage{
		{Role: contract.RoleUser, Content: text("Hi")},
		{Role: contract.RoleAssistant, Content: nil, ToolCalls: []contract.ToolCall{
			{ID: "toolu_1", Type: "function", Function: contract.FunctionCall{Name: "query", Arguments: "{}"}},
		}},
		{Role: contract.RoleUser, Content: text("Also this.")},
		{Role: contract.RoleTool, ToolCallID: "toolu_1", Content: text("1")},
	}}, 1024, true)
	got, _ := json.Marshal(body.Messages[2])
	if want := `{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"1"},{"type":"text","text":"Also this."}]}`; string(got) != want {
		t.Fatalf("got %s", got)
	}
}

// the API starts every tool input as an empty object, so a call without input is sent only once the stop reason says
// that the answer limit did not cut it
func TestToolCallWithoutInputWaitsForTheStopReason(t *testing.T) {
	first := `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"query","input":{}}}`
	firstInput := `{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"expr\": \"up\"}"}}`
	second := `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_2","name":"list_dashboards","input":{}}}`
	secondStop := `{"type":"content_block_stop","index":1}`
	for _, tt := range []struct {
		name, body, finish string
		calls              []string
	}{
		{name: "complete call without arguments", body: sse(startEvent, second, secondStop, fmt.Sprintf(stopWith, "tool_use"), messageStop),
			finish: "tool_calls", calls: []string{"toolu_2 {}"}},
		{name: "the same call cut by the answer limit", body: sse(startEvent, second, secondStop, fmt.Sprintf(stopWith, "max_tokens"), messageStop),
			finish: "length"},
		{name: "the same call cut by the context window", body: sse(startEvent, second, secondStop, fmt.Sprintf(stopWith, "model_context_window_exceeded"), messageStop),
			finish: "length"},
		{name: "a call with arguments before it", body: sse(startEvent, first, firstInput, blockStop, second, secondStop, fmt.Sprintf(stopWith, "tool_use"), messageStop),
			finish: "tool_calls", calls: []string{`toolu_1 {"expr": "up"}`, "toolu_2 {}"}},
		{name: "a call with arguments before a cut one", body: sse(startEvent, first, firstInput, blockStop, second, secondStop, fmt.Sprintf(stopWith, "max_tokens"), messageStop),
			finish: "length", calls: []string{`toolu_1 {"expr": "up"}`}},
		// a block that another one follows was complete, also in a turn that the answer limit cut later
		{name: "a call without arguments before one with them", body: sse(startEvent, atIndex(second, 0), atIndex(secondStop, 0), atIndex(first, 1),
			atIndex(firstInput, 1), atIndex(blockStop, 1), fmt.Sprintf(stopWith, "tool_use"), messageStop),
			finish: "tool_calls", calls: []string{"toolu_2 {}", `toolu_1 {"expr": "up"}`}},
		{name: "the same, cut after the second call", body: sse(startEvent, atIndex(second, 0), atIndex(secondStop, 0), atIndex(first, 1),
			atIndex(firstInput, 1), atIndex(blockStop, 1), fmt.Sprintf(stopWith, "max_tokens"), messageStop),
			finish: "length", calls: []string{"toolu_2 {}", `toolu_1 {"expr": "up"}`}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server, _ := messagesUpstream(t, func(w http.ResponseWriter, _ []byte) { eventStream(w, tt.body) })
			status, output := call(t, messagesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
			turn := readTurn(t, output)
			var calls []string
			for i, call := range turn.calls {
				if call.Index == nil || *call.Index != int64(i) {
					t.Fatal("the calls are not numbered in order")
				}
				calls = append(calls, call.ID+" "+*call.Function.Arguments)
			}
			if status != http.StatusOK || turn.problem != nil || !turn.done || turn.finish != tt.finish || !slices.Equal(calls, tt.calls) {
				t.Fatalf("got %+v with the calls %v", turn, calls)
			}
		})
	}
}

// a change of the system prompt, as another mode of the assistant makes, or of the tools leaves out the states that
// were written before it, so that no later turn is refused for them
func TestProviderStateFollowsTheSystemPromptAndTools(t *testing.T) {
	// a fake API that binds a signature to the system prompt and the tools, and refuses a block signed for others
	signatureOf := func(body []byte) string {
		var request struct {
			System, Tools json.RawMessage
		}
		json.Unmarshal(body, &request)
		sum := sha256.Sum256(append(request.System, request.Tools...))
		return "sig-" + hex.EncodeToString(sum[:8])
	}
	var bodies [][]byte
	server, chats := messagesUpstream(t, func(w http.ResponseWriter, body []byte) {
		bodies = append(bodies, body)
		signature := signatureOf(body)
		var request struct {
			Messages []struct {
				Content []struct{ Type, Signature string }
			}
		}
		json.Unmarshal(body, &request)
		for _, turn := range request.Messages {
			for _, block := range turn.Content {
				if block.Type == "thinking" && block.Signature != signature {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
			}
		}
		eventStream(w, sse(startEvent, thinkingStart,
			`{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}`,
			`{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"`+signature+`"}}`,
			blockStop,
			`{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}`,
			`{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"answer"}}`,
			`{"type":"content_block_stop","index":1}`,
			fmt.Sprintf(stopWith, "end_turn"), messageStop))
	})
	app := messagesApp(t, server)
	tools := []contract.ToolDefinition{{Type: "function", Function: contract.FunctionDefinition{Name: "query", Parameters: json.RawMessage(`{"type":"object"}`)}}}
	var history []contract.ChatMessage
	// a change of the mode, then two ordinary turns on the same model
	for turn, mode := range []string{"Mode: chat.", "Mode: dashboard.", "Mode: dashboard.", "Mode: dashboard."} {
		history = append(history, contract.ChatMessage{Role: contract.RoleUser, Content: text(fmt.Sprint("question ", turn))})
		request := contract.ChatRequest{Provider: "anthropic", Tools: tools,
			Messages: append([]contract.ChatMessage{{Role: contract.RoleSystem, Content: text(mode)}}, history...)}
		status, output := call(t, app, http.MethodPost, "v1/chat", jsonBytes(t, request))
		state := providerStateOf(t, output)
		if reply := readTurn(t, output); status != http.StatusOK || !reply.done || state == "" {
			t.Fatalf("turn %d failed: %+v", turn, reply.problem)
		}
		history = append(history, contract.ChatMessage{Role: contract.RoleAssistant, Content: text("answer"), ProviderState: state})
	}
	if chats.Load() != 4 {
		t.Fatalf("%d requests for 4 turns: a state of the earlier mode went out and was refused", chats.Load())
	}
	// the states of the new mode go back
	for turn, want := range []int{0, 0, 1, 2} {
		if got := bytes.Count(bodies[turn], []byte(`"type":"thinking"`)); got != want {
			t.Fatalf("turn %d replayed %d states, want %d", turn, got, want)
		}
	}
	// another tool list is another context too
	request := contract.ChatRequest{Messages: []contract.ChatMessage{{Role: contract.RoleSystem, Content: text("Mode: dashboard.")}}, Tools: tools}
	changed := request
	changed.Tools = append(slices.Clone(tools), contract.ToolDefinition{Type: "function", Function: contract.FunctionDefinition{Name: "other", Parameters: json.RawMessage(`{"type":"object"}`)}})
	if stateContext(request) == stateContext(changed) {
		t.Fatal("a change of the tools keeps the context")
	}
}

// atIndex moves an event of the Messages API to another content block.
func atIndex(event string, index int) string {
	var fields map[string]json.RawMessage
	json.Unmarshal([]byte(event), &fields)
	fields["index"] = json.RawMessage(fmt.Sprint(index))
	data, _ := json.Marshal(fields)
	return string(data)
}
