package plugin

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"strings"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// the Messages API of Anthropic. The browser speaks chat completions with every provider, so the request and the stream
// are converted here.

const (
	// the version of the API whose request and stream are converted here
	anthropicVersion = "2023-06-01"
	// the answer limit of a request that sets none, lowered to the limit of the model when the model list reports it
	messagesMaxTokens = 64000
	stateProvider     = "anthropic"
)

type messagesRequest struct {
	Model      string              `json:"model"`
	MaxTokens  int                 `json:"max_tokens"`
	System     []messagesBlock     `json:"system,omitempty"`
	Messages   []messagesTurn      `json:"messages"`
	Tools      []messagesTool      `json:"tools,omitempty"`
	ToolChoice *messagesToolChoice `json:"tool_choice,omitempty"`
	Stream     bool                `json:"stream"`
}

type messagesToolChoice struct {
	Type string `json:"type"`
}

type messagesTurn struct {
	Role    contract.Role   `json:"role"`
	Content []messagesBlock `json:"content"`
}

type messagesTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"input_schema"`
	// the input streams as the model writes it, and it is checked here instead of by the API
	EagerInputStreaming bool `json:"eager_input_streaming"`
}

type cacheControl struct {
	Type string `json:"type"`
}

// messagesBlock is a content block. raw is a block of a provider state, which goes out as it was received.
type messagesBlock struct {
	raw          json.RawMessage
	Type         string          `json:"type"`
	Text         string          `json:"text,omitempty"`
	ID           string          `json:"id,omitempty"`
	Name         string          `json:"name,omitempty"`
	Input        json.RawMessage `json:"input,omitempty"`
	ToolUseID    string          `json:"tool_use_id,omitempty"`
	Content      string          `json:"content,omitempty"`
	CacheControl *cacheControl   `json:"cache_control,omitempty"`
}

func (b messagesBlock) MarshalJSON() ([]byte, error) {
	if b.raw != nil {
		return b.raw, nil
	}
	type fields messagesBlock
	return json.Marshal(fields(b))
}

// providerState is the providerState of an assistant message: the content blocks of the answer as the API gave them,
// for the model that wrote them, and the stateContext of the request. The stream writes it and replayBlocks reads it
// strictly, by the fields below.
type providerState struct {
	Provider string            `json:"provider"`
	Model    string            `json:"model"`
	Context  string            `json:"context"`
	Content  []json.RawMessage `json:"content"`
}

// stateContext is a hash of the system prompt and the tools of a request. A state goes back only with the same ones:
// the API can bind a thinking block to what came before it, and refuses the request after a change, such as another
// mode of the assistant, which would cost a refused request in each later turn.
func stateContext(request contract.ChatRequest) string {
	hash := sha256.New()
	encoder := json.NewEncoder(hash)
	for _, message := range request.Messages {
		if message.Role == contract.RoleSystem && message.Content != nil && *message.Content != "" {
			encoder.Encode(*message.Content)
		}
	}
	encoder.Encode(request.Tools)
	return hex.EncodeToString(hash.Sum(nil))
}

// the blocks of a provider state, each with only these fields
type (
	thinkingBlock struct {
		Type      string `json:"type"`
		Thinking  string `json:"thinking"`
		Signature string `json:"signature"`
	}
	redactedThinkingBlock struct {
		Type string `json:"type"`
		Data string `json:"data"`
	}
	textBlock struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	toolUseBlock struct {
		Type  string          `json:"type"`
		ID    string          `json:"id"`
		Name  string          `json:"name"`
		Input json.RawMessage `json:"input"`
	}
)

// startMessages sends the chat to the Messages API. When the API refuses a request with replayed blocks, which it does
// when an earlier part of the conversation changed after a thinking block, it sends the chat once more without them.
func (m *modelEndpoint) startMessages(ctx context.Context, request contract.ChatRequest, models []contract.Model) (*http.Response, *contract.Error) {
	maxTokens := request.MaxTokens
	if maxTokens == 0 {
		maxTokens = messagesMaxTokens
		index := slices.IndexFunc(models, func(model contract.Model) bool { return model.ID == request.Model })
		if index >= 0 && models[index].MaxOutputTokens > 0 {
			maxTokens = min(maxTokens, models[index].MaxOutputTokens)
		}
	}
	for replay := true; ; replay = false {
		body, replayed := messagesBody(request, maxTokens, replay)
		data, err := json.Marshal(body)
		if err != nil {
			return nil, &contract.Error{Code: contract.CodeInternal, Message: "internal error"}
		}
		if len(data) > chatBodyLimit {
			return nil, chatTooLarge()
		}
		response, problem := m.send(ctx, http.MethodPost, "messages", nil, "text/event-stream", bytes.NewReader(data))
		if problem != nil {
			return nil, problem
		}
		if response.StatusCode == http.StatusBadRequest && replayed {
			m.failure(ctx, response, "messages")
			response.Body.Close()
			continue
		}
		if problem = m.statusProblem(ctx, response, "messages"); problem != nil {
			return nil, problem
		}
		return response, nil
	}
}

// messagesBody converts a chat request. The system messages become the system prompt, whose last block is cached, and a
// tool message becomes a tool_result block in the user turn after the assistant turn, before any text of that turn.
// Turns of the same role are joined, and empty texts are left out, as the API refuses both. With replay, an assistant
// message whose provider state belongs to the model and the stateContext of the request, and agrees with the message,
// is sent as the state holds it.
func messagesBody(request contract.ChatRequest, maxTokens int, replay bool) (body messagesRequest, replayed bool) {
	body = messagesRequest{Model: request.Model, MaxTokens: maxTokens, Messages: []messagesTurn{}, Stream: true}
	context := stateContext(request)
	add := func(role contract.Role, blocks ...messagesBlock) {
		if len(blocks) == 0 {
			return
		}
		if len(body.Messages) == 0 || body.Messages[len(body.Messages)-1].Role != role {
			body.Messages = append(body.Messages, messagesTurn{Role: role})
		}
		turn := &body.Messages[len(body.Messages)-1]
		for _, block := range blocks {
			position := len(turn.Content)
			if block.Type == "tool_result" {
				position = slices.IndexFunc(turn.Content, func(other messagesBlock) bool { return other.Type != "tool_result" })
				if position < 0 {
					position = len(turn.Content)
				}
			}
			turn.Content = slices.Insert(turn.Content, position, block)
		}
	}
	for _, message := range request.Messages {
		text := ""
		if message.Content != nil {
			text = *message.Content
		}
		switch message.Role {
		case contract.RoleSystem:
			if text != "" {
				body.System = append(body.System, messagesBlock{Type: "text", Text: text})
			}
		case contract.RoleUser:
			if text != "" {
				add(contract.RoleUser, messagesBlock{Type: "text", Text: text})
			}
		case contract.RoleTool:
			add(contract.RoleUser, messagesBlock{Type: "tool_result", ToolUseID: message.ToolCallID, Content: text})
		case contract.RoleAssistant:
			if blocks, ok := replayBlocks(message, request.Model, context); ok && replay {
				replayed = true
				add(contract.RoleAssistant, blocks...)
				continue
			}
			var blocks []messagesBlock
			if text != "" {
				blocks = append(blocks, messagesBlock{Type: "text", Text: text})
			}
			for _, call := range message.ToolCalls {
				blocks = append(blocks, messagesBlock{Type: "tool_use", ID: call.ID, Name: call.Function.Name, Input: toolInput(call.Function.Arguments)})
			}
			add(contract.RoleAssistant, blocks...)
		}
	}
	if len(body.System) > 0 {
		body.System[len(body.System)-1].CacheControl = &cacheControl{Type: "ephemeral"}
	}
	for _, tool := range request.Tools {
		body.Tools = append(body.Tools, messagesTool{
			Name: tool.Function.Name, Description: tool.Function.Description,
			InputSchema: tool.Function.Parameters, EagerInputStreaming: true,
		})
	}
	// only with tools, as the API takes no tool_choice without them
	if len(body.Tools) > 0 {
		// "none" makes the last round of a turn answer in text. the API refuses a forced tool ("any" or "tool") while the
		// model thinks, which current models do, so "required" becomes "auto": the model may still answer without a tool
		choice := "auto"
		if request.ToolChoice == "none" {
			choice = "none"
		}
		body.ToolChoice = &messagesToolChoice{Type: choice}
	}
	return body, replayed
}

// toolInput gives the arguments that a model wrote as the object that the API needs. Arguments that are not an object
// become an empty object.
func toolInput(arguments string) json.RawMessage {
	if !isJSONObject(arguments) {
		return json.RawMessage("{}")
	}
	var compact bytes.Buffer
	if json.Compact(&compact, []byte(arguments)) != nil {
		return json.RawMessage("{}")
	}
	return compact.Bytes()
}

func isJSONObject(text string) bool {
	var object map[string]json.RawMessage
	return json.Unmarshal([]byte(text), &object) == nil && object != nil
}

// replayBlocks gives the blocks of the provider state of an assistant message. The state must be of the model and the
// context of the request, hold only the blocks of an answer, and agree with the message: the same text and the same
// tool calls, by id, name and input. Each block is read strictly and built again from its fields, so that nothing but those fields goes
// to the API: a key in another case, an unknown or a repeated key drops the state.
func replayBlocks(message contract.ChatMessage, model, context string) ([]messagesBlock, bool) {
	if message.ProviderState == "" {
		return nil, false
	}
	var state providerState
	if !readStrict(json.RawMessage(message.ProviderState), &state) || state.Provider != stateProvider || state.Model != model ||
		state.Context != context || len(state.Content) == 0 {
		return nil, false
	}
	var text strings.Builder
	var calls int
	blocks := make([]messagesBlock, 0, len(state.Content))
	for _, raw := range state.Content {
		var head struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &head) != nil {
			return nil, false
		}
		var block any
		switch head.Type {
		case "thinking":
			var thinking thinkingBlock
			if !readStrict(raw, &thinking) {
				return nil, false
			}
			block = thinking
		case "redacted_thinking":
			var redacted redactedThinkingBlock
			if !readStrict(raw, &redacted) {
				return nil, false
			}
			block = redacted
		case "text":
			var part textBlock
			if !readStrict(raw, &part) {
				return nil, false
			}
			text.WriteString(part.Text)
			block = part
		case "tool_use":
			var use toolUseBlock
			if !readStrict(raw, &use) || calls == len(message.ToolCalls) {
				return nil, false
			}
			call := message.ToolCalls[calls]
			calls++
			// the input goes out as the message has it, so it must say the same as the state
			stated := use.Input
			use.Input = toolInput(call.Function.Arguments)
			if use.ID != call.ID || use.Name != call.Function.Name || !sameJSON(stated, use.Input) {
				return nil, false
			}
			block = use
		default:
			return nil, false
		}
		data, err := json.Marshal(block)
		if err != nil {
			return nil, false
		}
		blocks = append(blocks, messagesBlock{raw: data})
	}
	content := ""
	if message.Content != nil {
		content = *message.Content
	}
	return blocks, text.String() == content && calls == len(message.ToolCalls)
}

// readStrict reads a JSON object into the struct that target points to. The object must have the key of the JSON tag
// of each field once, in that case, with a value other than null, and no other key.
func readStrict(raw json.RawMessage, target any) bool {
	fields := strictObject(raw)
	value := reflect.ValueOf(target).Elem()
	if len(fields) != value.NumField() || fields == nil {
		return false
	}
	for i := range value.NumField() {
		key, _, _ := strings.Cut(value.Type().Field(i).Tag.Get("json"), ",")
		if data := fields[key]; data == nil || string(data) == "null" || json.Unmarshal(data, value.Field(i).Addr().Interface()) != nil {
			return false
		}
	}
	return true
}

// strictObject reads one object without duplicate keys. The caller checks required and optional fields.
func strictObject(raw json.RawMessage) map[string]json.RawMessage {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil
	}
	fields := make(map[string]json.RawMessage)
	for decoder.More() {
		token, err := decoder.Token()
		key, isKey := token.(string)
		var value json.RawMessage
		if err != nil || !isKey || fields[key] != nil || decoder.Decode(&value) != nil {
			return nil
		}
		fields[key] = value
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim('}') {
		return nil
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return nil
	}
	return fields
}

// sameJSON tells whether two texts hold the same JSON value, as the browser reads them: an escape and its character
// are the same, and so are two numbers of the same float64, such as 1 and 1.0.
func sameJSON(a, b json.RawMessage) bool {
	var first, second any
	return json.Unmarshal(a, &first) == nil && json.Unmarshal(b, &second) == nil && reflect.DeepEqual(first, second)
}

// messagesStream converts the events of the Messages API to the events of a chat completions stream.
type messagesStream struct {
	decoder *contract.StreamDecoder
	failure func(code, kind, message string) *contract.Error
	// the model and the stateContext of the request, which the state records
	model, context string
	id, served     string
	pending        []contract.StreamEvent
	blocks         map[int64]*streamBlock
	calls          int64
	// the blocks of the tool calls from the first one without input on, until the stop reason tells whether the turn is
	// complete. The API starts each input as an empty object, so a call that the answer limit cut can look complete
	held  []*streamBlock
	usage contract.ChatUsage
	// a tool input that is not a JSON object
	invalidInput bool
	finished     bool
}

// streamBlock is a content block as it grows.
type streamBlock struct {
	kind, id, name string
	// a redacted_thinking block arrives whole
	raw                    json.RawMessage
	text, signature, input strings.Builder
}

type messagesUsage struct {
	InputTokens              int64 `json:"input_tokens"`
	CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
	CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
	OutputTokens             int64 `json:"output_tokens"`
}

func newMessagesStream(body io.Reader, request contract.ChatRequest) *messagesStream {
	return &messagesStream{
		decoder: contract.NewStreamDecoder(body), model: request.Model, context: stateContext(request), blocks: map[int64]*streamBlock{},
	}
}

func (s *messagesStream) next() (contract.StreamEvent, error) {
	for len(s.pending) == 0 {
		data, tooLarge, err := s.decoder.NextData()
		switch {
		case err != nil:
			return contract.StreamEvent{}, err
		case tooLarge:
			return contract.StreamEvent{Type: contract.EventMalformed, Reason: contract.MalformedTooLarge}, nil
		}
		if problem := s.read(data); problem != nil {
			return contract.StreamEvent{}, problem
		}
	}
	event := s.pending[0]
	s.pending = s.pending[1:]
	return event, nil
}

// read takes one event of the API. Its values are never passed on as an error text.
func (s *messagesStream) read(data []byte) *contract.Error {
	var frame struct {
		Type    string `json:"type"`
		Index   int64  `json:"index"`
		Message struct {
			ID    string        `json:"id"`
			Model string        `json:"model"`
			Usage messagesUsage `json:"usage"`
		} `json:"message"`
		ContentBlock json.RawMessage `json:"content_block"`
		Delta        struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			Thinking    string `json:"thinking"`
			Signature   string `json:"signature"`
			PartialJSON string `json:"partial_json"`
			StopReason  string `json:"stop_reason"`
		} `json:"delta"`
		Usage *messagesUsage `json:"usage"`
		Error struct {
			Type    string          `json:"type"`
			Code    json.RawMessage `json:"code"`
			Message json.RawMessage `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &frame) != nil {
		s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventMalformed, Reason: contract.MalformedJSON})
		return nil
	}
	block := s.blocks[frame.Index]
	switch frame.Type {
	case "message_start":
		s.id, s.served = frame.Message.ID, frame.Message.Model
		s.count(frame.Message.Usage)
	case "content_block_start":
		var head struct {
			Type     string `json:"type"`
			ID       string `json:"id"`
			Name     string `json:"name"`
			Text     string `json:"text"`
			Thinking string `json:"thinking"`
		}
		if json.Unmarshal(frame.ContentBlock, &head) != nil {
			s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventMalformed, Reason: contract.MalformedShape})
			return nil
		}
		block = &streamBlock{kind: head.Type, id: head.ID, name: head.Name}
		s.blocks[frame.Index] = block
		switch head.Type {
		case "redacted_thinking":
			block.raw = slices.Clone(frame.ContentBlock)
		case "text":
			s.addText(block, head.Text, false)
		case "thinking":
			s.addText(block, head.Thinking, true)
		}
	case "content_block_delta":
		if block == nil {
			s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventMalformed, Reason: contract.MalformedShape})
			return nil
		}
		switch frame.Delta.Type {
		case "text_delta":
			s.addText(block, frame.Delta.Text, false)
		case "thinking_delta":
			s.addText(block, frame.Delta.Thinking, true)
		case "signature_delta":
			block.signature.WriteString(frame.Delta.Signature)
		case "input_json_delta":
			block.input.WriteString(frame.Delta.PartialJSON)
		}
	case "content_block_stop":
		if block != nil && block.kind == "tool_use" {
			s.endCall(block)
		}
	case "message_delta":
		if frame.Usage != nil {
			s.count(*frame.Usage)
		}
		if frame.Delta.StopReason != "" && !s.finished {
			return s.finish(frame.Delta.StopReason)
		}
	case "message_stop":
		s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventDone})
	case "error":
		if s.failure != nil {
			if problem := s.failure(jsonText(frame.Error.Code), frame.Error.Type, jsonText(frame.Error.Message)); problem != nil {
				return problem
			}
		}
		return streamError(frame.Error.Type)
	}
	return nil
}

// count takes the usage of an event. The API counts from the start of the message, and a later event can leave out
// the input.
func (s *messagesStream) count(usage messagesUsage) {
	if input := usage.InputTokens + usage.CacheCreationInputTokens + usage.CacheReadInputTokens; input > 0 {
		s.usage.PromptTokens = input
	}
	s.usage.CompletionTokens = max(s.usage.CompletionTokens, usage.OutputTokens)
	s.usage.TotalTokens = s.usage.PromptTokens + s.usage.CompletionTokens
}

func (s *messagesStream) chunk(delta contract.ChatDelta, finish *string) *contract.ChatChunk {
	return &contract.ChatChunk{ID: s.id, Model: s.served, Choices: contract.List[contract.ChatChoice]{{Delta: delta, FinishReason: finish}}}
}

// addText adds a piece of a text or thinking block, which goes out at once.
func (s *messagesStream) addText(block *streamBlock, piece string, reasoning bool) {
	if piece == "" {
		return
	}
	block.text.WriteString(piece)
	delta := contract.ChatDelta{Content: &piece}
	if reasoning {
		delta = contract.ChatDelta{ReasoningContent: &piece}
	}
	s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventChunk, Chunk: s.chunk(delta, nil)})
}

// endCall sends a tool call whose input is a JSON object, or holds it back with an empty input. The input of another
// call is left out: a turn that the answer limit cut is still a turn, and any other turn with it ends with an error.
func (s *messagesStream) endCall(block *streamBlock) {
	input := block.input.String()
	empty := strings.TrimSpace(input) == ""
	if !empty && !isJSONObject(input) {
		s.invalidInput = true
		return
	}
	if empty || len(s.held) > 0 {
		s.held = append(s.held, block)
		return
	}
	s.sendCall(block)
}

func (s *messagesStream) sendCall(block *streamBlock) {
	index := s.calls
	s.calls++
	input := block.input.String()
	call := contract.ToolCallDelta{Index: &index, ID: block.id, Function: &contract.FunctionDelta{Name: block.name, Arguments: &input}}
	s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventChunk, Chunk: s.chunk(contract.ChatDelta{ToolCalls: []contract.ToolCallDelta{call}}, nil)})
}

func (s *messagesStream) finish(stopReason string) *contract.Error {
	reason := "stop"
	switch stopReason {
	case "refusal":
		return declined()
	case "tool_use":
		reason = "tool_calls"
	case "max_tokens", "model_context_window_exceeded":
		reason = "length"
	}
	if s.invalidInput && reason != "length" {
		return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model wrote tool arguments that are not valid JSON."}
	}
	// a call without input is complete unless the answer limit cut it, which only the last block of a turn can be. a cut
	// one is left out, and then the turn has no state, as the input of its block is no object
	for _, block := range s.held {
		if strings.TrimSpace(block.input.String()) == "" {
			if reason == "length" && block == s.blocks[slices.Max(slices.Collect(maps.Keys(s.blocks)))] {
				continue
			}
			block.input.WriteString("{}")
		}
		s.sendCall(block)
	}
	s.held = nil
	s.finished = true
	chunk := s.chunk(contract.ChatDelta{}, &reason)
	usage := s.usage
	chunk.Usage = &usage
	s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventChunk, Chunk: chunk})
	if state := s.state(); state != "" {
		s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventState, ProviderState: state})
	}
	return nil
}

// state gives the blocks of the answer for the next request, when the answer has thinking that the model should keep.
func (s *messagesStream) state() string {
	state := providerState{Provider: stateProvider, Model: s.model, Context: s.context}
	thinking := false
	for _, index := range slices.Sorted(maps.Keys(s.blocks)) {
		block := s.blocks[index]
		var raw []byte
		var err error
		switch block.kind {
		case "thinking":
			thinking = true
			raw, err = json.Marshal(thinkingBlock{"thinking", block.text.String(), block.signature.String()})
		case "redacted_thinking":
			thinking, raw = true, block.raw
		case "text":
			raw, err = json.Marshal(textBlock{"text", block.text.String()})
		case "tool_use":
			if !isJSONObject(block.input.String()) {
				return ""
			}
			raw, err = json.Marshal(toolUseBlock{"tool_use", block.id, block.name, json.RawMessage(block.input.String())})
		default:
			return ""
		}
		if err != nil {
			return ""
		}
		state.Content = append(state.Content, raw)
	}
	data, err := json.Marshal(state)
	// a state whose frame is over contract.MaxStreamEventSize is left out where the frame is encoded
	if !thinking || err != nil {
		return ""
	}
	return string(data)
}

// streamError names an error event of the API by its type.
func streamError(errorType string) *contract.Error {
	switch errorType {
	case "overloaded_error":
		return overloaded()
	case "rate_limit_error":
		return rateLimited()
	case "billing_error":
		spec, _ := catalogSpec(stateProvider)
		return noCredit(spec.label)
	case "authentication_error", "permission_error":
		return &contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The model endpoint rejected authentication."}
	default:
		return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint reported an error during the turn."}
	}
}
