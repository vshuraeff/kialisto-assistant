package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// POST /v1/providers/test checks a provider with the key and the URL of the settings form, before they are saved: it
// lists the models and sends one short chat only for an explicitly selected model.

const (
	providerTestTimeout = 30 * time.Second
	// the model list has at most half of the time, so that the chat has some left
	providerTestListTimeout = 15 * time.Second
	providerTestTool        = "check_tools"
	providerTestPrompt      = "Call the " + providerTestTool + " tool with no arguments."
	// a reasoning model can spend a small budget before it calls a tool. the Messages API thinks only when asked to
	providerTestMaxTokens         = 256
	providerTestMessagesMaxTokens = 64
	maxTestReplyLength            = 200
)

// one check of a provider at a time in an organization, so that a button pressed again does not flood the provider
var providerTests = chatAdmission{processLimit: 64, userLimit: 1}

func (a *App) testProvider(w http.ResponseWriter, r *http.Request) {
	config := backend.PluginConfigFromContext(r.Context())
	if config.User == nil || config.User.Role != "Admin" {
		writeError(w, &contract.Error{Code: contract.CodeForbidden, Message: "Only an administrator of this organization can check a model provider."})
		return
	}
	var request contract.ProviderTestRequest
	if err := contract.DecodeRequest(r.Body, int64(contract.MaxProviderTestSize), &request); err != nil {
		// JSON decoder errors may contain client-controlled field names, which could be the key.
		status, body := contract.ToErrorResponse(err)
		if body.Error.Code == contract.CodeInvalidRequest {
			body.Error.Message = "The check request is invalid."
			body.Error.Field = ""
		}
		writeJSON(w, status, body)
		return
	}
	if r.URL.Path == "/v1/providers/models" {
		request.Model = ""
	}
	spec, known := catalogSpec(request.Provider)
	if !known {
		writeError(w, &contract.Error{Code: contract.CodeInvalidRequest, Message: "Select a model provider of this plugin.", Field: "provider"})
		return
	}
	slot := strconv.FormatInt(config.OrgID, 10) + "/" + spec.id
	if !providerTests.tryAcquire(slot) {
		writeError(w, &contract.Error{Code: contract.CodeTooManyRequests, Message: "A check of this provider is already running. Wait for it to end."})
		return
	}
	defer providerTests.release(slot)
	// who checked what: a check can reach a host that the settings do not name yet. never the key or the path
	host := ""
	if address, _ := spec.address(a.providers.checkSettings(spec, request)); address != "" {
		if u, err := url.Parse(address); err == nil {
			host = u.Host
		}
	}
	backend.Logger.Info("Model provider check", "org", config.OrgID, "user", config.User.Login, "provider", spec.id, "host", host)
	ctx, cancel := context.WithTimeout(r.Context(), providerTestTimeout)
	defer cancel()
	ctx, finishUsage := a.account(ctx, r, "check")
	defer finishUsage()
	writeJSON(w, http.StatusOK, a.providers.check(ctx, spec, request))
}

// the stored key is bound to its origin as in a chat, and a typed key goes only to the origin of the check.
func (s *providerSet) check(ctx context.Context, spec providerSpec, request contract.ProviderTestRequest) contract.ProviderTestResponse {
	settings := s.checkSettings(spec, request)
	credential := ""
	if !request.WithoutStoredKey {
		credential = s.credential(spec.id)
	}
	if key := strings.TrimSpace(request.Key); key != "" {
		credential = typedCredential(spec, settings, key)
	}
	endpoint := newModelEndpoint(spec, settings, credential, providerTestTimeout)
	if endpoint.client != nil {
		defer endpoint.client.CloseIdleConnections()
	}
	response := contract.ProviderTestResponse{Models: contract.List[contract.Model]{}}
	if endpoint.problem != nil {
		response.ModelsProblem = endpoint.problem
		return response
	}
	model := strings.TrimSpace(request.Model)
	// a check reads the list past the cache
	listCtx, cancelList := context.WithTimeout(ctx, providerTestListTimeout)
	keep := slices.Concat(s.saved[spec.id].Models, endpoint.allowed, []string{model})
	read, problem := endpoint.listModels(listCtx, catalogPolicy{}, keep)
	models := read.models
	// only a matching saved endpoint can share its Ollama metadata and OpenAI tool refusals
	saved := s.savedEndpoint(endpoint, s.find(spec.id), settings)
	probe := endpoint
	if saved != nil && endpoint.isOllama() {
		probe = saved
	}
	if problem == nil {
		probe.enrichOllama(listCtx, models, model)
	}
	if problem == nil && saved != nil {
		// the picker then refreshes the saved list in the background and sees what the check found
		saved.markStale()
	}
	if problem == nil && saved != nil && spec.wire == wireResponses {
		models = saved.withCachedCapabilities(models)
	}
	cancelList()
	response.Models, response.ModelsProblem = listedModels(models), problem
	if problem == errUpstreamMissing {
		response.ModelsProblem = &contract.Error{Code: contract.CodeUpstreamError, Message: "The server has no model list at this address. Check the address."}
	}
	var catalog discoveryResult
	if problem != nil {
		if saved != nil && endpoint.validExplicitModel(model) && saved.hasLearnedToolRefusal(model) {
			response.TestedModel, response.ChatProblem = model, errModelIncompatible
			return response
		}
		catalog = endpoint.failedDiscovery(problem)
	} else {
		response.IncompatibleModels = endpoint.incompatibleOf(endpoint.allowed, read.leftOut, models)
		// keep the full list for settings and select from the draft's allowed rows
		catalog.models = endpoint.filterAllowed(slices.Clone(models))
		endpoint.promoteChatModels(catalog.models)
	}
	if !endpoint.validExplicitModel(model) {
		return response
	}
	response.TestedModel = model
	if _, problem := endpoint.selectModel(model, catalog); problem != nil {
		response.ChatProblem = problem
		return response
	}
	if problem := probe.ollamaPickProblem(ctx, model, catalog.models); problem != nil {
		response.ChatProblem = problem
		return response
	}
	listed := slices.IndexFunc(catalog.models, func(row contract.Model) bool { return row.ID == model })
	if turn, ok := ctx.Value(usageKeyContext{}).(*usageTurn); ok {
		turn.savedCheck = saved != nil
		if probe != endpoint {
			turn.remoteOllama = probe.remoteOllamaModel(model)
		}
	}
	started := time.Now()
	callCtx, call := withUpstreamCall(ctx, model, catalog.models)
	reply, calledTool, problem := endpoint.testChat(callCtx, model, catalog.models)
	switch {
	case catalog.missingRoutes(problem):
		problem = response.ModelsProblem
	case problem == errUpstreamMissing:
		problem = &contract.Error{
			Code:    contract.CodeModelNotAllowed,
			Message: fmt.Sprintf("The provider does not offer the model %q. Pick another model for the assistant and check again.", model),
		}
	case problem != nil && problem == call.refusal:
		problem = &contract.Error{Code: contract.CodeModelNotAllowed, Message: problem.Message + " Pick another model for the assistant and check again."}
	}
	if problem != nil {
		response.ChatProblem = problem
		return response
	}
	// the full catalog can prove support even for a row past the display cutoff
	response.TestedTools = calledTool || (listed >= 0 && catalog.models[listed].Tools != nil && *catalog.models[listed].Tools)
	// rounded up, so that a fast answer still has a time
	response.Reply, response.LatencyMs = reply, (time.Since(started) + time.Millisecond - 1).Milliseconds()
	return response
}

// incompatibleOf gives the models of an allowlist that the list left out as incompatible or shows as incompatible, in
// the order of the allowlist.
func (m *modelEndpoint) incompatibleOf(allowlist, leftOut []string, models []contract.Model) []string {
	known := make(map[string]bool, len(leftOut))
	for _, id := range leftOut {
		known[id] = true
	}
	for _, model := range models {
		if model.Incompatible {
			known[model.ID] = true
		}
	}
	var incompatible []string
	for _, id := range allowlist {
		if id = strings.TrimSpace(id); known[id] && !m.echoesKey(id) {
			incompatible = append(incompatible, id)
			// named once
			known[id] = false
		}
	}
	return incompatible
}

// savedEndpoint is the saved endpoint of the provider when the check uses its address, key and CA certificate, else nil.
func (s *providerSet) savedEndpoint(check, active *modelEndpoint, settings providerSettings) *modelEndpoint {
	if active == nil || active.problem != nil || active.key != check.key ||
		strings.TrimRight(active.baseURL.String(), "/") != strings.TrimRight(check.baseURL.String(), "/") {
		return nil
	}
	_, savedCA := active.spec.address(s.saved[active.spec.id])
	_, checkCA := check.spec.address(settings)
	if strings.TrimSpace(savedCA) != strings.TrimSpace(checkCA) {
		return nil
	}
	return active
}

// checkSettings are the provider settings with the draft connection, default and allowlist.
func (s *providerSet) checkSettings(spec providerSpec, request contract.ProviderTestRequest) providerSettings {
	settings := s.saved[spec.id]
	// The administrator may be checking a newly permitted model before saving.
	settings.ExcludedModels = nil
	settings.Models = request.Models
	settings.DefaultModel = strings.TrimSpace(request.Model)
	if request.Endpoint != nil {
		settings.Endpoint = *request.Endpoint
	}
	if request.CAPEM != nil {
		settings.CAPEM = *request.CAPEM
	}
	return settings
}

// typedCredential binds a typed key to the origin of the URL that the provider uses with the settings.
func typedCredential(spec providerSpec, settings providerSettings, key string) string {
	endpoint, _ := spec.address(settings)
	u, err := url.Parse(endpoint)
	if err != nil {
		// the endpoint reports the invalid URL
		return ""
	}
	credential, err := json.Marshal(modelCredential{Origin: u.Scheme + "://" + u.Host, Key: key})
	if err != nil {
		return ""
	}
	return string(credential)
}

// testChat offers one tool and returns evidence from the completed turn. the tool is never executed.
func (m *modelEndpoint) testChat(ctx context.Context, model string, models []contract.Model) (string, bool, *contract.Error) {
	prompt := providerTestPrompt
	request := contract.ChatRequest{
		Model:      model,
		Messages:   []contract.ChatMessage{{Role: contract.RoleUser, Content: &prompt}},
		MaxTokens:  providerTestMaxTokens,
		ToolChoice: "auto",
		Tools: []contract.ToolDefinition{{Type: "function", Function: contract.FunctionDefinition{
			Name: providerTestTool, Description: "Confirm that the model can call a tool.",
			Parameters: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
		}}},
	}
	if m.spec.wire == wireMessages {
		request.MaxTokens = providerTestMessagesMaxTokens
	}
	response, problem := m.startChat(ctx, request, models)
	if problem != nil {
		return "", false, problem
	}
	defer response.Body.Close()
	contentType, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || contentType != "text/event-stream" {
		return "", false, &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint did not return an event stream."}
	}
	next := m.chatStream(response.Body, request)
	// enough to hold the shown part and a key that starts in it. the rest is read only for its end, as in a chat, and the
	// timeout of the check bounds a stream that does not end
	limit := 4*maxTestReplyLength + len(m.key)
	var text strings.Builder
	screen := newKeyScreen(m.key)
	var finish string
read:
	for {
		event, err := next()
		var known *contract.Error
		switch {
		case errors.Is(err, io.EOF), event.Type == contract.EventDone:
			if finish == "" && (err != nil || text.Len() == 0) {
				return "", false, &contract.Error{Code: contract.CodeUpstreamError, Message: "The model stream ended before the turn completed."}
			}
			break read
		case errors.As(err, &known):
			return "", false, known
		case err != nil:
			return "", false, modelFailure(err)
		case event.Type == contract.EventError:
			return "", false, &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint reported an error during the turn."}
		case event.Type == contract.EventMalformed:
			return "", false, &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint returned a malformed stream event."}
		case event.Type == contract.EventChunk:
			if problem := endedWithout(event.Chunk); problem != nil {
				return "", false, problem
			}
			for _, choice := range event.Chunk.Choices {
				if choice.Index != 0 || finish != "" {
					continue
				}
				if choice.Delta.Content != nil && text.Len() < limit {
					text.WriteString(*choice.Delta.Content)
				}
				for _, call := range choice.Delta.ToolCalls {
					if problem := screen.add(call); problem != nil {
						return "", false, problem
					}
				}
				if choice.FinishReason != nil {
					finish = *choice.FinishReason
				}
				break
			}
		}
	}
	reply, problem := m.screenReply(text.String())
	if problem != nil {
		return "", false, problem
	}
	calls, problem := screen.release(finish)
	if problem != nil {
		return "", false, problem
	}
	if finish == "tool_calls" {
		for _, chunk := range calls {
			call := chunk.Choices[0].Delta.ToolCalls[0].Function
			if call.Name == providerTestTool {
				var args map[string]json.RawMessage
				if json.Unmarshal([]byte(*call.Arguments), &args) == nil && args != nil && len(args) == 0 {
					return reply, true, nil
				}
			}
		}
	}
	return reply, false, nil
}

// screenReply gives at most maxTestReplyLength characters of the reply, as plain text. A reply that holds the key is not
// shown, and a reply loses an end that could be the start of the key, because the read limit or the length can cut it.
func (m *modelEndpoint) screenReply(text string) (string, *contract.Error) {
	// first, so that a zero-width character inside the key does not hide it
	text = plainText(text)
	if m.echoesKey(text) {
		return "", &contract.Error{Code: contract.CodeUpstreamError, Message: "The test reply held the API key, so it is not shown."}
	}
	runes := []rune(strings.TrimSpace(text))
	reply := string(runes[:min(len(runes), maxTestReplyLength)])
	if len(m.key) >= minScreenedKeyLength {
		reply = strings.TrimSpace(reply[:len(reply)-startOfKey(reply, m.key)])
	}
	return reply, nil
}
