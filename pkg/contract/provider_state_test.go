package contract

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestProviderStateOnlyOnAssistantMessages(t *testing.T) {
	content := "x"
	for _, tt := range []struct {
		name    string
		message ChatMessage
		field   string
	}{
		{"assistant", ChatMessage{Role: RoleAssistant, Content: &content, ProviderState: "{}"}, ""},
		{"user", ChatMessage{Role: RoleUser, Content: &content, ProviderState: "{}"}, "messages[0].providerState"},
		{"too large", ChatMessage{Role: RoleAssistant, Content: &content, ProviderState: strings.Repeat("x", MaxProviderStateSize+1)}, "messages[0].providerState"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			err := (&ChatRequest{Messages: []ChatMessage{tt.message}}).Validate()
			if tt.field == "" && err != nil {
				t.Fatal(err)
			}
			if known, ok := err.(*Error); tt.field != "" && (!ok || known.Field != tt.field || known.Code != CodeInvalidRequest) {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestConversationKeepsProviderState(t *testing.T) {
	body := `{"scope":"user","title":"chat","mode":"chat","entries":[{"id":"a1","createdAt":"2026-12-12T00:00:00Z",` +
		`"provider":"anthropic","model":"claude-fixture","message":{"role":"assistant","content":"x","providerState":"{}"}}]}`
	var create ConversationCreate
	if err := DecodeRequest(strings.NewReader(body), 1<<16, &create); err != nil {
		t.Fatal(err)
	}
	entry := create.Entries[0]
	if entry.Provider != "anthropic" || entry.Model != "claude-fixture" || entry.Message.ProviderState != "{}" {
		t.Fatalf("got %+v", entry)
	}
	long := strings.Replace(body, `"provider":"anthropic"`, `"provider":"`+strings.Repeat("p", 201)+`"`, 1)
	if err, ok := DecodeRequest(strings.NewReader(long), 1<<16, &ConversationCreate{}).(*Error); !ok || err.Field != "entries[0].provider" {
		t.Fatalf("a long provider name was stored: %v", err)
	}
	// every model id that discovery offers can be stored, counted in characters as discovery counts it
	longest := strings.Replace(body, `"model":"claude-fixture"`, `"model":"`+strings.Repeat("é", MaxModelIDLength)+`"`, 1)
	if err := DecodeRequest(strings.NewReader(longest), 1<<16, &ConversationCreate{}); err != nil {
		t.Fatalf("a model id at the bound was refused: %v", err)
	}
	over := strings.Replace(body, `"model":"claude-fixture"`, `"model":"`+strings.Repeat("m", MaxModelIDLength+1)+`"`, 1)
	if err, ok := DecodeRequest(strings.NewReader(over), 1<<16, &ConversationCreate{}).(*Error); !ok || err.Field != "entries[0].model" {
		t.Fatalf("a model id over the bound was stored: %v", err)
	}
}

// stateFixture is stream-state.json: frames of a provider state as the backend writes them, and what each decoder reads.
type stateFixture struct {
	Frames []struct {
		Name, ProviderState, Wire string
	}
	Limit struct {
		Before, Repeat, After string
		Times                 int
	}
	Stream, Upstream struct {
		Chunks         []string
		UpstreamEvents json.RawMessage
	}
}

func TestProviderStateFrames(t *testing.T) {
	var fixture stateFixture
	readFixture(t, "stream-state.json", &fixture)
	for _, frame := range fixture.Frames {
		t.Run(frame.Name, func(t *testing.T) {
			wire, err := StreamEvent{Type: EventState, ProviderState: frame.ProviderState}.Encode()
			if err != nil || string(wire) != frame.Wire {
				t.Fatalf("got %q, %v, want %q", wire, err, frame.Wire)
			}
		})
	}

	state := fixture.Limit.Before + strings.Repeat(fixture.Limit.Repeat, fixture.Limit.Times) + fixture.Limit.After
	wire, err := StreamEvent{Type: EventState, ProviderState: state}.Encode()
	if err != nil || len(wire) != MaxStreamEventSize+2 {
		t.Fatalf("the frame at the limit: %d bytes, %v", len(wire), err)
	}
	over := fixture.Limit.Before + strings.Repeat(fixture.Limit.Repeat, fixture.Limit.Times+1) + fixture.Limit.After
	var problem *Error
	if wire, err := (StreamEvent{Type: EventState, ProviderState: over}).Encode(); wire != nil || !errors.As(err, &problem) || problem.Code != CodePayloadTooLarge {
		t.Fatalf("a frame one byte over the limit: %d bytes, %v", len(wire), err)
	}

	// the decoder reads a model server, which never sends a state: a frame of the backend is no chunk, and a state in a
	// chunk is left out
	for name, stream := range map[string]struct {
		Chunks         []string
		UpstreamEvents json.RawMessage
	}{"stream": fixture.Stream, "upstream": fixture.Upstream} {
		t.Run(name, func(t *testing.T) {
			assertSameJSON(t, decodeStream(t, strings.NewReader(strings.Join(stream.Chunks, ""))), stream.UpstreamEvents)
		})
	}
	if !bytes.Contains([]byte(fixture.Upstream.Chunks[0]), []byte("providerState")) {
		t.Fatal("the upstream case has no state")
	}
}
