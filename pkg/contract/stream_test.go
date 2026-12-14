package contract

import (
	"bytes"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func TestStreamEncodeBoundary(t *testing.T) {
	var fixture struct {
		InputBefore, InputAfter, WireBefore, WireAfter, Repeat, Pad, Terminal string
		Times                                                                 int
	}
	readFixture(t, "stream-encode.json", &fixture)
	filler := strings.Repeat(fixture.Repeat, fixture.Times) + fixture.Pad
	for _, extra := range []string{"", "x"} {
		name := "at the limit"
		if extra != "" {
			name = "one byte over after normalization"
		}
		t.Run(name, func(t *testing.T) {
			input := fixture.InputBefore + filler + extra + fixture.InputAfter
			if len(input) > MaxStreamEventSize {
				t.Fatal("upstream fixture exceeds the decoder limit")
			}
			events := decodeStream(t, strings.NewReader(input+"\n\n"))
			if len(events) != 1 || events[0].Type != EventChunk {
				t.Fatal("upstream fixture must yield one chunk")
			}
			want := fixture.WireBefore + filler + extra + fixture.WireAfter
			if len(want) != MaxStreamEventSize+len(extra) {
				t.Fatalf("fixture line length = %d, want %d", len(want), MaxStreamEventSize+len(extra))
			}
			frame, err := events[0].Encode()
			if extra == "" {
				if err != nil {
					t.Fatal(err)
				}
				if string(frame) != want+"\n\n" {
					t.Fatalf("encoded wire frame differs from fixture (got %d bytes, want %d)", len(frame), len(want)+2)
				}
				if !reflect.DeepEqual(decodeStream(t, bytes.NewReader(frame)), events) {
					t.Fatal("Go decoder changed the encoded chunk")
				}
				return
			}
			if frame != nil {
				t.Fatalf("oversized event returned a %d-byte frame", len(frame))
			}
			var contractErr *Error
			if !errors.As(err, &contractErr) || contractErr.Code != CodePayloadTooLarge {
				t.Fatalf("got %v, want a payload_too_large contract error", err)
			}
			status, body := ToErrorResponse(err)
			if status != http.StatusRequestEntityTooLarge {
				t.Fatalf("got HTTP status %d, want 413", status)
			}
			terminal := StreamEvent{Type: EventError, Error: &body.Error}
			wire, err := terminal.Encode()
			if err != nil || string(wire) != fixture.Terminal {
				t.Fatalf("terminal frame = %q, %v, want %q", wire, err, fixture.Terminal)
			}
			if got := decodeStream(t, bytes.NewReader(append(wire, "data: [DONE]\n\n"...))); !reflect.DeepEqual(got, []StreamEvent{terminal}) {
				t.Fatalf("decoded terminal frame = %+v", got)
			}
		})
	}
}

func TestStreamDecoderReadsARefusal(t *testing.T) {
	events := decodeStream(t, strings.NewReader("data: {\"choices\":[{\"delta\":{\"refusal\":\"No.\"}}]}\n\n"+
		"data: {\"choices\":[{\"delta\":{\"refusal\":7}}]}\n\n"))
	if len(events) != 2 || events[0].Type != EventChunk || *events[0].Chunk.Choices[0].Delta.Refusal != "No." ||
		events[1].Type != EventMalformed {
		t.Fatalf("got %+v", events)
	}
	// the browser never gets it
	if frame, _ := events[0].Encode(); bytes.Contains(frame, []byte("No.")) {
		t.Fatalf("the refusal went out: %s", frame)
	}
}
