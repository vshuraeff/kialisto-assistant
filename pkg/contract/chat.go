package contract

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
)

// the chat types use the snake_case names of the public OpenAI-compatible API. every other contract type
// uses camelCase.

// Role is the author of a chat message.
type Role string

const (
	RoleSystem    Role = "system"
	RoleUser      Role = "user"
	RoleAssistant Role = "assistant"
	RoleTool      Role = "tool"
)

// ToolCall is a call that the model made. Function.Arguments is the JSON text the model wrote, which can be
// invalid.
type ToolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"`
	Function FunctionCall `json:"function"`
}

// FunctionCall names the tool and holds its arguments.
type FunctionCall struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ChatMessage is one message of a chat request or of a stored conversation.
type ChatMessage struct {
	Role Role `json:"role"`
	// Content is nil only for an assistant message that holds nothing but tool calls.
	Content    *string    `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
	// ProviderState is the opaque state that the stream gave with the finish of this assistant message. The browser sends
	// it back unchanged.
	ProviderState string `json:"providerState,omitempty"`
}

// MaxProviderStateSize is the byte limit of a provider state.
const MaxProviderStateSize = 1 << 20

// ToolDefinition offers a tool to the model.
type ToolDefinition struct {
	Type     string             `json:"type"`
	Function FunctionDefinition `json:"function"`
}

// FunctionDefinition describes a tool. Parameters is a JSON Schema of type object.
type FunctionDefinition struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

// FixedPromptTokens estimates the system prompt and tool definitions. An invalid
// hint is ignored so it cannot prevent an otherwise valid chat.
type FixedPromptTokens int

func (n *FixedPromptTokens) UnmarshalJSON(data []byte) error {
	*n = 0
	if tokens, err := strconv.Atoi(string(data)); err == nil && tokens >= 0 && tokens <= 10_000_000 {
		*n = FixedPromptTokens(tokens)
	}
	return nil
}

// ChatRequest is the body of POST /v1/chat. The answer is always a stream.
type ChatRequest struct {
	// FixedPromptTokens is local to the assistant and is removed before forwarding.
	FixedPromptTokens FixedPromptTokens `json:"fixedPromptTokens,omitempty"`
	Messages          []ChatMessage     `json:"messages"`
	// Provider is an id from GET /v1/providers. Empty means the default provider.
	Provider string `json:"provider,omitempty"`
	// Model is an id from GET /v1/models. Empty means the default model.
	Model string           `json:"model,omitempty"`
	Tools []ToolDefinition `json:"tools,omitempty"`
	// ToolChoice is auto, none, required or empty.
	ToolChoice  string   `json:"tool_choice,omitempty"`
	Temperature *float64 `json:"temperature,omitempty"`
	MaxTokens   int      `json:"max_tokens,omitempty"`
}

var toolNamePattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

// Validate implements Request. It does not check that the model is allowed.
func (r *ChatRequest) Validate() error {
	if len(r.Messages) == 0 {
		return invalid("messages", "at least one message is required")
	}
	for i, message := range r.Messages {
		if err := message.validate(fmt.Sprintf("messages[%d]", i)); err != nil {
			return err
		}
	}
	for i, tool := range r.Tools {
		if err := tool.validate(fmt.Sprintf("tools[%d]", i)); err != nil {
			return err
		}
	}
	switch r.ToolChoice {
	case "", "auto", "none", "required":
	default:
		return invalid("tool_choice", "must be auto, none or required")
	}
	if r.Temperature != nil && (*r.Temperature < 0 || *r.Temperature > 2) {
		return invalid("temperature", "must be between 0 and 2")
	}
	if r.MaxTokens < 0 {
		return invalid("max_tokens", "must not be negative")
	}
	return nil
}

func (m ChatMessage) validate(path string) error {
	switch m.Role {
	case RoleSystem, RoleUser, RoleAssistant, RoleTool:
	default:
		return invalid(path+".role", "must be system, user, assistant or tool")
	}
	if m.Content == nil && len(m.ToolCalls) == 0 {
		return invalid(path+".content", "is required")
	}
	if len(m.ToolCalls) > 0 && m.Role != RoleAssistant {
		return invalid(path+".tool_calls", "is allowed only for the assistant role")
	}
	if m.ProviderState != "" && m.Role != RoleAssistant {
		return invalid(path+".providerState", "is allowed only for the assistant role")
	}
	if len(m.ProviderState) > MaxProviderStateSize {
		return invalid(path+".providerState", fmt.Sprintf("must be at most %d bytes", MaxProviderStateSize))
	}
	if (m.ToolCallID != "") != (m.Role == RoleTool) {
		return invalid(path+".tool_call_id", "is required for the tool role and not allowed for others")
	}
	for i, call := range m.ToolCalls {
		if call.ID == "" || call.Type != "function" || call.Function.Name == "" {
			return invalid(fmt.Sprintf("%s.tool_calls[%d]", path, i), "needs an id, the type function and a function name")
		}
	}
	return nil
}

func (t ToolDefinition) validate(path string) error {
	if t.Type != "function" {
		return invalid(path+".type", "must be function")
	}
	if !toolNamePattern.MatchString(t.Function.Name) {
		return invalid(path+".function.name", "must be 1 to 64 letters, digits, _ or -")
	}
	var schema struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(t.Function.Parameters, &schema); err != nil || schema.Type != "object" {
		return invalid(path+".function.parameters", "must be a JSON Schema of type object")
	}
	return nil
}

// ChatChunk holds the fields of a chat.completion.chunk frame that we use, normalized.
type ChatChunk struct {
	ID    string `json:"id,omitempty"`
	Model string `json:"model,omitempty"`
	// Choices is empty in a frame that carries only usage.
	Choices List[ChatChoice] `json:"choices"`
	Usage   *ChatUsage       `json:"usage,omitempty"`
}

// ChatChoice is one alternative of the answer. FinishReason is nil until the turn ends.
type ChatChoice struct {
	Index        int64     `json:"index"`
	Delta        ChatDelta `json:"delta"`
	FinishReason *string   `json:"finish_reason"`
}

// ChatDelta is the new part of an answer. Servers that name the reasoning field "reasoning" are normalized
// to reasoning_content.
type ChatDelta struct {
	// Only the backend reads OpenRouter's reasoning blocks. They travel to the browser inside provider state.
	ReasoningDetails json.RawMessage `json:"-"`
	Content          *string         `json:"content,omitempty"`
	ReasoningContent *string         `json:"reasoning_content,omitempty"`
	// Refusal is the text of a model that declined the request. It stays in the backend, which ends the turn with an
	// error instead.
	Refusal   *string         `json:"-"`
	ToolCalls []ToolCallDelta `json:"tool_calls,omitempty"`
}

// ToolCallDelta is a piece of a tool call. Local servers leave out the index, the id or both.
type ToolCallDelta struct {
	Index    *int64         `json:"index,omitempty"`
	ID       string         `json:"id,omitempty"`
	Function *FunctionDelta `json:"function,omitempty"`
}

// FunctionDelta is a piece of the tool name and arguments.
type FunctionDelta struct {
	Name      string  `json:"name,omitempty"`
	Arguments *string `json:"arguments,omitempty"`
}

// ChatUsage counts tokens. Many servers never send it.
type ChatUsage struct {
	PromptTokens     int64 `json:"prompt_tokens"`
	CompletionTokens int64 `json:"completion_tokens"`
	TotalTokens      int64 `json:"total_tokens"`
}
