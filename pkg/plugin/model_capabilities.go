package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// applyCapabilities reads what the list says about a model. unsuitable is true when the catalog fields of the provider
// show that the model cannot work as the assistant, or that it is made for images, sound or video; a guess by the name
// alone is not enough.
func (c catalogModel) applyCapabilities(provider string, model *contract.Model) (unsuitable bool) {
	switch provider {
	case "anthropic":
		var capabilities map[string]json.RawMessage
		if json.Unmarshal(c.Capabilities, &capabilities) == nil {
			model.Reasoning = supported(capabilities["thinking"])
			model.Images = supported(capabilities["image_input"])
		}
		model.ContextTokens, model.MaxOutputTokens = max(0, c.MaxInputTokens), max(0, c.MaxTokens)
	case "openai", "custom", "ollama-cloud", "ollama-local":
		model.Chat = namedChatModel(c.ID, provider == "openai")
	case "openrouter":
		model.Chat = namedChatModel(c.ID, false)
		// the fields of https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties. A field
		// that is missing leaves the model allowed
		var architecture struct {
			Inputs  json.RawMessage `json:"input_modalities"`
			Outputs json.RawMessage `json:"output_modalities"`
		}
		var outputs []string
		if json.Unmarshal(c.Architecture, &architecture) == nil {
			var inputs []string
			hasInputs := json.Unmarshal(architecture.Inputs, &inputs) == nil && len(inputs) > 0
			hasOutputs := json.Unmarshal(architecture.Outputs, &outputs) == nil && len(outputs) > 0
			if hasInputs {
				model.Images = knownCapability(slices.Contains(inputs, "image"))
			}
			if hasInputs || hasOutputs {
				model.Incompatible = (hasInputs && !slices.Contains(inputs, "text")) ||
					(hasOutputs && !slices.Contains(outputs, "text"))
				// the metadata stands above the guess by the name, unless the model also writes images, sound or video:
				// then a name such as gpt-audio still keeps it out of the suggestions
				model.Chat = !model.Incompatible &&
					(model.Chat || !slices.ContainsFunc(outputs, func(output string) bool { return output != "text" }))
			}
		}
		var parameters []string
		if json.Unmarshal(c.SupportedParameters, &parameters) == nil && parameters != nil {
			model.Tools = knownCapability(slices.Contains(parameters, "tools"))
			model.Incompatible = model.Incompatible || !*model.Tools
		}
		// the API paths that serve the model: a batch-only entry has no chat completions, which the assistant uses. Only
		// paths of the documented form prove that
		var paths []string
		if json.Unmarshal(c.Endpoints, &paths) == nil && !slices.Contains(paths, openRouterChatPath) &&
			slices.ContainsFunc(paths, func(path string) bool { return strings.HasPrefix(path, "/api/v1/") }) {
			model.Incompatible = true
		}
		// a model that also writes text, such as an image model or a router that can answer with an image, is left out
		// only when the list also serves it on the API of what it makes, as the image models are on /api/v1/images
		specialist := slices.ContainsFunc(openRouterMediaPaths, func(media [2]string) bool {
			return slices.Contains(outputs, media[0]) &&
				slices.ContainsFunc(paths, func(path string) bool { return strings.HasPrefix(path, media[1]) })
		})
		model.Chat = model.Chat && !model.Incompatible && !specialist
		unsuitable = model.Incompatible || specialist
		var reasoning struct {
			DefaultEnabled    *bool    `json:"default_enabled"`
			DefaultEffort     string   `json:"default_effort"`
			SupportedEfforts  []string `json:"supported_efforts"`
			Mandatory         *bool    `json:"mandatory"`
			SupportsMaxTokens bool     `json:"supports_max_tokens"`
		}
		if slices.ContainsFunc(parameters, func(param string) bool {
			return param == "reasoning" || param == "reasoning_effort" || param == "include_reasoning"
		}) || (json.Unmarshal(c.Reasoning, &reasoning) == nil && (reasoning.DefaultEnabled != nil || reasoning.DefaultEffort != "" ||
			len(reasoning.SupportedEfforts) > 0 || reasoning.Mandatory != nil || reasoning.SupportsMaxTokens)) {
			model.Reasoning = knownCapability(true)
		}
	}
	return unsuitable
}

// openRouterChatPath is the path of the chat completions API of OpenRouter, as its model list names it.
const openRouterChatPath = "/api/v1/chat/completions"

// openRouterMediaPaths are an output of a model and the path prefix of the API of OpenRouter that makes it. The list of
// 2026-12-12 serves image models on /api/v1/images and video models on /api/v1/videos; it names no audio API, so the
// audio prefix is an assumption that no entry has proven.
var openRouterMediaPaths = [][2]string{{"image", "/api/v1/images"}, {"audio", "/api/v1/audio"}, {"video", "/api/v1/videos"}}

func knownCapability(supported bool) *bool {
	return &supported
}

func supported(raw json.RawMessage) *bool {
	var capability struct {
		Supported *bool `json:"supported"`
	}
	if json.Unmarshal(raw, &capability) != nil {
		return nil
	}
	return capability.Supported
}

const (
	ollamaDetailsLimit      = 64
	ollamaDetailsWorkers    = 4
	ollamaDetailsTimeout    = 2 * time.Second
	ollamaDetailsBodyLimit  = 512 << 10
	ollamaDetailsCacheLimit = 2 * ollamaDetailsLimit
	ollamaDetailsTTL        = 10 * time.Minute
	ollamaDetailsFailedTTL  = 15 * time.Second
)

func (m *modelEndpoint) isOllama() bool {
	return m.spec.id == "ollama-cloud" || m.spec.id == "ollama-local"
}

// enrichOllama shares the discovery cache. Slow, missing, or failed metadata leaves support unknown.
func (m *modelEndpoint) enrichOllama(ctx context.Context, models []contract.Model, preferred string) {
	if !m.isOllama() || len(models) == 0 {
		return
	}
	indices := make([]int, 0, min(ollamaDetailsLimit, len(models)))
	if i := slices.IndexFunc(models, func(model contract.Model) bool { return model.ID == preferred }); i >= 0 {
		indices = append(indices, i)
	}
	for i := range models {
		if len(indices) == ollamaDetailsLimit {
			break
		}
		if models[i].ID != preferred {
			indices = append(indices, i)
		}
	}
	ctx, cancel := context.WithTimeout(ctx, ollamaDetailsTimeout)
	defer cancel()
	var wait sync.WaitGroup
	workers := min(ollamaDetailsWorkers, len(indices))
	for worker := range workers {
		wait.Go(func() {
			for j := worker; j < len(indices) && ctx.Err() == nil; j += workers {
				i := indices[j]
				models[i] = m.discoverOllamaPick(ctx, models[i])
			}
		})
	}
	wait.Wait()
}

type ollamaPick struct {
	model   contract.Model
	remote  bool
	done    chan struct{}
	expires time.Time
}

func (m *modelEndpoint) remoteOllamaModel(id string) bool {
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	pick := m.ollamaPicks[id]
	return pick != nil && pick.remote && m.now().Before(pick.expires)
}

// discoverOllamaPick shares bounded metadata requests across discovery and chat.
func (m *modelEndpoint) discoverOllamaPick(ctx context.Context, model contract.Model) contract.Model {
	if model.Tools != nil {
		return model
	}
	m.discoveryMu.Lock()
	if pick := m.ollamaPicks[model.ID]; pick != nil && (pick.expires.IsZero() || m.now().Before(pick.expires)) {
		m.discoveryMu.Unlock()
		select {
		case <-pick.done:
			return applyOllamaDetails(model, pick.model)
		case <-ctx.Done():
			return model
		}
	}
	if m.ollamaPending >= ollamaDetailsWorkers {
		m.discoveryMu.Unlock()
		return model
	}
	if m.ollamaPicks == nil {
		m.ollamaPicks = make(map[string]*ollamaPick)
	}
	pruneOllamaPicks(m.ollamaPicks, m.now())
	if len(m.ollamaPicks) >= ollamaDetailsCacheLimit {
		var oldest string
		for id, pick := range m.ollamaPicks {
			if !pick.expires.IsZero() && (oldest == "" || pick.expires.Before(m.ollamaPicks[oldest].expires)) {
				oldest = id
			}
		}
		delete(m.ollamaPicks, oldest)
	}
	pick := &ollamaPick{done: make(chan struct{})}
	m.ollamaPicks[model.ID] = pick
	m.ollamaPending++
	m.discoveryMu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, ollamaDetailsTimeout)
	defer cancel()
	result, remote := m.probeOllama(ctx, contract.Model{ID: model.ID})
	ttl := ollamaDetailsFailedTTL
	if remote || result.Tools != nil || result.ContextTokens > 0 {
		ttl = ollamaDetailsTTL
	}
	m.discoveryMu.Lock()
	pick.model, pick.remote, pick.expires = result, remote, m.now().Add(ttl)
	m.ollamaPending--
	close(pick.done)
	m.discoveryMu.Unlock()
	return applyOllamaDetails(model, result)
}

func pruneOllamaPicks(picks map[string]*ollamaPick, now time.Time) {
	for id, pick := range picks {
		if !pick.expires.IsZero() && !now.Before(pick.expires) {
			delete(picks, id)
		}
	}
}

func (m *modelEndpoint) probeOllama(ctx context.Context, model contract.Model) (result contract.Model, remote bool) {
	result = model
	defer func() {
		if recover() != nil {
			// optional metadata cannot take down the service or affect a previously available model.
			result = model
		}
	}()
	if path := ollamaShowPath(m.baseURL); path != "" {
		m.readOllamaDetails(ctx, path, &result, &remote)
	}
	return result, remote
}

// ollamaShowPath replaces only a standalone version segment. Reject a path whose escaped segments could be split or
// collapsed by the proxy before it routes the authenticated request.
func ollamaShowPath(base *url.URL) string {
	var last string
	for escaped := range strings.SplitSeq(strings.TrimRight(base.EscapedPath(), "/"), "/") {
		segment, err := url.PathUnescape(escaped)
		if err != nil || strings.Contains(segment, "/") || segment == "." || segment == ".." {
			return ""
		}
		last = segment
	}
	if last == "v1" {
		return "../api/show"
	}
	return "api/show"
}

func (m *modelEndpoint) readOllamaDetails(ctx context.Context, path string, model *contract.Model, remote *bool) {
	body, err := json.Marshal(map[string]string{"model": model.ID})
	if err != nil {
		return
	}
	response, problem := m.send(ctx, http.MethodPost, path, nil, "application/json", bytes.NewReader(body))
	if problem != nil {
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, ollamaDetailsBodyLimit+1))
	if err != nil || len(data) > ollamaDetailsBodyLimit {
		return
	}
	var details struct {
		RemoteHost   string                     `json:"remote_host"`
		Capabilities json.RawMessage            `json:"capabilities"`
		Info         map[string]json.RawMessage `json:"model_info"`
	}
	if json.Unmarshal(data, &details) != nil {
		return
	}
	*remote = strings.TrimSpace(details.RemoteHost) != ""
	var capabilities []string
	if json.Unmarshal(details.Capabilities, &capabilities) == nil && len(capabilities) > 0 {
		model.Tools = knownCapability(slices.Contains(capabilities, "tools"))
		model.Reasoning = knownCapability(slices.Contains(capabilities, "thinking"))
		model.Images = knownCapability(slices.Contains(capabilities, "vision"))
		model.Chat = *model.Tools
		model.Incompatible = !*model.Tools
	}
	var architecture string
	var length int
	if json.Unmarshal(details.Info["general.architecture"], &architecture) == nil && architecture != "" &&
		json.Unmarshal(details.Info[architecture+".context_length"], &length) == nil && length > 0 {
		model.ContextTokens = length
	}
}

func applyOllamaDetails(model, details contract.Model) contract.Model {
	if details.Tools != nil {
		model.Tools, model.Reasoning, model.Images = details.Tools, details.Reasoning, details.Images
		model.Chat, model.Incompatible = details.Chat, details.Incompatible
	}
	if details.ContextTokens > 0 {
		model.ContextTokens = details.ContextTokens
	}
	return model
}

type toolRequestKey struct{}

const (
	learnedToolsTTL   = 15 * time.Minute
	learnedToolsLimit = 128
)

func (m *modelEndpoint) toolRefusal(ctx context.Context, path string, failure upstreamFailure) bool {
	if ctx.Value(toolRequestKey{}) != true || !failure.refusesTools() {
		return false
	}
	if m.spec.wire == wireResponses && path == "responses" && failure.code == "unsupported_parameter" && failure.param == "tools" {
		if call, _ := ctx.Value(upstreamCallKey{}).(*upstreamCall); call != nil && call.model != "" {
			m.rememberToolRefusal(call.model)
		}
	}
	return true
}

func (m *modelEndpoint) rememberToolRefusal(model string) {
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	if m.unsupportedTools == nil {
		m.unsupportedTools = make(map[string]time.Time)
	}
	entries := m.unsupportedTools
	if _, cached := entries[model]; !cached && len(entries) >= learnedToolsLimit {
		var oldest string
		for id, expiry := range entries {
			if oldest == "" || expiry.Before(entries[oldest]) {
				oldest = id
			}
		}
		delete(entries, oldest)
	}
	entries[model] = time.Now().Add(learnedToolsTTL)
}

func (m *modelEndpoint) hasLearnedToolRefusal(model string) bool {
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	return time.Now().Before(m.unsupportedTools[model])
}

func (m *modelEndpoint) withCachedCapabilities(models []contract.Model) []contract.Model {
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	now := time.Now()
	for id, expiry := range m.unsupportedTools {
		if !now.Before(expiry) {
			delete(m.unsupportedTools, id)
		}
	}
	current := m.now()
	pruneOllamaPicks(m.ollamaPicks, current)
	for id, limit := range m.contextLimits {
		if !current.Before(limit.expires) {
			delete(m.contextLimits, id)
		}
	}
	if len(m.unsupportedTools) == 0 && len(m.ollamaPicks) == 0 && len(m.contextLimits) == 0 {
		return models
	}
	result := slices.Clone(models)
	for i := range result {
		if _, refused := m.unsupportedTools[result[i].ID]; refused {
			result[i].Tools = knownCapability(false)
			result[i].Chat = false
			result[i].Incompatible = true
		}
		if pick := m.ollamaPicks[result[i].ID]; result[i].Tools == nil && pick != nil && !pick.expires.IsZero() {
			result[i] = applyOllamaDetails(result[i], pick.model)
		}
		if limit := m.contextLimits[result[i].ID]; limit.tokens > 0 {
			result[i].ReportedTokens = limit.tokens
			result[i].ContextExpiresAt = limit.expires.UnixMilli()
		}
	}
	return result
}
