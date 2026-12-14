package contract

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/iotest"
)

func readFixture(t *testing.T, name string, target any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "contract", name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, target); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// assertSameJSON compares two documents by value, so that a field that one side does not know is found.
func assertSameJSON(t *testing.T, got any, want json.RawMessage) {
	t.Helper()
	data, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var gotValue, wantValue any
	if err := errors.Join(json.Unmarshal(data, &gotValue), json.Unmarshal(want, &wantValue)); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(gotValue, wantValue) {
		t.Errorf("got  %s\nwant %s", data, want)
	}
}

func TestVocabulary(t *testing.T) {
	var vocabulary struct {
		ErrorCodes     map[ErrorCode]int
		Scopes         []Scope
		AssistantModes []AssistantMode
		ProviderTest   struct{ MaxModels, MaxModelIDLength, MaxBodyBytes int }
	}
	readFixture(t, "vocabulary.json", &vocabulary)
	if got, want := vocabulary.ProviderTest, (struct{ MaxModels, MaxModelIDLength, MaxBodyBytes int }{
		MaxProviderTestModels, MaxModelIDLength, MaxProviderTestSize,
	}); got != want {
		t.Errorf("provider test limits: got %+v, want %+v", want, got)
	}

	if !maps.Equal(vocabulary.ErrorCodes, statusByCode) {
		t.Errorf("error codes: got %v, want %v", statusByCode, vocabulary.ErrorCodes)
	}
	if want := []Scope{ScopeUser, ScopeOrg}; !reflect.DeepEqual(vocabulary.Scopes, want) {
		t.Errorf("scopes: got %v, want %v", want, vocabulary.Scopes)
	}
	want := []AssistantMode{ModeChat, ModeDashboard, ModeInvestigation, ModeLearn}
	if !reflect.DeepEqual(vocabulary.AssistantModes, want) {
		t.Errorf("modes: got %v, want %v", want, vocabulary.AssistantModes)
	}
}

func TestResponses(t *testing.T) {
	var fixtures map[string]json.RawMessage
	readFixture(t, "responses.json", &fixtures)
	targets := map[string]any{
		"error":                 &ErrorResponse{},
		"status_ready":          &Status{},
		"status_not_configured": &Status{},
		"models":                &ModelList{},
		"providers":             &ProvidersResponse{},
		"provider_test":         &ProviderTestResponse{},
		"provider_test_failed":  &ProviderTestResponse{},
		"rules":                 &ListResponse[Rule]{},
		"skills":                &ListResponse[Skill]{},
		"quickstarts":           &ListResponse[Quickstart]{},
		"conversations":         &ListResponse[ConversationSummary]{},
		"conversations_empty":   &ListResponse[ConversationSummary]{},
		"conversation":          &Conversation{},
		"mcp_servers":           &ListResponse[MCPServer]{},
		"mcp_tools":             &MCPToolsResponse{},
		"mcp_tools_unverified":  &MCPToolsResponse{},
		"mcp_call":              &MCPCallResult{},
	}
	if len(targets) != len(fixtures) {
		t.Errorf("%d fixtures and %d types", len(fixtures), len(targets))
	}
	for name, target := range targets {
		t.Run(name, func(t *testing.T) {
			decoder := json.NewDecoder(bytes.NewReader(fixtures[name]))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(target); err != nil {
				t.Fatal(err)
			}
			assertSameJSON(t, target, fixtures[name])
		})
	}
}

// newRequest maps the name of a request fixture to its type.
var newRequest = map[string]func() Request{
	"chat":                      func() Request { return &ChatRequest{} },
	"chat_minimal":              func() Request { return &ChatRequest{} },
	"chat_provider":             func() Request { return &ChatRequest{} },
	"rule_create":               func() Request { return &RuleCreate{} },
	"rule_update":               func() Request { return &RuleUpdate{} },
	"skill_create":              func() Request { return &SkillCreate{} },
	"skill_update":              func() Request { return &SkillUpdate{} },
	"quickstart_create":         func() Request { return &QuickstartCreate{} },
	"quickstart_update":         func() Request { return &QuickstartUpdate{} },
	"conversation_create":       func() Request { return &ConversationCreate{} },
	"conversation_update":       func() Request { return &ConversationUpdate{} },
	"conversation_clear":        func() Request { return &ConversationUpdate{} },
	"mcp_server_create":         func() Request { return &MCPServerCreate{} },
	"mcp_server_update":         func() Request { return &MCPServerUpdate{} },
	"mcp_server_clear":          func() Request { return &MCPServerUpdate{} },
	"mcp_call":                  func() Request { return &MCPCallRequest{} },
	"provider_test":             func() Request { return &ProviderTestRequest{} },
	"provider_test_stored":      func() Request { return &ProviderTestRequest{} },
	"provider_test_without_key": func() Request { return &ProviderTestRequest{} },
}

const testBodyLimit = 1 << 16

func TestRequests(t *testing.T) {
	var fixtures map[string]json.RawMessage
	readFixture(t, "requests.json", &fixtures)
	if len(newRequest) != len(fixtures) {
		t.Errorf("%d fixtures and %d types", len(fixtures), len(newRequest))
	}
	for name, create := range newRequest {
		t.Run(name, func(t *testing.T) {
			request := create()
			if err := DecodeRequest(bytes.NewReader(fixtures[name]), testBodyLimit, request); err != nil {
				t.Fatal(err)
			}
			assertSameJSON(t, request, fixtures[name])
		})
	}
}

func TestInvalidRequests(t *testing.T) {
	var cases []struct {
		Name, Type, Field string
		Body              json.RawMessage
		Code              ErrorCode
	}
	readFixture(t, "invalid-requests.json", &cases)
	for _, test := range cases {
		t.Run(test.Name, func(t *testing.T) {
			err := DecodeRequest(bytes.NewReader(test.Body), testBodyLimit, newRequest[test.Type]())
			var got *Error
			if !errors.As(err, &got) {
				t.Fatalf("got %v, want an *Error", err)
			}
			if got.Code != test.Code || got.Field != test.Field {
				t.Errorf("got %v, want code %q and field %q", got, test.Code, test.Field)
			}
		})
	}
}

func TestProviderTestRequestBoundsItsModels(t *testing.T) {
	many := make([]string, MaxProviderTestModels+1)
	for i := range many {
		many[i] = "model"
	}
	for name, models := range map[string][]string{
		"too many models":     many,
		"a model id too long": {strings.Repeat("m", MaxModelIDLength+1)},
	} {
		t.Run(name, func(t *testing.T) {
			request := ProviderTestRequest{Provider: "openrouter", Models: models}
			var got *Error
			if !errors.As(request.Validate(), &got) || got.Field != "models" {
				t.Fatalf("got %v, want an invalid models field", got)
			}
		})
	}
	if err := (&ProviderTestRequest{Provider: "openrouter", Models: many[:MaxProviderTestModels]}).Validate(); err != nil {
		t.Fatalf("the largest allowlist was refused: %v", err)
	}
}

func TestDecodeRequestRefusesBadBodies(t *testing.T) {
	secret := strings.Repeat("7", 10) // a placeholder that must not come back in an error
	tests := map[string]struct {
		body string
		code ErrorCode
	}{
		"empty":             {"", CodeInvalidRequest},
		"null":              {"null", CodeInvalidRequest},
		"cut off":           {`{"scope":"user"`, CodeInvalidRequest},
		"two values":        {`{"scope":"user","name":"a","content":"b","enabled":true} {}`, CodeInvalidRequest},
		"too large":         {strings.Repeat(" ", testBodyLimit+1), CodePayloadTooLarge},
		"value is a number": {`{"name":` + secret + `}`, CodeInvalidRequest},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			err := DecodeRequest(strings.NewReader(test.body), testBodyLimit, &RuleCreate{})
			var got *Error
			if !errors.As(err, &got) || got.Code != test.code {
				t.Fatalf("got %v, want code %q", err, test.code)
			}
			if strings.Contains(got.Message, secret) {
				t.Errorf("the message repeats the value: %q", got.Message)
			}
		})
	}
}

func TestToErrorResponseHidesOtherErrors(t *testing.T) {
	status, body := ToErrorResponse(errors.New("open /data/private.db: permission denied"))
	if status != http.StatusInternalServerError || body.Error.Code != CodeInternal || strings.Contains(body.Error.Message, "private") {
		t.Errorf("got %d %v", status, body)
	}
	wrapped := errors.Join(errors.New("save"), &Error{Code: CodeVersionConflict, Message: "changed by somebody else"})
	if status, body := ToErrorResponse(wrapped); status != http.StatusConflict || body.Error.Code != CodeVersionConflict {
		t.Errorf("got %d %v", status, body)
	}
}

func TestListIsNeverNull(t *testing.T) {
	for _, value := range []any{ListResponse[Rule]{}, MCPToolsResponse{}, MCPServer{}, Conversation{}, ChatChunk{}} {
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(data, []byte("null")) {
			t.Errorf("%T: %s", value, data)
		}
	}
}

func decodeStream(t *testing.T, body io.Reader) []StreamEvent {
	t.Helper()
	var events []StreamEvent
	for decoder := NewStreamDecoder(body); ; {
		event, err := decoder.Next()
		if errors.Is(err, io.EOF) {
			return events
		}
		if err != nil {
			t.Fatal(err)
		}
		events = append(events, event)
	}
}

func TestStreams(t *testing.T) {
	var cases []struct {
		Name         string
		Chunks       []string
		ChunksBase64 []string
		Events       json.RawMessage
	}
	readFixture(t, "streams.json", &cases)
	for _, test := range cases {
		t.Run(test.Name, func(t *testing.T) {
			var body []byte
			var chunks []io.Reader
			add := func(chunk []byte) {
				body = append(body, chunk...)
				chunks = append(chunks, bytes.NewReader(chunk))
			}
			for _, chunk := range test.Chunks {
				add([]byte(chunk))
			}
			for _, chunk := range test.ChunksBase64 {
				data, err := base64.StdEncoding.DecodeString(chunk)
				if err != nil {
					t.Fatal(err)
				}
				add(data)
			}

			events := decodeStream(t, io.MultiReader(chunks...))
			assertSameJSON(t, events, test.Events)
			assertSameJSON(t, decodeStream(t, iotest.OneByteReader(bytes.NewReader(body))), test.Events)

			var encoded []byte
			var encodable []StreamEvent
			for _, event := range events {
				data, err := event.Encode()
				if event.Type == EventMalformed {
					if err == nil {
						t.Error("a malformed event was encoded")
					}
					continue
				}
				if err != nil {
					t.Fatal(err)
				}
				encoded = append(encoded, data...)
				encodable = append(encodable, event)
			}
			if again := decodeStream(t, bytes.NewReader(encoded)); !reflect.DeepEqual(again, encodable) {
				t.Errorf("encoded and decoded again: got %+v, want %+v", again, encodable)
			}
		})
	}
}

func TestStreamEventArrivesBeforeTheNextOne(t *testing.T) {
	reader, writer := io.Pipe()
	decoder := NewStreamDecoder(reader)
	go func() {
		// the pipe stays open, so a decoder that waits for more input never returns
		_, _ = writer.Write([]byte("data: {\"choices\":[]}\r\n\r"))
	}()
	event, err := decoder.Next()
	if err != nil || event.Type != EventChunk {
		t.Fatalf("got %+v, %v", event, err)
	}

	lost := errors.New("connection lost")
	writer.CloseWithError(lost)
	if _, err := decoder.Next(); !errors.Is(err, lost) {
		t.Errorf("got %v, want the read error", err)
	}
}

func TestStreamSkipsOversizedEvent(t *testing.T) {
	long := strings.Repeat("x", MaxStreamEventSize)
	body := "data: " + long + "\ndata: more\n\ndata: {\"choices\":[]}\n\n"
	events := decodeStream(t, strings.NewReader(body))
	if len(events) != 2 || events[0].Reason != MalformedTooLarge || events[1].Type != EventChunk {
		t.Errorf("got %+v", events)
	}
}

func TestStreamLimits(t *testing.T) {
	var limits struct {
		MaxEventSize int
		Cases        []struct {
			Name, Before, Repeat, After string
			Times                       int
			Fits                        bool
		}
	}
	readFixture(t, "stream-limits.json", &limits)
	if limits.MaxEventSize != MaxStreamEventSize {
		t.Errorf("got the limit %d, want %d", MaxStreamEventSize, limits.MaxEventSize)
	}
	for _, test := range limits.Cases {
		t.Run(test.Name, func(t *testing.T) {
			filler := strings.Repeat(test.Repeat, test.Times)
			body := test.Before + filler + test.After + "\n\ndata: {\"choices\":[]}\n\n"
			whole := decodeStream(t, strings.NewReader(body))
			if len(whole) != 2 || whole[1].Type != EventChunk {
				t.Fatalf("got %d events, want the long one and the next one", len(whole))
			}
			if test.Fits && (whole[0].Type != EventChunk || !strings.HasSuffix(*whole[0].Chunk.Choices[0].Delta.Content, filler)) {
				t.Error("the event was refused or changed")
			}
			if !test.Fits && whole[0].Reason != MalformedTooLarge {
				t.Errorf("got the event type %s and the reason %q, want too_large", whole[0].Type, whole[0].Reason)
			}
			if cut := decodeStream(t, iotest.OneByteReader(strings.NewReader(body))); !reflect.DeepEqual(cut, whole) {
				t.Error("the result is different when the body is cut at every byte")
			}
		})
	}
}
