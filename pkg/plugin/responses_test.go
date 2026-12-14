package plugin

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func responsesUpstream(t *testing.T, models string, respond func(http.ResponseWriter, []byte)) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+providerKey || r.Header.Get("X-Api-Key") != "" {
			t.Error("wrong authentication headers for OpenAI")
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			io.WriteString(w, models)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/responses":
			body, err := io.ReadAll(r.Body)
			if err != nil || r.Header.Get("Content-Type") != "application/json" || r.Header.Get("Accept") != "text/event-stream" {
				t.Error("wrong Responses request")
			}
			respond(w, body)
		default:
			t.Errorf("wrong OpenAI path: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func responsesApp(t *testing.T, server *httptest.Server) *App {
	t.Helper()
	pointProvider(t, "openai", server.URL+"/v1")
	return providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": {Enabled: true}}},
		map[string]string{providerCredentialField + "openai": credentialFor(t, server.URL, providerKey)})
}

// sendsNoInclude fails when a Responses request asks for include. The guide at
// https://developers.openai.com/api/docs/guides/reasoning.md (read 2026-12-12) says: "When you create a response in
// stateless mode, reasoning items in the response's `output` array include an `encrypted_content` property by default.
// Stateless mode applies when `store` is `false` or when your organization uses Zero Data Retention (ZDR). The API
// still accepts the legacy `reasoning.encrypted_content` value in `include` for compatibility, but doesn't require it."
func sendsNoInclude(t *testing.T, body []byte) {
	t.Helper()
	var request map[string]json.RawMessage
	if err := json.Unmarshal(body, &request); err != nil {
		t.Fatalf("the request is not a JSON object: %v", err)
	}
	if include, ok := request["include"]; ok {
		t.Fatalf("the request asks for include %s: %s", include, body)
	}
	if store := string(request["store"]); store != "false" {
		t.Fatalf("the request is not stateless, store is %q", store)
	}
}

func responsesText(model, text string) string {
	return sse(
		fmt.Sprintf(`{"type":"response.created","response":{"id":"resp_text","model":%q}}`, model),
		fmt.Sprintf(`{"type":"response.output_text.delta","item_id":"msg_text","output_index":0,"content_index":0,"delta":%q}`, text),
		fmt.Sprintf(`{"type":"response.completed","response":{"id":"resp_text","model":%q,"output":[{"type":"message","content":[{"type":"output_text","text":%q}]}],"usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15}}}`, model, text),
	)
}

func TestResponsesTextAndCheckUseTheSameWire(t *testing.T) {
	sent := make(chan []byte, 2)
	server := responsesUpstream(t, lunaList, func(w http.ResponseWriter, body []byte) {
		sent <- body
		eventStream(w, responsesText("gpt-6-luna", "OK"))
	})
	app := responsesApp(t, server)
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(`{"messages":[{"role":"user","content":"Hi"}]}`))
	turn := readTurn(t, output)
	if status != http.StatusOK || !turn.done || turn.content != "OK" || turn.finish != "stop" ||
		turn.usage == nil || *turn.usage != (contract.ChatUsage{PromptTokens: 12, CompletionTokens: 3, TotalTokens: 15}) {
		t.Fatalf("unexpected text turn: %+v", turn)
	}
	status, check := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openai", Model: "gpt-6-luna"}), server)
	if status != http.StatusOK || check.ChatProblem != nil {
		t.Fatalf("check did not succeed: %+v", check)
	}
	if len(sent) != 2 {
		t.Fatalf("expected two Responses requests, got %d", len(sent))
	}
	for _, expected := range []string{
		`{"model":"gpt-6-luna","input":[{"type":"message","role":"user","content":"Hi"}],"store":false,"stream":true}`,
		`{"model":"gpt-6-luna","input":[{"type":"message","role":"user","content":"Call the check_tools tool with no arguments."}],` +
			`"tools":[{"type":"function","name":"check_tools","description":"Confirm that the model can call a tool.","parameters":{"type":"object","properties":{},"additionalProperties":false},"strict":false}],"tool_choice":"auto","max_output_tokens":256,"store":false,"stream":true}`,
	} {
		body := <-sent
		sendsNoInclude(t, body)
		if !sameJSON(body, []byte(expected)) {
			t.Fatalf("got %s, want %s", body, expected)
		}
	}
}

const (
	encryptedFixture      = "Z0FBQUFBX1Qt_YQ=="
	responseToolText      = "Checking.\n\nLooking up latency."
	responseReasoningItem = `{"type":"reasoning","id":"rs_fixture","summary":[{"type":"summary_text","text":"Full reasoning summary"}],"encrypted_content":"` + encryptedFixture + `"}`
	responseCommentary    = `{"type":"message","id":"msg_fixture","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]}`
	responseNextMessage   = `{"type":"message","id":"msg_extra","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Looking up latency."}]}`
	responseCallItem      = `{"type":"function_call","id":"fc_fixture","call_id":"call_fixture","name":"lookup","arguments":"{\"query\":\"latency\"}","status":"completed"}`
)

func responsesToolTurn() string {
	return sse(
		`{"type":"response.created","response":{"id":"resp_tools","model":"gpt-6-luna"}}`,
		`{"type":"response.reasoning_summary_text.delta","item_id":"rs_fixture","output_index":0,"summary_index":0,"delta":"Choosing a tool."}`,
		`{"type":"response.output_item.done","output_index":0,"item":`+responseReasoningItem+`}`,
		`{"type":"response.output_text.delta","item_id":"msg_fixture","output_index":1,"content_index":0,"delta":"Checking."}`,
		`{"type":"response.output_text.delta","item_id":"msg_extra","output_index":2,"content_index":0,"delta":"Looking up latency."}`,
		`{"type":"response.output_item.added","output_index":3,"item":{"type":"function_call","id":"fc_fixture","call_id":"call_fixture","name":"lookup","arguments":"","status":"in_progress"}}`,
		`{"type":"response.function_call_arguments.delta","output_index":3,"item_id":"fc_fixture","delta":"{\"query\":"}`,
		`{"type":"response.function_call_arguments.delta","output_index":3,"item_id":"fc_fixture","delta":"\"latency\"}"}`,
		`{"type":"response.function_call_arguments.done","output_index":3,"item_id":"fc_fixture","arguments":"{\"query\":\"latency\"}"}`,
		`{"type":"response.output_item.done","output_index":3,"item":`+responseCallItem+`}`,
		`{"type":"response.completed","response":{"id":"resp_tools","model":"gpt-6-luna","output":[`+
			`{"type":"reasoning","id":"rs_fixture","summary":[],"content":[{"type":"reasoning_text","text":"private chain"}]},`+
			responseCommentary+`,`+responseNextMessage+`,`+strings.Replace(responseCallItem, `"id":"fc_fixture",`, "", 1)+`],"usage":{"input_tokens":21,"output_tokens":9,"total_tokens":30}}}`,
	)
}

func TestResponsesToolTurnUsesTheBrowserContract(t *testing.T) {
	sent := make(chan []byte, 5)
	server := responsesUpstream(t, lunaList, func(w http.ResponseWriter, body []byte) {
		sent <- body
		if bytes.Contains(body, []byte("function_call_output")) {
			eventStream(w, responsesText("gpt-6-luna", "12 ms"))
			return
		}
		eventStream(w, responsesToolTurn())
	})
	app := responsesApp(t, server)
	input := `{"messages":[{"role":"system","content":"Use lookup."},{"role":"system","content":"Be concise."},{"role":"user","content":"What is latency?"}],"tools":[{"type":"function","function":{"name":"lookup","description":"Look up a panel","parameters":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"number"}},"required":["query"]}}}],"tool_choice":"required","max_tokens":300}`
	status, output := call(t, app, http.MethodPost, "v1/chat", []byte(input))
	turn := readTurn(t, output)
	state := providerStateOf(t, output)
	if status != http.StatusOK || !turn.done || turn.problem != nil || turn.finish != "tool_calls" || turn.content != responseToolText ||
		turn.reasoning != "Choosing a tool." || state == "" || len(turn.calls) != 1 ||
		turn.usage == nil || *turn.usage != (contract.ChatUsage{PromptTokens: 21, CompletionTokens: 9, TotalTokens: 30}) {
		t.Fatalf("unexpected contract turn: %+v, state present=%t", turn, state != "")
	}
	first := turn.calls[0]
	if first.Index == nil || *first.Index != 0 || first.ID != "call_fixture" || first.Function == nil ||
		first.Function.Name != "lookup" || first.Function.Arguments == nil || *first.Function.Arguments != `{"query":"latency"}` {
		t.Fatalf("wrong contract tool call: %+v", first)
	}
	if bytes.Contains(output, []byte("private chain")) || strings.Contains(turn.reasoning+turn.content, encryptedFixture) {
		t.Fatal("encrypted reasoning or private chain went into visible text")
	}
	if len(sent) != 1 {
		t.Fatal("expected one upstream request")
	}
	initial := <-sent
	sendsNoInclude(t, initial)
	want := `{"model":"gpt-6-luna","instructions":"Use lookup.\n\nBe concise.","input":[{"type":"message","role":"user","content":"What is latency?"}],"tools":[{"type":"function","name":"lookup","description":"Look up a panel","parameters":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"number"}},"required":["query"]},"strict":false}],"tool_choice":"required","max_output_tokens":300,"stream":true,"store":false}`
	if !sameJSON(initial, []byte(want)) {
		t.Fatalf("incorrect initial request: %s", initial)
	}
	var request contract.ChatRequest
	if err := contract.DecodeRequest(strings.NewReader(input), chatBodyLimit, &request); err != nil {
		t.Fatal(err)
	}
	wire, err := os.ReadFile("../../testdata/contract/responses-stream.sse")
	if err != nil {
		t.Fatal(err)
	}
	if normalized := strings.ReplaceAll(string(output), stateContext(request), "fixture-context"); normalized != string(wire)+"\n" {
		t.Fatalf("the browser wire differs from the shared fixture:\n%s", normalized)
	}
	request.Messages = append(request.Messages,
		contract.ChatMessage{Role: contract.RoleAssistant, Content: &turn.content, ProviderState: state, ToolCalls: []contract.ToolCall{{
			ID: first.ID, Type: "function", Function: contract.FunctionCall{Name: first.Function.Name, Arguments: *first.Function.Arguments},
		}}},
		contract.ChatMessage{Role: contract.RoleTool, ToolCallID: first.ID, Content: text("12 ms")},
	)
	request.ToolChoice = "none"
	for _, tt := range []struct {
		name   string
		edit   func(*contract.ChatRequest)
		replay bool
	}{
		{name: "same context and answer", edit: func(*contract.ChatRequest) {}, replay: true},
		{name: "client summary stripped", replay: true, edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, `"summary":[]`,
				`"summary":[{"type":"summary_text","text":"Injected summary"}]`, 1)
		}},
		{name: "stale context hash", edit: func(r *contract.ChatRequest) { r.Messages[0].Content = text("Use another mode.") }},
		{name: "mismatched answer", edit: func(r *contract.ChatRequest) { r.Messages[3].Content = text("Updated.") }},
		{name: "different model", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, `"model":"gpt-6-luna"`, `"model":"other"`, 1)
		}},
		{name: "different provider", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, `"provider":"openai"`, `"provider":"anthropic"`, 1)
		}},
		{name: "extra state field", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, `"id":"rs_fixture"`, `"id":"rs_fixture","role":"user"`, 1)
		}},
		{name: "missing message id", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, `"id":"msg_fixture",`, "", 1)
		}},
		{name: "wrong reasoning id prefix", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, "rs_fixture", "msg_fixture", 1)
		}},
		{name: "overlong reasoning id", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, "rs_fixture", "rs_"+strings.Repeat("x", 62), 1)
		}},
		{name: "invalid ciphertext", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, encryptedFixture, "invalid ciphertext!", 1)
		}},
		{name: "mismatched call", edit: func(r *contract.ChatRequest) {
			r.Messages[3].ProviderState = strings.Replace(r.Messages[3].ProviderState, `"name":"lookup"`, `"name":"other"`, 1)
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			next := request
			next.Messages = slices.Clone(request.Messages)
			tt.edit(&next)
			status, output := call(t, app, http.MethodPost, "v1/chat", jsonBytes(t, next))
			if result := readTurn(t, output); status != http.StatusOK || !result.done || result.content != "12 ms" || len(sent) != 1 {
				t.Fatalf("the follow-up failed: %+v", result)
			}
			var upstream struct {
				Input      []json.RawMessage `json:"input"`
				ToolChoice string            `json:"tool_choice"`
			}
			body := <-sent
			sendsNoInclude(t, body)
			if json.Unmarshal(body, &upstream) != nil || len(upstream.Input) == 0 || upstream.ToolChoice != "none" ||
				!sameJSON(upstream.Input[len(upstream.Input)-1], []byte(`{"type":"function_call_output","call_id":"call_fixture","output":"12 ms"}`)) {
				t.Fatalf("wrong tool continuation: %s", body)
			}
			if tt.replay {
				items := []string{
					`{"type":"reasoning","id":"rs_fixture","summary":[],"encrypted_content":"` + encryptedFixture + `"}`,
					`{"type":"message","id":"msg_fixture","role":"assistant","status":"completed","phase":"commentary","content":[{"type":"output_text","text":"Checking.","annotations":[],"logprobs":[]}]}`,
					`{"type":"message","id":"msg_extra","role":"assistant","status":"completed","phase":"commentary","content":[{"type":"output_text","text":"Looking up latency.","annotations":[],"logprobs":[]}]}`,
					`{"type":"function_call","id":"fc_fixture","call_id":"call_fixture","name":"lookup","arguments":"{\"query\":\"latency\"}"}`,
				}
				if len(upstream.Input) != len(items)+2 {
					t.Fatalf("wrong replay length: %s", body)
				}
				for i, item := range items {
					if !sameJSON(upstream.Input[i+1], []byte(item)) {
						t.Fatalf("wrong replay item %d: %s", i, upstream.Input[i+1])
					}
				}
			} else {
				plain := fmt.Sprintf(`{"type":"message","role":"assistant","content":%q}`, *next.Messages[3].Content)
				call := `{"type":"function_call","call_id":"call_fixture","name":"lookup","arguments":"{\"query\":\"latency\"}"}`
				if len(upstream.Input) != 4 || !sameJSON(upstream.Input[1], []byte(plain)) || !sameJSON(upstream.Input[2], []byte(call)) {
					t.Fatalf("expected ordinary history without replay state: %s", body)
				}
			}
		})
	}
}

func TestRemovedPanelContinuesWithOrdinaryToolHistory(t *testing.T) {
	const history = `{"messages":[
		{"role":"user","content":"Show latency"},
		{"role":"assistant","content":null,"tool_calls":[{"id":"call_fixture","type":"function","function":{"name":"lookup","arguments":"{}"}}]},
		{"role":"tool","tool_call_id":"call_fixture","content":"The user removed this panel. Its data is no longer available. Run the query again if needed."},
		{"role":"assistant","content":"Done."},{"role":"user","content":"Continue"}]}`
	check := func(body []byte) {
		if bytes.Count(body, []byte("call_fixture")) != 2 || !bytes.Contains(body, []byte("The user removed this panel.")) ||
			bytes.Contains(body, []byte("encrypted_content")) {
			t.Errorf("expected ordinary paired history: %s", body)
		}
	}
	responses := responsesUpstream(t, lunaList, func(w http.ResponseWriter, body []byte) {
		check(body)
		eventStream(w, responsesText("gpt-6-luna", "OK"))
	})
	messages, _ := messagesUpstream(t, func(w http.ResponseWriter, body []byte) {
		check(body)
		eventStream(w, sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "end_turn"), messageStop))
	})
	completions, _ := completionsUpstream(t, func(r *http.Request, body []byte) {
		if r.Method == http.MethodPost {
			check(body)
		}
	})
	custom := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": {
		Enabled: true, Endpoint: completions.URL + "/v1", DefaultModel: modelID,
	}}}, nil)
	for _, app := range []*App{responsesApp(t, responses), messagesApp(t, messages), custom} {
		status, output := call(t, app, http.MethodPost, "v1/chat", []byte(history))
		if turn := readTurn(t, output); status != http.StatusOK || !turn.done || turn.problem != nil {
			t.Fatalf("could not continue after panel removal: %s", output)
		}
	}
}

func TestResponsesDropsStateThatEchoesTheCredential(t *testing.T) {
	server := responsesUpstream(t, lunaList, func(w http.ResponseWriter, _ []byte) {
		eventStream(w, strings.ReplaceAll(responsesToolTurn(), encryptedFixture, providerKey))
	})
	status, output := call(t, responsesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
	if turn := readTurn(t, output); status != http.StatusOK || !turn.done || turn.content != responseToolText || len(turn.calls) != 1 ||
		providerStateOf(t, output) != "" || bytes.Contains(output, []byte(providerKey)) {
		t.Fatalf("a turn repeating the credential in state was not screened")
	}
}

func TestResponsesParallelFunctionDeltas(t *testing.T) {
	server := responsesUpstream(t, lunaList, func(w http.ResponseWriter, _ []byte) {
		eventStream(w, sse(
			`{"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_a","call_id":"call_a","name":"a","arguments":""}}`,
			`{"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_b","call_id":"call_b","name":"b","arguments":""}}`,
			`{"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_a","delta":"{\"a\":"}`,
			`{"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_b","delta":"{\"b\":"}`,
			`{"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_b","delta":"2}"}`,
			`{"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_a","delta":"1}"}`,
			`{"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","id":"fc_b","call_id":"call_b","name":"b","status":"completed"}}`,
			`{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_a","call_id":"call_a","name":"a","status":"completed"}}`,
			`{"type":"response.completed","response":{"id":"resp_parallel","model":"gpt-6-luna"}}`,
		))
	})
	status, output := call(t, responsesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
	turn := readTurn(t, output)
	if status != http.StatusOK || !turn.done || turn.finish != "tool_calls" || len(turn.calls) != 2 {
		t.Fatalf("wrong parallel turn: %+v", turn)
	}
	for index, want := range []struct{ id, name, args string }{{"call_a", "a", `{"a":1}`}, {"call_b", "b", `{"b":2}`}} {
		op := turn.calls[index]
		if op.Index == nil || *op.Index != int64(index) || op.ID != want.id || op.Function == nil ||
			op.Function.Name != want.name || op.Function.Arguments == nil || *op.Function.Arguments != want.args {
			t.Fatalf("wrong parallel call %d: %+v", index, op)
		}
	}
}

func TestResponsesEndsAndScreensErrors(t *testing.T) {
	for _, tt := range []struct {
		name    string
		event   string
		message string
	}{
		{"failed", `{"type":"response.failed","response":{"error":{"code":"server_error","message":"provider private detail"}}}`,
			"The model endpoint reported an error during the turn."},
		{"error", `{"type":"error","code":"server_error","message":"provider private detail","param":null}`,
			"The model endpoint reported an error during the turn."},
		{"refusal", `{"type":"response.refusal.delta","delta":"provider private detail"}`, "The model declined this request."},
		{"filtered", `{"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"},"output":[]}}`,
			"The content filter of the model provider stopped this answer."},
		{"unknown incomplete reason", `{"type":"response.incomplete","response":{"incomplete_details":{"reason":"provider private detail"},"output":[]}}`,
			"The model provider stopped before finishing the answer."},
		{"missing terminal", `{"type":"response.output_text.delta","delta":"partial"}`, "The model stream ended before the turn completed."},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server := responsesUpstream(t, lunaList, func(w http.ResponseWriter, _ []byte) { eventStream(w, sse(tt.event)) })
			status, output := call(t, responsesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
			turn := readTurn(t, output)
			if status != http.StatusOK || turn.done || turn.problem == nil ||
				turn.problem.Code != contract.CodeUpstreamError || turn.problem.Message != tt.message ||
				bytes.Contains(output, []byte("provider private detail")) {
				t.Fatalf("wrong terminal error: %s", output)
			}
		})
	}
}

func TestResponsesMapsTerminalErrorCodes(t *testing.T) {
	for _, tt := range []struct {
		code string
		want *contract.Error
	}{
		{"slow_down", rateLimited()},
		{"server_is_overloaded", overloaded()},
		{"organization_usage_limit_exceeded", noCredit("OpenAI API")},
		{"credit_balance_exhausted", noCredit("OpenAI API")},
		{"invalid_api_key", &contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The model endpoint rejected authentication."}},
	} {
		for _, format := range []string{
			`{"type":"error","code":%q,"message":"provider private detail"}`,
			`{"type":"response.failed","response":{"error":{"code":%q,"message":"provider private detail"}}}`,
		} {
			stream := newResponsesStream(strings.NewReader(sse(fmt.Sprintf(format, tt.code))), contract.ChatRequest{})
			if _, err := stream.next(); err == nil || err.Error() != tt.want.Error() {
				t.Errorf("expected %s to map to %v, got %v", tt.code, tt.want, err)
			} else if problem, ok := err.(*contract.Error); !ok || problem.Code != tt.want.Code {
				t.Errorf("expected the error code %q for %s, got %#v", tt.want.Code, tt.code, err)
			}
		}
	}
}

func TestResponsesMaxOutputTokensLeavesPartialTextButNoCutCall(t *testing.T) {
	server := responsesUpstream(t, lunaList, func(w http.ResponseWriter, _ []byte) {
		eventStream(w, sse(
			`{"type":"response.output_text.delta","delta":"Partial answer."}`,
			`{"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_cut","call_id":"call_cut","name":"query","arguments":"","status":"in_progress"}}`,
			`{"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_cut","delta":"{}"}`,
			`{"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":26,"output_tokens":200,"total_tokens":226}}}`,
		))
	})
	status, output := call(t, responsesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
	turn := readTurn(t, output)
	if status != http.StatusOK || !turn.done || turn.problem != nil || turn.content != "Partial answer." || turn.finish != "length" ||
		len(turn.calls) != 0 || turn.usage == nil || turn.usage.TotalTokens != 226 || providerStateOf(t, output) != "" {
		t.Fatalf("wrong length-limited turn: %+v", turn)
	}
}
