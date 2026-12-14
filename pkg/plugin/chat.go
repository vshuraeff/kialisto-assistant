package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"slices"
	"strings"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func (a *App) chat(w http.ResponseWriter, r *http.Request) {
	login := strings.ToLower(strings.TrimSpace(backend.UserFromContext(r.Context()).Login))
	if !a.chats.tryAcquire(login) {
		writeError(w, &contract.Error{
			Code:    contract.CodeTooManyRequests,
			Message: "Too many chats are running. Wait for one to end or stop it.",
		})
		return
	}
	defer a.chats.release(login)
	ctx, cancel := context.WithTimeout(r.Context(), a.providers.timeout)
	defer cancel()
	var request contract.ChatRequest
	if err := contract.DecodeRequest(r.Body, chatBodyLimit, &request); err != nil {
		// JSON decoder errors may contain client-controlled field names.
		status, body := contract.ToErrorResponse(err)
		if body.Error.Code == contract.CodeInvalidRequest {
			body.Error.Message = "The chat request is invalid."
			body.Error.Field = ""
		}
		writeJSON(w, status, body)
		return
	}
	endpoint, problem := a.providers.lookup(request.Provider)
	if problem != nil {
		writeError(w, problem)
		return
	}
	catalog := endpoint.discoverList(ctx, false)
	models := catalog.models
	request.Model, problem = endpoint.selectModel(request.Model, catalog)
	if problem != nil {
		writeError(w, problem)
		return
	}
	if problem := endpoint.ollamaPickProblem(ctx, request.Model, models); problem != nil {
		writeError(w, problem)
		return
	}
	ctx, finishUsage := a.account(ctx, r, "chat")
	defer finishUsage()
	callCtx, call := withUpstreamCall(ctx, request.Model, models)
	call.fixedPromptTokens = int(request.FixedPromptTokens)
	response, problem := endpoint.startChat(callCtx, request, models)
	if problem == errUpstreamMissing && !catalog.missingRoutes(problem) {
		// the model list came from the same base URL, so the model is missing and not the server.
		// some servers still list a model that they retired.
		problem = modelNotOffered(request.Model, " any more")
	}
	if problem != nil {
		writeError(w, problem)
		return
	}
	defer response.Body.Close()
	contentType, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || contentType != "text/event-stream" {
		writeError(w, &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint did not return an event stream."})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	endpoint.streamChat(r.Context(), w, endpoint.chatStream(response.Body, request))
}

func (m *modelEndpoint) ollamaPickProblem(ctx context.Context, id string, models []contract.Model) *contract.Error {
	if m.isOllama() {
		if i := slices.IndexFunc(models, func(model contract.Model) bool { return model.ID == id }); i >= 0 {
			if model := m.discoverOllamaPick(ctx, models[i]); model.Incompatible {
				return incompatiblePick(model.ID, models)
			}
		}
	}
	return nil
}

func incompatiblePick(id string, models []contract.Model) *contract.Error {
	for _, other := range models {
		// An unprobed model is still selectable even when the picker does not suggest it.
		if other.ID != id && !other.Incompatible {
			return errModelIncompatible
		}
	}
	return errNoCompatibleModels
}

func (m *modelEndpoint) startChat(ctx context.Context, request contract.ChatRequest, models []contract.Model) (*http.Response, *contract.Error) {
	request.FixedPromptTokens = 0
	if len(request.Tools) > 0 {
		ctx = context.WithValue(ctx, toolRequestKey{}, true)
	}
	switch m.spec.wire {
	case wireResponses:
		return m.startResponses(ctx, request)
	case wireMessages:
		return m.startMessages(ctx, request, models)
	default:
		return m.startCompletions(ctx, request)
	}
}

func (m *modelEndpoint) chatStream(body io.Reader, request contract.ChatRequest) func() (contract.StreamEvent, error) {
	if tracked, ok := body.(*usageBody); ok {
		return tracked.attempt.track(m.decodeChat(body, request, func(data []byte) {
			tracked.attempt.observe(data)
			if m.key != "" && strings.Contains(tracked.attempt.reported, m.key) {
				tracked.attempt.reported = ""
			}
		}))
	}
	return m.decodeChat(body, request, nil)
}

func (m *modelEndpoint) decodeChat(body io.Reader, request contract.ChatRequest, observe func([]byte)) func() (contract.StreamEvent, error) {
	overflow := func(message string) *contract.Error {
		return m.contextOverflow(request.Model, screenedLimit(message, m.failureScreen().screenedText(message)), int(request.FixedPromptTokens))
	}
	streamFailure := func(code, kind, message string) *contract.Error {
		m.warnStreamFailure(request.Model, code, kind)
		return overflow(message)
	}
	switch m.spec.wire {
	case wireResponses:
		stream := newResponsesStream(body, request)
		stream.decoder.OnData = observe
		stream.failure = streamFailure
		return stream.next
	case wireMessages:
		stream := newMessagesStream(body, request)
		stream.decoder.OnData = observe
		stream.failure = streamFailure
		return stream.next
	default:
		decoder := contract.NewStreamDecoder(body)
		decoder.OnData = observe
		decoder.OnUpstreamError = func(code, kind json.RawMessage) { m.warnStreamFailure(request.Model, jsonText(code), jsonText(kind)) }
		next := decoder.Next
		if m.spec.id == "openrouter" {
			next = openRouterStream(decoder, request, newKeyScreen(m.key))
		}
		return func() (contract.StreamEvent, error) {
			event, err := next()
			if event.Type == contract.EventError && event.Error != nil {
				if problem := overflow(event.Error.Message); problem != nil {
					return contract.StreamEvent{}, problem
				}
			}
			return event, err
		}
	}
}

// startCompletions sends the chat to a chat completions endpoint, without the fields that only this plugin knows.
func (m *modelEndpoint) startCompletions(ctx context.Context, request contract.ChatRequest) (*http.Response, *contract.Error) {
	request.Provider = ""
	type completionMessage struct {
		contract.ChatMessage
		Details []json.RawMessage `json:"reasoning_details,omitempty"`
	}
	messages := make([]completionMessage, len(request.Messages))
	var contextHash string
	for i, message := range request.Messages {
		if m.spec.id == "openrouter" && message.ProviderState != "" && len(message.ToolCalls) > 0 && message.Role == contract.RoleAssistant {
			if contextHash == "" {
				contextHash = stateContext(request)
			}
			messages[i].Details = replayOpenRouter(message.ProviderState, request.Model, contextHash)
		}
		message.ProviderState = ""
		message.ToolCallID = shortCallID(message.ToolCallID)
		message.ToolCalls = slices.Clone(message.ToolCalls)
		for j := range message.ToolCalls {
			message.ToolCalls[j].ID = shortCallID(message.ToolCalls[j].ID)
		}
		messages[i].ChatMessage = message
	}
	// ollama counts the tokens of a streamed turn only when asked. a custom server may refuse the field
	var options *streamOptions
	if m.isOllama() {
		options = &streamOptions{IncludeUsage: true}
	}
	body, err := json.Marshal(struct {
		Messages []completionMessage `json:"messages"`
		contract.ChatRequest
		Stream        bool           `json:"stream"`
		StreamOptions *streamOptions `json:"stream_options,omitempty"`
	}{ChatRequest: request, Messages: messages, Stream: true, StreamOptions: options})
	if err != nil {
		return nil, &contract.Error{Code: contract.CodeInternal, Message: "internal error"}
	}
	if len(body) > chatBodyLimit {
		return nil, chatTooLarge()
	}
	return m.request(ctx, http.MethodPost, "chat/completions", nil, "text/event-stream", bytes.NewReader(body))
}

type streamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

func chatTooLarge() *contract.Error {
	return &contract.Error{Code: contract.CodePayloadTooLarge, Message: fmt.Sprintf("The chat request is larger than %d bytes.", chatBodyLimit)}
}

func (m *modelEndpoint) streamChat(ctx context.Context, w http.ResponseWriter, next func() (contract.StreamEvent, error)) {
	controller := http.NewResponseController(w)
	screen := newKeyScreen(m.key)
	// false when the stream has ended
	send := func(event contract.StreamEvent) bool {
		frame, err := event.Encode()
		if err != nil && event.Type == contract.EventState {
			// a turn that is complete is worth more than its state
			return true
		}
		if err != nil {
			// keep the encoder's bounded error when normalizing an event exceeds the wire limit.
			_, envelope := contract.ToErrorResponse(err)
			event = contract.StreamEvent{Type: contract.EventError, Error: &envelope.Error}
			frame, err = event.Encode()
			if err != nil {
				return false
			}
		}
		if _, err := w.Write(frame); err != nil || controller.Flush() != nil {
			return false
		}
		return event.Type != contract.EventDone && event.Type != contract.EventError
	}
	// sends the chunks that the screen gives, or its problem. false when the stream has ended
	sendScreened := func(chunks []*contract.ChatChunk, problem *contract.Error) bool {
		if problem != nil {
			send(contract.StreamEvent{Type: contract.EventError, Error: problem})
			return false
		}
		for _, chunk := range chunks {
			if !send(contract.StreamEvent{Type: contract.EventChunk, Chunk: chunk}) {
				return false
			}
		}
		return true
	}
	for ctx.Err() == nil {
		event, err := next()
		if ctx.Err() != nil {
			return
		}
		var known *contract.Error
		switch {
		case errors.Is(err, io.EOF) && screen.finished:
			return
		case errors.Is(err, io.EOF):
			event = streamProblem(contract.CodeUpstreamError, "The model stream ended before the turn completed.")
		case errors.As(err, &known):
			event = contract.StreamEvent{Type: contract.EventError, Error: known}
		case err != nil:
			event = contract.StreamEvent{Type: contract.EventError, Error: modelFailure(err)}
		case event.Type == contract.EventError:
			event = streamProblem(contract.CodeUpstreamError, "The model endpoint reported an error during the turn.")
		case event.Reason == contract.MalformedTooLarge:
			event = streamProblem(contract.CodePayloadTooLarge, "The model stream event exceeded the size limit.")
		case event.Type == contract.EventMalformed:
			event = streamProblem(contract.CodeUpstreamError, "The model endpoint returned a malformed stream event.")
		case event.Type == contract.EventState && (screen.echoes(event.ProviderState) || screen.decodedEchoes(event.ProviderState)):
			continue
		case event.Type == contract.EventChunk:
			if problem := endedWithout(event.Chunk); problem != nil {
				event = contract.StreamEvent{Type: contract.EventError, Error: problem}
				break
			}
			if !sendScreened(screen.pass(event.Chunk)) {
				return
			}
			continue
		case event.Type == contract.EventDone && !sendScreened(screen.rest()):
			return
		}
		if !send(event) {
			return
		}
	}
}

// endedWithout says why a chunk ends the turn without an answer: the model refused, or the content filter of the
// provider stopped the answer. Either would otherwise look like an empty or a complete answer.
func endedWithout(chunk *contract.ChatChunk) *contract.Error {
	for _, choice := range chunk.Choices {
		switch {
		case choice.Delta.Refusal != nil && *choice.Delta.Refusal != "":
			return declined()
		case choice.FinishReason != nil && *choice.FinishReason == "content_filter":
			return &contract.Error{Code: contract.CodeUpstreamError, Message: "The content filter of the model provider stopped this answer."}
		}
	}
	return nil
}

func declined() *contract.Error {
	return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model declined this request."}
}

func streamProblem(code contract.ErrorCode, message string) contract.StreamEvent {
	return contract.StreamEvent{Type: contract.EventError, Error: &contract.Error{Code: code, Message: message}}
}
