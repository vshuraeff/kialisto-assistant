package plugin

import (
	"encoding/json"
	"io"
	"maps"
	"slices"
	"strings"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

type responsesStream struct {
	decoder        *contract.StreamDecoder
	failure        func(code, kind, message string) *contract.Error
	model, context string
	id, served     string
	lastTextIndex  *int64
	calls          map[int64]*responseStreamCall
	callBytes      int
	reasoning      map[string]responseReasoning
	reasoningBytes int
	pending        []contract.StreamEvent
}

type responseStreamCall struct {
	itemID, callID, name string
	arguments            strings.Builder
	complete             bool
}

type responseOutputItem struct {
	Type             string            `json:"type"`
	ID               string            `json:"id"`
	CallID           string            `json:"call_id"`
	Name             string            `json:"name"`
	Arguments        *string           `json:"arguments"`
	Status           string            `json:"status"`
	Phase            string            `json:"phase"`
	EncryptedContent string            `json:"encrypted_content"`
	Content          []responseContent `json:"content"`
}

type responseContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type responseEnd struct {
	ID     string               `json:"id"`
	Model  string               `json:"model"`
	Output []responseOutputItem `json:"output"`
	Error  struct {
		Code    string          `json:"code"`
		Type    json.RawMessage `json:"type"`
		Message json.RawMessage `json:"message"`
	} `json:"error"`
	IncompleteDetails struct {
		Reason string `json:"reason"`
	} `json:"incomplete_details"`
	Usage *struct {
		InputTokens  int64 `json:"input_tokens"`
		OutputTokens int64 `json:"output_tokens"`
		TotalTokens  int64 `json:"total_tokens"`
	} `json:"usage"`
}

func newResponsesStream(body io.Reader, request contract.ChatRequest) *responsesStream {
	return &responsesStream{
		decoder: contract.NewStreamDecoder(body), model: request.Model, context: stateContext(request),
		calls:     make(map[int64]*responseStreamCall),
		reasoning: make(map[string]responseReasoning),
	}
}

func (s *responsesStream) next() (contract.StreamEvent, error) {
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

func (s *responsesStream) read(data []byte) *contract.Error {
	var frame struct {
		Type        string              `json:"type"`
		Code        string              `json:"code"`
		Message     json.RawMessage     `json:"message"`
		Delta       *string             `json:"delta"`
		Arguments   *string             `json:"arguments"`
		ItemID      string              `json:"item_id"`
		OutputIndex *int64              `json:"output_index"`
		Item        *responseOutputItem `json:"item"`
		Response    *responseEnd        `json:"response"`
	}
	if json.Unmarshal(data, &frame) != nil {
		s.malformed(contract.MalformedJSON)
		return nil
	}
	switch frame.Type {
	case "response.created":
		if frame.Response != nil {
			s.id, s.served = frame.Response.ID, frame.Response.Model
		}
	case "response.output_text.delta", "response.reasoning_summary_text.delta":
		if frame.Delta == nil {
			s.malformed(contract.MalformedShape)
			return nil
		}
		if frame.Type == "response.reasoning_summary_text.delta" {
			s.push(s.chunk(contract.ChatDelta{ReasoningContent: frame.Delta}, nil))
			return nil
		}
		text := *frame.Delta
		if frame.OutputIndex != nil && s.lastTextIndex != nil && *frame.OutputIndex > 0 && *frame.OutputIndex-1 == *s.lastTextIndex {
			text = responseTextSeparator + text
		}
		s.lastTextIndex = frame.OutputIndex
		s.push(s.chunk(contract.ChatDelta{Content: &text}, nil))
	case "response.output_item.added", "response.output_item.done":
		if frame.Item == nil || frame.OutputIndex == nil || *frame.OutputIndex < 0 {
			s.malformed(contract.MalformedShape)
			return nil
		}
		if frame.Item.refused() {
			return declined()
		}
		if frame.Item.Type == "function_call" {
			return s.functionItem(*frame.OutputIndex, frame.Item, frame.Type == "response.output_item.done")
		}
		// the earlier item can carry incomplete ciphertext, so keep only a finished reasoning item.
		if frame.Type == "response.output_item.done" && frame.Item.Type == "reasoning" && s.reasoning != nil {
			part := frame.Item.reasoningItem()
			if part.valid() {
				s.reasoningBytes += len(data)
				if s.reasoningBytes > contract.MaxProviderStateSize {
					s.reasoning = nil
				} else {
					s.reasoning[part.ID] = part
				}
			}
		}
	case "response.function_call_arguments.delta", "response.function_call_arguments.done":
		piece := frame.Delta
		if frame.Type == "response.function_call_arguments.done" {
			piece = frame.Arguments
		}
		if frame.OutputIndex == nil || frame.ItemID == "" || piece == nil {
			s.malformed(contract.MalformedShape)
			return nil
		}
		call := s.calls[*frame.OutputIndex]
		if call == nil || (call.itemID != "" && call.itemID != frame.ItemID) || call.complete {
			s.malformed(contract.MalformedShape)
			return nil
		}
		if call.itemID == "" {
			call.itemID = frame.ItemID
			s.callBytes += len(frame.ItemID)
		}
		return s.callArguments(call, *piece, frame.Type == "response.function_call_arguments.done")
	case "response.refusal.delta", "response.refusal.done":
		return declined()
	case "error", "response.failed":
		code, kind, message := frame.Code, frame.Type, frame.Message
		if frame.Type == "response.failed" {
			code = ""
			if frame.Response != nil {
				code = frame.Response.Error.Code
				message = frame.Response.Error.Message
				if errorType := jsonText(frame.Response.Error.Type); errorType != "" {
					kind = errorType
				}
			}
		}
		if s.failure != nil {
			if problem := s.failure(code, kind, jsonText(message)); problem != nil {
				return problem
			}
		}
		return responsesStreamError(code)
	case "response.completed", "response.incomplete":
		if frame.Response == nil {
			s.malformed(contract.MalformedShape)
			return nil
		}
		return s.finish(frame.Response, frame.Type == "response.incomplete")
	}
	return nil
}

func (s *responsesStream) functionItem(index int64, item *responseOutputItem, done bool) *contract.Error {
	call := s.calls[index]
	switch {
	case item.CallID == "" || item.Name == "":
		s.malformed(contract.MalformedShape)
		return nil
	case call == nil:
		if len(s.calls) >= maxHeldCalls {
			return callsTooLarge()
		}
		call = &responseStreamCall{itemID: item.ID, callID: item.CallID, name: item.Name}
		s.callBytes += callOverhead + len(item.ID) + len(item.CallID) + len(item.Name)
		if s.callBytes > contract.MaxStreamEventSize {
			return callsTooLarge()
		}
		s.calls[index] = call
	case !done || (call.itemID != "" && item.ID != "" && call.itemID != item.ID) ||
		call.callID != item.CallID || call.name != item.Name:
		s.malformed(contract.MalformedShape)
		return nil
	}
	if call.itemID == "" && item.ID != "" {
		call.itemID = item.ID
		s.callBytes += len(item.ID)
		if s.callBytes > contract.MaxStreamEventSize {
			return callsTooLarge()
		}
	}
	call.complete = done && item.Status != "incomplete" && item.Status != "in_progress"
	if item.Arguments != nil {
		return s.callArguments(call, *item.Arguments, done)
	}
	return nil
}

func (s *responsesStream) callArguments(call *responseStreamCall, piece string, full bool) *contract.Error {
	if full {
		s.callBytes -= call.arguments.Len()
		call.arguments.Reset()
	}
	s.callBytes += len(piece)
	if s.callBytes > contract.MaxStreamEventSize {
		return callsTooLarge()
	}
	call.arguments.WriteString(piece)
	return nil
}

func (s *responsesStream) finish(response *responseEnd, incomplete bool) *contract.Error {
	if response.ID != "" {
		s.id = response.ID
	}
	if response.Model != "" {
		s.served = response.Model
	}
	reason := "stop"
	for _, item := range response.Output {
		if item.refused() {
			return declined()
		}
	}
	if incomplete {
		switch response.IncompleteDetails.Reason {
		case "max_output_tokens":
			reason = "length"
		case "content_filter":
			reason = "content_filter"
		default:
			return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model provider stopped before finishing the answer."}
		}
	}
	// a truncated response may have cut a function call even when its partial arguments look complete.
	if !incomplete {
		// the final response contains the complete snapshot of any changes streamed as deltas.
		if response.Output != nil {
			for index, item := range response.Output {
				if item.Type != "function_call" {
					continue
				}
				if problem := s.functionItem(int64(index), &item, true); problem != nil {
					return problem
				}
			}
		}
		for _, index := range slices.Sorted(maps.Keys(s.calls)) {
			call := s.calls[index]
			args := call.arguments.String()
			if !call.complete || !isJSONObject(args) ||
				(response.Output != nil && (index >= int64(len(response.Output)) || response.Output[index].Type != "function_call")) {
				return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model wrote incomplete or invalid tool arguments."}
			}
			reason = "tool_calls"
			s.push(s.chunk(contract.ChatDelta{ToolCalls: []contract.ToolCallDelta{{
				Index: &index, ID: call.callID,
				Function: &contract.FunctionDelta{Name: call.name, Arguments: &args},
			}}}, nil))
		}
	}
	chunk := s.chunk(contract.ChatDelta{}, &reason)
	if usage := response.Usage; usage != nil {
		chunk.Usage = &contract.ChatUsage{
			PromptTokens: usage.InputTokens, CompletionTokens: usage.OutputTokens, TotalTokens: usage.TotalTokens,
		}
	}
	s.push(chunk)
	if !incomplete {
		if state := s.state(response.Output); state != "" {
			s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventState, ProviderState: state})
		}
	}
	s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventDone})
	return nil
}

func (i responseOutputItem) refused() bool {
	return slices.ContainsFunc(i.Content, func(part responseContent) bool { return part.Type == "refusal" })
}

func (i responseOutputItem) reasoningItem() responseReasoning {
	return responseReasoning{Type: "reasoning", ID: i.ID, EncryptedContent: i.EncryptedContent, Summary: []responseSummary{}}
}

func (s *responsesStream) chunk(delta contract.ChatDelta, reason *string) *contract.ChatChunk {
	return &contract.ChatChunk{
		ID: s.id, Model: s.served, Choices: contract.List[contract.ChatChoice]{{Delta: delta, FinishReason: reason}},
	}
}

func (s *responsesStream) push(chunk *contract.ChatChunk) {
	s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventChunk, Chunk: chunk})
}

func (s *responsesStream) malformed(reason contract.MalformedReason) {
	s.pending = append(s.pending, contract.StreamEvent{Type: contract.EventMalformed, Reason: reason})
}

func (s *responsesStream) state(output []responseOutputItem) string {
	state := providerState{Provider: responsesProvider, Model: s.model, Context: s.context}
	keepsContext := false
	for index, item := range output {
		var saved any
		switch item.Type {
		case "reasoning":
			part, found := s.reasoning[item.ID]
			if !found {
				part = item.reasoningItem()
			}
			if !part.valid() {
				return ""
			}
			keepsContext = true
			saved = part
		case "message":
			var text strings.Builder
			for _, part := range item.Content {
				if part.Type != "output_text" {
					return ""
				}
				text.WriteString(part.Text)
			}
			if !responseItemID.MatchString(item.ID) || !validResponsePhase(item.Phase) {
				return ""
			}
			keepsContext = keepsContext || item.Phase != ""
			saved = responseStateText{Type: "message", ID: item.ID, Text: text.String(), Phase: item.Phase}
		case "function_call":
			call := s.calls[int64(index)]
			if call == nil || !responseItemID.MatchString(call.itemID) {
				return ""
			}
			saved = responseCall{Type: "function_call", ID: call.itemID, CallID: call.callID, Name: call.name, Arguments: call.arguments.String()}
		default:
			return ""
		}
		data, err := json.Marshal(saved)
		if err != nil {
			return ""
		}
		state.Content = append(state.Content, data)
	}
	if !keepsContext {
		return ""
	}
	data, err := json.Marshal(state)
	if err != nil || len(data) > contract.MaxProviderStateSize {
		return ""
	}
	return string(data)
}

func responsesStreamError(code string) *contract.Error {
	if code == "insufficient_quota" || code == "billing_error" || slices.Contains(billingCodes, code) {
		spec, ok := catalogSpec(responsesProvider)
		if ok {
			return noCredit(spec.label)
		}
	}
	switch code {
	case "rate_limit_exceeded", "rate_limit_error", "slow_down":
		return rateLimited()
	case "server_is_overloaded", "overloaded_error":
		return overloaded()
	case "invalid_api_key", "authentication_error", "permission_error", "insufficient_permissions":
		return &contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The model endpoint rejected authentication."}
	default:
		return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint reported an error during the turn."}
	}
}
