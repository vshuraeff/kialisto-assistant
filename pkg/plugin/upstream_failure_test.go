package plugin

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestKeyFragmentWindows(t *testing.T) {
	m := modelEndpoint{key: "abcdefghijklmnop"}
	if got := m.failureScreen().reason("xabcdefgh ijklmnopx ijklmno %69jklmnop"); got != hiddenWord+" "+hiddenWord+" ijklmno "+hiddenWord {
		t.Fatalf("unexpected screened words %q", got)
	}
	m.key = "abcdefghijklmno"
	if got := m.failureScreen().field("abcdefgh"); got != "abcdefgh" {
		t.Fatalf("fragment of a short key was hidden: %q", got)
	}
}

func BenchmarkScreenReason(b *testing.B) {
	message := strings.Repeat("shortword other words in a line ", 2048)
	for _, size := range []int{32, 4096} {
		b.Run(fmt.Sprintf("key-%d", size), func(b *testing.B) {
			m := modelEndpoint{key: strings.Repeat("abcdefgh", size/8)}
			b.SetBytes(int64(len(message)))
			for b.Loop() {
				m.failureScreen().reason(message)
			}
		})
	}
}

// a key without the parts that the screen hides for other reasons, so that the tests see the key screen alone
const refusalKey = "refusal-key-Qz7LkVbXwTnRmHsJd"

// captureWarnings collects the warnings of the plugin for the test.
func captureWarnings(t *testing.T) *warningCapture {
	t.Helper()
	previous := backend.Logger
	capture := &warningCapture{Logger: previous}
	backend.Logger = capture
	t.Cleanup(func() { backend.Logger = previous })
	return capture
}

func TestProviderMessageIsScreened(t *testing.T) {
	m := &modelEndpoint{key: refusalKey}
	usual := "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead of claude-3-5-sonnet-20241022."
	for _, tt := range []struct{ name, message, want string }{
		{"a usual message stays", usual, usual},
		{"the key", "Invalid key " + refusalKey + " given", ""},
		{"the key split by a zero-width space", "Invalid key " + refusalKey[:10] + "\u200b" + refusalKey[10:] + " given", ""},
		{"a part of the key", "Key xx" + refusalKey[4:14] + "yy is unknown", "Key [hidden] is unknown"},
		{"a masked key", "Incorrect API key provided: sk-ab…wxyz. Check it.", "Incorrect API key provided: [hidden] Check it."},
		{"a masked key with stars", "Key re*****Jd is wrong", "Key [hidden] is wrong"},
		{"a masked key with an ellipsis", "Key ab…wxyz or ab...wxyz is wrong", "Key [hidden] or [hidden] is wrong"},
		{"the start of a key", "Key sk-abc is wrong", "Key [hidden] is wrong"},
		{"a bearer token", "Authorization: Bearer abc.def is not valid", "Authorization: Bearer [hidden] is not valid"},
		{"a long token", "Token tokA1b2C3d4E5f6G7h8I9j0K1 expired", "Token [hidden] expired"},
		{"a URL", "Upstream https://models.internal/v1 failed", "Upstream [hidden] failed"},
		{"an IP address", "Upstream 10.1.2.3:8000 or fd00::1 failed", "Upstream [hidden] or [hidden] failed"},
		{"a password before a host", "Proxy admin:hunter2@proxy.internal:3128 refused", "Proxy [hidden] refused"},
		{"a percent-encoded URL", "Upstream https%3A%2F%2Fadmin%3Ahunter2%40db.internal failed", "Upstream [hidden] failed"},
		{"a percent-encoded IP address", "Upstream 10.1.2.3%3A8000 failed", "Upstream [hidden] failed"},
		// refusalKey[4:14], each byte percent-encoded
		{"a percent-encoded part of the key", "Key %73%61%6C%2D%6B%65%79%2D%51%7A is unknown", "Key [hidden] is unknown"},
		{"a plain word encoded three times", "Field a%252520b is bad", "Field a%252520b is bad"},
		{"a URL encoded three times", "Upstream https%25253A%25252F%25252Fhost failed", "Upstream [hidden] failed"},
		{"a plain word encoded four times", "Field a%25252520b is bad", "Field [hidden] is bad"},
		{"an email address and a percent sign", "Write to support@example.com, 50% of requests failed", "Write to support@example.com, 50% of requests failed"},
		{"control characters", "first\nsecond\u200b\tthird", "first second third"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := m.failureScreen().reason(tt.message); got != tt.want {
				t.Fatalf("got %q", got)
			}
		})
	}
	long := m.failureScreen().reason(strings.Repeat("é ", 400))
	if count := utf8.RuneCountInString(long); count > maxReasonLength || count < maxReasonLength-1 {
		t.Fatalf("a long message has %d characters", count)
	}
	// the cut leaves the first characters of the key at the end
	cut := m.failureScreen().reason(strings.Repeat("a ", 147) + refusalKey[:6] + "zzzz")
	if startOfKey(cut, refusalKey) != 0 || utf8.RuneCountInString(cut) > maxReasonLength {
		t.Fatalf("the cut message ends with the start of the key: %q", cut[len(cut)-10:])
	}
}

func TestDeeplyEncodedWordIsHiddenFast(t *testing.T) {
	m := &modelEndpoint{key: refusalKey}
	// each pass of percent-decoding takes two bytes off this word, so decoding all of its layers is quadratic
	word := "%" + strings.Repeat("25", 30000)
	body := []byte(`{"error":{"message":"Bad ` + word + ` word"}}`)
	if len(body) > statusBodyLimit {
		t.Fatalf("the body has %d bytes, more than the limit", len(body))
	}
	done := make(chan upstreamFailure, 1)
	go func() { done <- m.parseFailure(body) }()
	select {
	case got := <-done:
		if got.message != "Bad [hidden] word" {
			t.Fatalf("got %q", got.message[:min(len(got.message), 80)])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the screen did not finish in 5 seconds")
	}
}

func TestShortKeyEchoDropsTheMessage(t *testing.T) {
	// shorter than the keys that the fragment screen compares, and hidden by no other rule
	m := &modelEndpoint{key: "Zq7pLm2xWv"}
	body := `{"error":{"message":"The key Zq7pLm2xWv is not valid.","code":"bad"}}`
	if got := m.parseFailure([]byte(body)); got != (upstreamFailure{code: "bad"}) {
		t.Fatalf("got %+v", got)
	}
	if got := m.failureScreen().reason("The key Zq7pLm2 is not valid."); got != "The key Zq7pLm2 is not valid." {
		t.Fatalf("a part of a short key is no reason to drop the message: %q", got)
	}
}

func TestErrorFieldsAreScreened(t *testing.T) {
	m := &modelEndpoint{key: refusalKey}
	for _, tt := range []struct {
		name, body string
		want       upstreamFailure
	}{
		{"OpenAI", `{"error":{"message":"Bad.","type":"invalid_request_error","param":"tools","code":"invalid_value"}}`,
			upstreamFailure{code: "invalid_value", kind: "invalid_request_error", param: "tools", message: "Bad."}},
		{"Messages API", `{"type":"error","error":{"type":"invalid_request_error","message":"Bad."}}`,
			upstreamFailure{kind: "invalid_request_error", message: "Bad."}},
		{"a string", `{"error":"model not found"}`, upstreamFailure{message: "model not found"}},
		{"a numeric code and a null param", `{"error":{"code":400,"param":null,"message":"Bad."}}`, upstreamFailure{code: "400", message: "Bad."}},
		{"fields outside the pattern", `{"error":{"code":"a b","type":"` + strings.Repeat("t", 65) + `","param":"messages[0].content"}}`, upstreamFailure{}},
		{"fields with the key", `{"error":{"code":"` + refusalKey + `","type":"x` + refusalKey[2:12] + `","param":"sk-x"}}`, upstreamFailure{}},
		{"not JSON", "Bad Gateway", upstreamFailure{}},
		{"cut by the limit", `{"error":{"message":"` + strings.Repeat("a", statusBodyLimit) + `"}}`, upstreamFailure{}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			data := []byte(tt.body)
			if len(data) > statusBodyLimit {
				data = data[:statusBodyLimit]
			}
			if got := m.parseFailure(data); got != tt.want {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

// openAIRefusal sets up the OpenAI provider with gpt-6-luna on a fake server whose chat answers with answer.
func openAIRefusal(t *testing.T, list string, answer func(http.ResponseWriter, []byte)) (*App, *fakeProvider) {
	t.Helper()
	fake := newFakeProvider(t, listOf(list), answer)
	pointProvider(t, "openai", fake.server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openai": {Enabled: true}}},
		map[string]string{providerCredentialField + "openai": credentialFor(t, fake.server.URL, refusalKey)})
	return app, fake
}

const lunaList = `{"data":[{"id":"gpt-6-luna"}]}`

// the request of the browser that OpenAI did not take on the lab: a system message and 31 tools, as captured
func lunaRequest(t *testing.T) []byte {
	t.Helper()
	body, err := os.ReadFile("testdata/openai-chat-request.json")
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func TestRefusalsAreLoggedAndExplained(t *testing.T) {
	openAIBody := `{"error":{"message":"Invalid schema for function 'read_sql_table': [\"string\", \"number\", \"boolean\"] is not valid.","type":"invalid_request_error","param":"tools[3].function.parameters","code":"invalid_function_parameters"}}`
	base := []any{"Model provider request failed", "provider", "openai", "model", "gpt-6-luna", "path", "responses"}
	for _, tt := range []struct {
		name   string
		answer func(http.ResponseWriter, []byte)
		want   *contract.Error
		logged []any
	}{
		{"400 with an OpenAI error", status(http.StatusBadRequest, openAIBody),
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API did not accept the request for gpt-6-luna: Invalid schema for function 'read_sql_table': [\"string\", \"number\", \"boolean\"] is not valid."},
			[]any{"status", 400, "code", "invalid_function_parameters", "type", "invalid_request_error",
				"message", "Invalid schema for function 'read_sql_table': [\"string\", \"number\", \"boolean\"] is not valid."}},
		{"400 that echoes the key", status(http.StatusBadRequest, `{"error":{"message":"The key `+refusalKey+` is wrong.","code":"bad"}}`),
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API did not accept the request for gpt-6-luna (status 400)."},
			[]any{"status", 400, "code", "bad"}},
		{"400 that echoes the key split by a zero-width space", status(http.StatusBadRequest, `{"error":{"message":"The key `+refusalKey[:9]+"\u200b"+refusalKey[9:]+` is wrong."}}`),
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API did not accept the request for gpt-6-luna (status 400)."},
			[]any{"status", 400}},
		{"400 without JSON", status(http.StatusBadRequest, "Bad Request"),
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API did not accept the request for gpt-6-luna (status 400)."},
			[]any{"status", 400}},
		{"400 longer than the limit", status(http.StatusBadRequest, `{"error":{"message":"`+strings.Repeat("long ", statusBodyLimit)+`"}}`),
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API did not accept the request for gpt-6-luna (status 400)."},
			[]any{"status", 400}},
		{"500 with an OpenAI error", status(http.StatusInternalServerError, `{"error":{"message":"The server had an error while processing your request. Sorry about that!","type":"server_error","param":null,"code":null}}`),
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API answered with an error (status 500): The server had an error while processing your request. Sorry about that!"},
			[]any{"status", 500, "type", "server_error", "message", "The server had an error while processing your request. Sorry about that!"}},
		{"503 without a body", status(http.StatusServiceUnavailable, ""),
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API answered with an error (status 503)."},
			[]any{"status", 503}},
		{"307 with a location", func(w http.ResponseWriter, _ []byte) {
			w.Header().Set("Location", "https://user:pass@elsewhere.example:8443/secret/path?token=abc")
			w.WriteHeader(http.StatusTemporaryRedirect)
		},
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API sent the request elsewhere (status 307), which this plugin does not follow."},
			[]any{"status", 307, "location", "elsewhere.example:8443"}},
		{"302 to a host that holds the key", func(w http.ResponseWriter, _ []byte) {
			w.Header().Set("Location", "https://"+refusalKey+".example/")
			w.WriteHeader(http.StatusFound)
		},
			&contract.Error{Code: contract.CodeUpstreamError, Message: "OpenAI API sent the request elsewhere (status 302), which this plugin does not follow."},
			[]any{"status", 302}},
		{"401 with a part of the key", status(http.StatusUnauthorized, `{"error":{"message":"Incorrect API key provided: `+refusalKey[:12]+`****.","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}`),
			&contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The model endpoint rejected authentication."},
			[]any{"status", 401, "code", "invalid_api_key"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			app, _ := openAIRefusal(t, lunaList, tt.answer)
			warnings := captureWarnings(t)
			status, body := call(t, app, http.MethodPost, "v1/chat", lunaRequest(t))
			requireError(t, status, body, tt.want)
			want := [][]any{append(append([]any{}, base...), tt.logged...)}
			if !reflect.DeepEqual(warnings.messages, want) {
				t.Fatalf("logged %v", warnings.messages)
			}
			logged := fmt.Sprint(warnings.messages)
			for _, leak := range []string{refusalKey, refusalKey[:12], "secret", "token=", "pass"} {
				if strings.Contains(logged, leak) || bytes.Contains(body, []byte(leak)) {
					t.Fatalf("%q went out", leak)
				}
			}
		})
	}
}

func TestStreamFailuresLogOnlyScreenedFields(t *testing.T) {
	const privateText = "provider diagnostics " + refusalKey
	for _, tt := range []struct {
		name, provider, frame, code, kind string
	}{
		{"Responses error", "openai", `{"type":"error","code":"slow_down","message":"` + privateText + `"}`, "slow_down", "error"},
		{"Responses failed", "openai", `{"type":"response.failed","response":{"error":{"code":"server_error","message":"` + privateText + `"}}}`, "server_error", "response.failed"},
		{"Messages error", "anthropic", `{"type":"error","error":{"type":"overloaded_error","message":"` + privateText + `"}}`, "", "overloaded_error"},
		{"Completions error", "custom", `{"error":{"code":503,"type":"server_error","message":"` + privateText + `"}}`, "503", "server_error"},
		{"unsafe code and type", "custom", `{"error":{"code":"` + refusalKey + `","type":"` + refusalKey[2:12] + `","message":"` + privateText + `"}}`, "", ""},
		{"plain string error", "custom", `{"error":"` + privateText + `"}`, "", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) { eventStream(w, sse(tt.frame)) })
			settings := providerSettings{Enabled: true, DefaultModel: modelID, Endpoint: fake.server.URL + "/v1"}
			if tt.provider != "custom" {
				pointProvider(t, tt.provider, settings.Endpoint)
			}
			app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{tt.provider: settings}},
				map[string]string{providerCredentialField + tt.provider: credentialFor(t, fake.server.URL, refusalKey)})
			warnings := captureWarnings(t)
			code, body := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
			if code != http.StatusOK || readTurn(t, body).problem == nil || bytes.Contains(body, []byte(privateText)) || bytes.Contains(body, []byte(refusalKey)) {
				t.Fatal("stream failure was not reported safely")
			}
			code, checked := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: tt.provider, Model: modelID}), fake.server)
			if code != http.StatusOK || checked.ChatProblem == nil || strings.Contains(checked.ChatProblem.Message, privateText) ||
				strings.Contains(checked.ChatProblem.Message, refusalKey) {
				t.Fatal("Check stream failure was not reported safely")
			}
			want := []any{"Model provider stream failed", "provider", tt.provider, "model", modelID}
			if tt.code != "" {
				want = append(want, "code", tt.code)
			}
			if tt.kind != "" {
				want = append(want, "type", tt.kind)
			}
			if !reflect.DeepEqual(warnings.messages, [][]any{want, want}) {
				t.Fatal("expected one warning with only screened fields for each stream")
			}
		})
	}
}

func TestRefusalOfTheMessagesAPINamesTheModel(t *testing.T) {
	server, _ := messagesUpstream(t, func(w http.ResponseWriter, _ []byte) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		io.WriteString(w, `{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 64000 > 32000, which is the maximum allowed."}}`)
	})
	warnings := captureWarnings(t)
	status, body := call(t, messagesApp(t, server), http.MethodPost, "v1/chat", []byte(chatInput))
	requireError(t, status, body, &contract.Error{Code: contract.CodeUpstreamError,
		Message: "Claude API (Anthropic) did not accept the request for Fixture: max_tokens: 64000 > 32000, which is the maximum allowed."})
	want := [][]any{{"Model provider request failed", "provider", "anthropic", "model", messagesModel, "path", "messages", "status", 422,
		"type", "invalid_request_error", "message", "max_tokens: 64000 > 32000, which is the maximum allowed."}}
	if !reflect.DeepEqual(warnings.messages, want) {
		t.Fatalf("logged %v", warnings.messages)
	}
}

func TestCheckShowsTheReasonOfARefusal(t *testing.T) {
	app, fake := openAIRefusal(t, lunaList, status(http.StatusBadRequest, `{"error":{"message":"Unsupported value: 'temperature' does not support 0 with this model.","code":"unsupported_value"}}`))
	warnings := captureWarnings(t)
	_, response := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openai", Model: "gpt-6-luna"}), fake.server)
	want := &contract.Error{Code: contract.CodeModelNotAllowed, Message: "OpenAI API did not accept the request for gpt-6-luna: " +
		"Unsupported value: 'temperature' does not support 0 with this model. Pick another model for the assistant and check again."}
	if response.ChatProblem == nil || *response.ChatProblem != *want {
		t.Fatalf("got %+v", response.ChatProblem)
	}
	if len(warnings.messages) != 1 {
		t.Fatalf("logged %v", warnings.messages)
	}
}

func TestLongToolCallIDsAreShortened(t *testing.T) {
	var sent []byte
	app, _ := openAIRefusal(t, lunaList, func(w http.ResponseWriter, body []byte) {
		sent = body
		eventStream(w, responsesText("gpt-6-luna", "OK"))
	})
	warnings := captureWarnings(t)
	// the ids that this plugin makes for a call that came without one have 41 characters
	long, short := "call_"+uuid.NewString(), "call_short"
	request := contract.ChatRequest{Model: "gpt-6-luna", Messages: []contract.ChatMessage{
		{Role: contract.RoleUser, Content: text("Hi")},
		{Role: contract.RoleAssistant, ToolCalls: []contract.ToolCall{
			{ID: long, Type: "function", Function: contract.FunctionCall{Name: "a", Arguments: "{}"}},
			{ID: short, Type: "function", Function: contract.FunctionCall{Name: "b", Arguments: "{}"}},
		}},
		{Role: contract.RoleTool, ToolCallID: long, Content: text("one")},
		{Role: contract.RoleTool, ToolCallID: short, Content: text("two")},
	}}
	_, output := call(t, app, http.MethodPost, "v1/chat", jsonBytes(t, request))
	if turn := readTurn(t, output); !turn.done {
		t.Fatal("the chat failed")
	}
	var upstream struct {
		Input []struct {
			CallID string `json:"call_id"`
		} `json:"input"`
	}
	if json.Unmarshal(sent, &upstream) != nil || len(upstream.Input) != 5 {
		t.Fatalf("sent %s", sent)
	}
	if first, second := upstream.Input[1].CallID, upstream.Input[2].CallID; len(first) > maxCallIDLength ||
		first == long || first != upstream.Input[3].CallID || second != short || upstream.Input[4].CallID != short {
		t.Fatalf("sent ids %q %q %q %q", first, second, upstream.Input[3].CallID, upstream.Input[4].CallID)
	}
	if len(warnings.messages) != 0 {
		t.Fatalf("a chat that worked logged %v", warnings.messages)
	}
}

// a message that the browser cannot send stops at the plugin, so OpenAI never sees an assistant message without content
// and tool calls
func TestEmptyAssistantMessageStaysWithThePlugin(t *testing.T) {
	app, fake := openAIRefusal(t, lunaList, answer("OK"))
	input := `{"model":"gpt-6-luna","messages":[{"role":"user","content":"Hi"},{"role":"assistant","content":null},{"role":"user","content":"More"}]}`
	status, body := call(t, app, http.MethodPost, "v1/chat", []byte(input))
	if _, chats := fake.seen(); status != http.StatusBadRequest || !bytes.Contains(body, []byte(`"invalid_request"`)) || len(chats) != 0 {
		t.Fatalf("got %d %s, %d chats", status, body, len(chats))
	}
}

// the Messages API refuses a replayed thinking block, and the chat goes again without it: the refusal is logged too
func TestReplayRefusalIsLogged(t *testing.T) {
	server, chats := messagesUpstream(t, func(w http.ResponseWriter, body []byte) {
		if bytes.Contains(body, []byte("thinking")) {
			w.WriteHeader(http.StatusBadRequest)
			io.WriteString(w, `{"type":"error","error":{"type":"invalid_request_error","message":"Invalid signature in thinking block."}}`)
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
	app := messagesApp(t, server)
	warnings := captureWarnings(t)
	_, output := call(t, app, http.MethodPost, "v1/chat", jsonBytes(t, request))
	if turn := readTurn(t, output); !turn.done || chats.Load() != 2 {
		t.Fatal("the chat was not sent again without the state")
	}
	want := [][]any{{"Model provider request failed", "provider", "anthropic", "model", messagesModel, "path", "messages", "status", 400,
		"type", "invalid_request_error", "message", "Invalid signature in thinking block."}}
	if !reflect.DeepEqual(warnings.messages, want) {
		t.Fatalf("logged %v", warnings.messages)
	}
}
