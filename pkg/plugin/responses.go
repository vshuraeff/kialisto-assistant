package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const (
	responsesProvider     = "openai"
	responseTextSeparator = "\n\n"
)

var (
	responseItemID     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	responseCiphertext = regexp.MustCompile(`^[A-Za-z0-9+/_-]+={0,2}$`)
)

type responsesRequest struct {
	Model           string         `json:"model"`
	Instructions    string         `json:"instructions,omitempty"`
	Input           []any          `json:"input"`
	Tools           []responseTool `json:"tools,omitempty"`
	ToolChoice      string         `json:"tool_choice,omitempty"`
	MaxOutputTokens int            `json:"max_output_tokens,omitempty"`
	Temperature     *float64       `json:"temperature,omitempty"`
	Store           bool           `json:"store"`
	Stream          bool           `json:"stream"`
}

type responseTool struct {
	Type        string          `json:"type"`
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters"`
	Strict      bool            `json:"strict"`
}

type responseMessage struct {
	Type    string        `json:"type"`
	Role    contract.Role `json:"role"`
	Content string        `json:"content"`
}

type responseAssistantMessage struct {
	Type    string               `json:"type"`
	ID      string               `json:"id"`
	Role    contract.Role        `json:"role"`
	Status  string               `json:"status"`
	Phase   string               `json:"phase,omitempty"`
	Content []responseOutputText `json:"content"`
}

type responseOutputText struct {
	Type        string `json:"type"`
	Text        string `json:"text"`
	Annotations []any  `json:"annotations"`
	Logprobs    []any  `json:"logprobs"`
}

type responseCall struct {
	Type      string `json:"type"`
	ID        string `json:"id,omitempty"`
	CallID    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type responseCallOutput struct {
	Type   string `json:"type"`
	CallID string `json:"call_id"`
	Output string `json:"output"`
}

type responseReasoning struct {
	Type             string            `json:"type"`
	ID               string            `json:"id"`
	EncryptedContent string            `json:"encrypted_content"`
	Summary          []responseSummary `json:"summary"`
}

type responseSummary struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type responseStateText struct {
	Type  string `json:"type"`
	ID    string `json:"id"`
	Text  string `json:"text"`
	Phase string `json:"phase"`
}

func (m *modelEndpoint) startResponses(ctx context.Context, request contract.ChatRequest) (*http.Response, *contract.Error) {
	body, err := json.Marshal(responsesBody(request))
	if err != nil {
		return nil, &contract.Error{Code: contract.CodeInternal, Message: "internal error"}
	}
	if len(body) > chatBodyLimit {
		return nil, chatTooLarge()
	}
	return m.request(ctx, http.MethodPost, "responses", nil, "text/event-stream", bytes.NewReader(body))
}

func responsesBody(request contract.ChatRequest) responsesRequest {
	body := responsesRequest{
		Model: request.Model, Input: []any{}, MaxOutputTokens: request.MaxTokens, Temperature: request.Temperature,
		Store: false, Stream: true,
	}
	contextHash := stateContext(request)
	var instructions []string
	for _, message := range request.Messages {
		text := ""
		if message.Content != nil {
			text = *message.Content
		}
		switch message.Role {
		case contract.RoleSystem:
			if text != "" {
				instructions = append(instructions, text)
			}
		case contract.RoleUser:
			body.Input = append(body.Input, responseMessage{Type: "message", Role: contract.RoleUser, Content: text})
		case contract.RoleTool:
			body.Input = append(body.Input, responseCallOutput{
				Type: "function_call_output", CallID: shortCallID(message.ToolCallID), Output: text,
			})
		case contract.RoleAssistant:
			if replay, ok := replayResponse(message, request.Model, contextHash); ok {
				body.Input = append(body.Input, replay...)
				continue
			}
			if text != "" {
				body.Input = append(body.Input, responseMessage{Type: "message", Role: contract.RoleAssistant, Content: text})
			}
			for _, call := range message.ToolCalls {
				body.Input = append(body.Input, responseInputCall(call))
			}
		}
	}
	body.Instructions = strings.Join(instructions, "\n\n")
	for _, tool := range request.Tools {
		body.Tools = append(body.Tools, responseTool{
			Type: "function", Name: tool.Function.Name, Description: tool.Function.Description,
			Parameters: tool.Function.Parameters, Strict: false,
		})
	}
	if len(body.Tools) > 0 {
		body.ToolChoice = request.ToolChoice
		if body.ToolChoice == "" {
			body.ToolChoice = "auto"
		}
	}
	return body
}

func responseInputCall(call contract.ToolCall) responseCall {
	return responseCall{
		Type: "function_call", CallID: shortCallID(call.ID), Name: call.Function.Name,
		Arguments: string(toolInput(call.Function.Arguments)),
	}
}

// replayResponse accepts only assistant items. Text and calls must agree with the browser's message; the state
// supplies their original order and message phase as well as the encrypted reasoning.
func replayResponse(message contract.ChatMessage, model, contextHash string) ([]any, bool) {
	if message.ProviderState == "" {
		return nil, false
	}
	var state providerState
	if !readStrict(json.RawMessage(message.ProviderState), &state) || state.Provider != responsesProvider ||
		state.Model != model || state.Context != contextHash || len(state.Content) == 0 {
		return nil, false
	}
	items := make([]any, 0, len(state.Content))
	var text strings.Builder
	previousType := ""
	calls := 0
	for _, raw := range state.Content {
		var head struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &head) != nil {
			return nil, false
		}
		switch head.Type {
		case "reasoning":
			var reasoning responseReasoning
			if !readStrict(raw, &reasoning) || !reasoning.valid() {
				return nil, false
			}
			reasoning.Summary = []responseSummary{}
			items = append(items, reasoning)
		case "message":
			var part responseStateText
			if !readStrict(raw, &part) || !responseItemID.MatchString(part.ID) || !validResponsePhase(part.Phase) {
				return nil, false
			}
			if previousType == "message" {
				text.WriteString(responseTextSeparator)
			}
			text.WriteString(part.Text)
			items = append(items, responseAssistantMessage{
				Type: "message", ID: part.ID, Role: contract.RoleAssistant, Status: "completed", Phase: part.Phase,
				Content: []responseOutputText{{Type: "output_text", Text: part.Text, Annotations: []any{}, Logprobs: []any{}}},
			})
		case "function_call":
			var saved responseCall
			if !readStrict(raw, &saved) || !responseItemID.MatchString(saved.ID) || calls >= len(message.ToolCalls) {
				return nil, false
			}
			call := message.ToolCalls[calls]
			if saved.CallID != call.ID || saved.Name != call.Function.Name ||
				!isJSONObject(saved.Arguments) ||
				!sameJSON(json.RawMessage(saved.Arguments), json.RawMessage(call.Function.Arguments)) {
				return nil, false
			}
			input := responseInputCall(call)
			input.ID = saved.ID
			items = append(items, input)
			calls++
		default:
			return nil, false
		}
		previousType = head.Type
	}
	content := ""
	if message.Content != nil {
		content = *message.Content
	}
	return items, text.String() == content && calls == len(message.ToolCalls)
}

func (r responseReasoning) valid() bool {
	if len(r.ID) <= len("rs_") || !strings.HasPrefix(r.ID, "rs_") || !responseItemID.MatchString(r.ID) ||
		len(r.EncryptedContent) > contract.MaxProviderStateSize || !responseCiphertext.MatchString(r.EncryptedContent) || r.Summary == nil {
		return false
	}
	for _, part := range r.Summary {
		if part.Type != "summary_text" {
			return false
		}
	}
	return true
}

func validResponsePhase(phase string) bool {
	return phase == "" || phase == "commentary" || phase == "final_answer"
}
