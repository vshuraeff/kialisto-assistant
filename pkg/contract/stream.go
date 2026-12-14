package contract

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
)

// MaxStreamEventSize is the byte limit for stream events. For a single data line it
// includes the "data: " prefix and excludes the line ending.
const MaxStreamEventSize = 1 << 20

// StreamEventType tells which field of a StreamEvent is set.
type StreamEventType string

const (
	EventChunk StreamEventType = "chunk"
	// EventError and EventDone end the stream.
	EventError StreamEventType = "error"
	EventDone  StreamEventType = "done"
	// EventState carries the provider state of the turn in a frame of its own, {"providerState": "..."}, after the last
	// chunk. Only the backend writes it: the decoder never reads one from a model server. See ChatMessage.ProviderState.
	EventState StreamEventType = "state"
	// EventMalformed is a frame that could not be used. The stream goes on, but text or a part of a tool
	// call may be missing from the turn.
	EventMalformed StreamEventType = "malformed"
)

// MalformedReason tells why a frame could not be used.
type MalformedReason string

const (
	MalformedJSON     MalformedReason = "invalid_json"
	MalformedShape    MalformedReason = "invalid_shape"
	MalformedTooLarge MalformedReason = "too_large"
)

// StreamEvent is one decoded event of a chat stream.
type StreamEvent struct {
	Type   StreamEventType `json:"type"`
	Chunk  *ChatChunk      `json:"chunk,omitempty"`
	Error  *Error          `json:"error,omitempty"`
	Reason MalformedReason `json:"reason,omitempty"`
	// ProviderState is set for an EventState.
	ProviderState string `json:"providerState,omitempty"`
}

// Encode returns the event as it goes to the browser, including the closing blank line.
// A malformed event has no wire form. On overflow it returns a payload_too_large
// *Error with no frame. Emit that error as an EventError and stop reading upstream.
func (e StreamEvent) Encode() ([]byte, error) {
	var payload any
	switch e.Type {
	case EventChunk:
		payload = e.Chunk
	case EventError:
		payload = ErrorResponse{Error: *e.Error}
	case EventState:
		payload = struct {
			ProviderState string `json:"providerState"`
		}{e.ProviderState}
	case EventDone:
		return []byte("data: [DONE]\n\n"), nil
	default:
		return nil, fmt.Errorf("a %s event cannot be encoded", e.Type)
	}
	var frame bytes.Buffer
	frame.WriteString("data: ")
	if err := encodeJSON(&frame, payload); err != nil {
		return nil, err
	}
	if frame.Len()-1 > MaxStreamEventSize {
		return nil, &Error{Code: CodePayloadTooLarge, Message: fmt.Sprintf("the encoded stream event is larger than %d bytes", MaxStreamEventSize)}
	}
	frame.WriteByte('\n')
	return frame.Bytes(), nil
}

// StreamDecoder reads chat stream events as they arrive. Bad input never stops it: it is reported as a
// malformed event.
//
// The code and the message of an error event can come from the model server. Replace both before they go to the
// browser, because the code is then not our decision, and some servers repeat a part of the API key in the message.
type StreamDecoder struct {
	// OnUpstreamError receives only the untrusted code and type of an upstream error for server-side diagnostics.
	OnUpstreamError func(code, kind json.RawMessage)
	// OnData observes each bounded SSE event before wire-specific decoding.
	OnData              func([]byte)
	reader              *bufio.Reader
	line                []byte
	data                []byte
	tooLarge            bool
	afterFirstLine      bool
	afterCarriageReturn bool
	ended               bool
}

// NewStreamDecoder returns a decoder for the body of a chat response.
func NewStreamDecoder(body io.Reader) *StreamDecoder {
	return &StreamDecoder{reader: bufio.NewReader(body)}
}

// Next returns the next event as soon as it is complete. It returns io.EOF after the last event, and passes
// on every other read error, such as a canceled context.
func (d *StreamDecoder) Next() (StreamEvent, error) {
	data, tooLarge, err := d.NextData()
	switch {
	case err != nil:
		return StreamEvent{}, err
	case tooLarge:
		return StreamEvent{Type: EventMalformed, Reason: MalformedTooLarge}, nil
	}
	event := d.parseStreamData(data)
	d.ended = d.ended || event.Type == EventDone || event.Type == EventError
	return event, nil
}

// NextData returns the data of the next event as it is, for a stream of another shape than chat chunks. tooLarge is
// true for an event over MaxStreamEventSize, whose data is dropped. The errors are those of Next.
func (d *StreamDecoder) NextData() (data []byte, tooLarge bool, err error) {
	for !d.ended {
		char, err := d.reader.ReadByte()
		if errors.Is(err, io.EOF) {
			// the server did not close the last event with a blank line
			d.ended = true
			d.endLine()
			if data, tooLarge := d.endEvent(); tooLarge || len(data) > 0 {
				return data, tooLarge, nil
			}
			break
		}
		if err != nil {
			return nil, false, err
		}
		closesCRLF := char == '\n' && d.afterCarriageReturn
		d.afterCarriageReturn = char == '\r'
		switch {
		case closesCRLF:
		case char != '\n' && char != '\r':
			d.addToLine(char)
		case len(d.line) > 0:
			d.endLine()
		default:
			if data, tooLarge := d.endEvent(); tooLarge || len(data) > 0 {
				return data, tooLarge, nil
			}
		}
	}
	return nil, false, io.EOF
}

func (d *StreamDecoder) addToLine(char byte) {
	if len(d.line)+len(d.data) >= MaxStreamEventSize {
		d.tooLarge = true
		d.data = nil
	}
	if d.tooLarge {
		// an oversized event is dropped, but its lines must still count as not blank
		d.line = append(d.line[:0], ':')
		return
	}
	d.line = append(d.line, char)
}

func (d *StreamDecoder) endLine() {
	line := d.line
	if !d.afterFirstLine {
		d.afterFirstLine = true
		line = bytes.TrimPrefix(line, []byte("\uFEFF"))
	}
	if value, ok := bytes.CutPrefix(line, []byte("data:")); ok {
		if len(d.data) > 0 {
			d.data = append(d.data, '\n')
		}
		d.data = append(d.data, bytes.TrimPrefix(value, []byte(" "))...)
	}
	d.line = d.line[:0]
}

func (d *StreamDecoder) endEvent() (data []byte, tooLarge bool) {
	data, tooLarge = d.data, d.tooLarge
	d.data, d.tooLarge = nil, false
	if !tooLarge && len(data) > 0 && d.OnData != nil {
		d.OnData(data)
	}
	return data, tooLarge
}

func (d *StreamDecoder) parseStreamData(data []byte) StreamEvent {
	if string(bytes.Trim(data, " \t\n")) == "[DONE]" {
		return StreamEvent{Type: EventDone}
	}
	if !json.Valid(data) {
		return StreamEvent{Type: EventMalformed, Reason: MalformedJSON}
	}
	frame, ok := readObject(data)
	if !ok {
		return StreamEvent{Type: EventMalformed, Reason: MalformedShape}
	}
	if upstream := frame["error"]; isPresent(upstream) {
		if d.OnUpstreamError != nil {
			fields, _ := readObject(upstream)
			d.OnUpstreamError(fields["code"], fields["type"])
		}
		return StreamEvent{Type: EventError, Error: readStreamError(upstream)}
	}
	chunk, ok := readChunk(frame)
	if !ok {
		return StreamEvent{Type: EventMalformed, Reason: MalformedShape}
	}
	return StreamEvent{Type: EventChunk, Chunk: &chunk}
}

func readStreamError(raw json.RawMessage) *Error {
	var known Error
	if json.Unmarshal(raw, &known) == nil && known.Message != "" {
		if _, ok := statusByCode[known.Code]; ok {
			return &known
		}
	}
	message := readText(raw)
	if fields, ok := readObject(raw); ok {
		message = readText(fields["message"])
	}
	if message == "" {
		message = "The model server reported an error"
	}
	return &Error{Code: CodeUpstreamError, Message: message}
}

// the readers below return false for a frame that cannot be used. metadata of a wrong type is left out,
// while content, reasoning and arguments of a wrong type reject the frame, because dropping them would
// silently change the answer. src/contracts/stream.ts applies the same rules. the fields are read one by
// one, because json.Unmarshal rejects the whole frame for one field of a wrong type.

func readChunk(frame map[string]json.RawMessage) (ChatChunk, bool) {
	chunk := ChatChunk{ID: readText(frame["id"]), Model: readText(frame["model"]), Usage: readUsage(frame["usage"])}
	if !isPresent(frame["choices"]) {
		chunk.Choices = List[ChatChoice]{}
		return chunk, chunk.Usage != nil
	}
	choices, ok := readArray(frame["choices"], readChoice)
	chunk.Choices = choices
	return chunk, ok
}

func readChoice(raw json.RawMessage) (ChatChoice, bool) {
	fields, ok := readObject(raw)
	if !ok {
		return ChatChoice{}, false
	}
	var choice ChatChoice
	if index := readCount(fields["index"]); index != nil {
		choice.Index = *index
	}
	if reason := readText(fields["finish_reason"]); reason != "" {
		choice.FinishReason = &reason
	}
	if isPresent(fields["delta"]) {
		choice.Delta, ok = readDelta(fields["delta"])
	}
	return choice, ok
}

func readDelta(raw json.RawMessage) (ChatDelta, bool) {
	fields, ok := readObject(raw)
	if !ok {
		return ChatDelta{}, false
	}
	reasoningField := "reasoning_content"
	if !isPresent(fields[reasoningField]) {
		reasoningField = "reasoning"
	}
	content, contentOK := readOptionalString(fields["content"])
	reasoning, reasoningOK := readOptionalString(fields[reasoningField])
	refusal, refusalOK := readOptionalString(fields["refusal"])
	calls, callsOK := readArray(fields["tool_calls"], readToolCallDelta)
	return ChatDelta{Content: content, ReasoningContent: reasoning, ReasoningDetails: fields["reasoning_details"], Refusal: refusal, ToolCalls: calls},
		contentOK && reasoningOK && refusalOK && callsOK
}

func readToolCallDelta(raw json.RawMessage) (ToolCallDelta, bool) {
	fields, ok := readObject(raw)
	if !ok {
		return ToolCallDelta{}, false
	}
	call := ToolCallDelta{Index: readCount(fields["index"]), ID: readText(fields["id"])}
	if !isPresent(fields["function"]) {
		return call, true
	}
	function, ok := readObject(fields["function"])
	if !ok {
		return ToolCallDelta{}, false
	}
	arguments, ok := readOptionalString(function["arguments"])
	if _, isObject := readObject(function["arguments"]); isObject {
		// some servers send the arguments as an object instead of JSON text
		var compact bytes.Buffer
		ok = json.Compact(&compact, function["arguments"]) == nil
		text := compact.String()
		arguments = &text
	}
	if name := readText(function["name"]); name != "" || arguments != nil {
		call.Function = &FunctionDelta{Name: name, Arguments: arguments}
	}
	return call, ok
}

func readUsage(raw json.RawMessage) *ChatUsage {
	fields, _ := readObject(raw)
	prompt, completion := readCount(fields["prompt_tokens"]), readCount(fields["completion_tokens"])
	if prompt == nil || completion == nil {
		return nil
	}
	total := *prompt + *completion
	if reported := readCount(fields["total_tokens"]); reported != nil {
		total = *reported
	}
	return &ChatUsage{PromptTokens: *prompt, CompletionTokens: *completion, TotalTokens: total}
}

func isPresent(raw json.RawMessage) bool {
	return len(raw) > 0 && string(raw) != "null"
}

func readObject(raw json.RawMessage) (map[string]json.RawMessage, bool) {
	var fields map[string]json.RawMessage
	err := json.Unmarshal(raw, &fields)
	return fields, err == nil && fields != nil
}

func readArray[T any](raw json.RawMessage, read func(json.RawMessage) (T, bool)) ([]T, bool) {
	if !isPresent(raw) {
		return nil, true
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return nil, false
	}
	result := make([]T, 0, len(items))
	for _, item := range items {
		value, ok := read(item)
		if !ok {
			return nil, false
		}
		result = append(result, value)
	}
	return result, true
}

func readOptionalString(raw json.RawMessage) (*string, bool) {
	if !isPresent(raw) {
		return nil, true
	}
	var text string
	if json.Unmarshal(raw, &text) != nil {
		return nil, false
	}
	return &text, true
}

// readText returns "" for a value that is absent or not a string.
func readText(raw json.RawMessage) string {
	text, _ := readOptionalString(raw)
	if text == nil {
		return ""
	}
	return *text
}

// readCount returns nil for a value that is not a whole number from 0 up.
func readCount(raw json.RawMessage) *int64 {
	var number float64
	if !isPresent(raw) || json.Unmarshal(raw, &number) != nil {
		return nil
	}
	// from 1<<53 up a float64 cannot hold every whole number
	if number < 0 || number >= 1<<53 || number != math.Trunc(number) {
		return nil
	}
	count := int64(number)
	return &count
}
