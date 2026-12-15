package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// providerWire is the API that a provider speaks.
type providerWire string

const (
	// wireCompletions is the OpenAI-compatible chat completions API, which the browser speaks too.
	wireCompletions providerWire = "chat_completions"
	// wireMessages is the Messages API of Anthropic.
	wireMessages providerWire = "messages"
	// wireResponses is the Responses API of OpenAI.
	wireResponses providerWire = "responses"
)

// providerSpec is a model provider that an administrator can enable. A provider with a fixed baseURL sends its key to
// that origin alone. The administrator sets the URL of the others, which can also trust a private CA.
type providerSpec struct {
	id, label   string
	baseURL     string
	cardURL     string
	defaultURL  string
	keyRequired bool
	wire        providerWire
}

// providerCatalog is in the order of the settings page and of GET /v1/providers. Tests point the fixed URLs at a
// local server.
var providerCatalog = []providerSpec{
	{id: "anthropic", label: "Claude API (Anthropic)", baseURL: "https://api.anthropic.com/v1", keyRequired: true, wire: wireMessages},
	{id: "openai", label: "OpenAI API", baseURL: "https://api.openai.com/v1", cardURL: "https://developers.openai.com/api/docs/models", keyRequired: true, wire: wireResponses},
	{id: "openrouter", label: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", keyRequired: true, wire: wireCompletions},
	{id: "ollama-cloud", label: "Ollama Cloud", baseURL: "https://ollama.com/v1", keyRequired: true, wire: wireCompletions},
	{id: "ollama-local", label: "Ollama (local)", defaultURL: "http://localhost:11434/v1", wire: wireCompletions},
	{id: "custom", label: "Custom OpenAI-compatible", wire: wireCompletions},
}

const (
	// legacyProvider stands for the settings from before the providers: one endpoint, which is also the default.
	legacyProvider          = "custom"
	providerCredentialField = "providerCredential."
)

// pluginSettings is the jsonData of the plugin. Without Providers, the legacy fields of modelSettings mean the one
// provider legacyProvider; with them, those fields are ignored.
type pluginSettings struct {
	modelSettings
	Providers       map[string]providerSettings `json:"providers,omitempty"`
	DefaultProvider string                      `json:"defaultProvider,omitempty"`
}

type providerSettings struct {
	ContextConfigured bool   `json:"contextConfigured,omitempty"`
	Enabled           bool   `json:"enabled"`
	Endpoint          string `json:"endpoint,omitempty"`
	DefaultModel      string `json:"defaultModel,omitempty"`
	// Empty Models permits every listed model except ExcludedModels.
	Models         []string `json:"models,omitempty"`
	ExcludedModels []string `json:"excludedModels,omitempty"`
	ContextTokens  int      `json:"contextTokens,omitempty"`
	CAPEM          string   `json:"caPEM,omitempty"`
}

// providerSet is the enabled providers of one plugin instance.
type providerSet struct {
	timeout time.Duration
	// in the order of providerCatalog
	enabled   []*modelEndpoint
	defaultID string
	// problem is a fault of the settings that every request has. defaultProblem is that of a request without a provider.
	problem, defaultProblem *contract.Error
	// the settings and the stored key of each provider of the catalog, also of one that is off, for a check
	saved      map[string]providerSettings
	credential func(id string) string
}

func newProviderSet(instance backend.AppInstanceSettings) *providerSet {
	set := &providerSet{timeout: defaultChatTimeout}
	set.credential = func(id string) string {
		stored := instance.DecryptedSecureJSONData[providerCredentialField+id]
		if stored == "" && id == legacyProvider {
			// the key of the endpoint from before the providers, until the settings page saves the new field
			stored = instance.DecryptedSecureJSONData[legacyModelField]
		}
		return stored
	}
	var settings pluginSettings
	if len(instance.JSONData) > 0 && json.Unmarshal(instance.JSONData, &settings) != nil {
		set.problem = &contract.Error{Code: contract.CodeNotConfigured, Message: "The model settings are invalid."}
		return set
	}
	if settings.TimeoutSeconds < 0 || settings.TimeoutSeconds > int(maxChatTimeout/time.Second) {
		set.problem = &contract.Error{Code: contract.CodeNotConfigured, Message: "The total chat timeout must be between 1 and 1800 seconds."}
		return set
	}
	if settings.TimeoutSeconds > 0 {
		set.timeout = time.Duration(settings.TimeoutSeconds) * time.Second
	}
	configured := settings.Providers
	if configured == nil {
		legacy := settings.modelSettings
		configured = map[string]providerSettings{legacyProvider: {
			Enabled: true, Endpoint: legacy.Endpoint, DefaultModel: legacy.DefaultModel,
			ContextTokens: legacy.ContextTokens, CAPEM: legacy.CAPEM,
		}}
		settings.DefaultProvider = legacyProvider
	}
	set.saved = configured
	for _, spec := range providerCatalog {
		if provider := configured[spec.id]; provider.Enabled {
			set.enabled = append(set.enabled, newModelEndpoint(spec, provider, set.credential(spec.id), set.timeout))
		}
	}
	switch {
	case len(set.enabled) == 0:
		set.problem = &contract.Error{Code: contract.CodeNotConfigured, Message: "Enable a model provider in the plugin settings."}
	case settings.DefaultProvider == "":
		set.defaultID = set.enabled[0].spec.id
	case set.find(settings.DefaultProvider) != nil:
		set.defaultID = settings.DefaultProvider
	default:
		set.defaultProblem = &contract.Error{
			Code:    contract.CodeNotConfigured,
			Message: "The default model provider is not enabled. An administrator can choose another one in the settings of this plugin.",
		}
	}
	return set
}

// catalogSpec gives the provider of the catalog with the id.
func catalogSpec(id string) (providerSpec, bool) {
	index := slices.IndexFunc(providerCatalog, func(spec providerSpec) bool { return spec.id == id })
	if index < 0 {
		return providerSpec{}, false
	}
	return providerCatalog[index], true
}

func (s *providerSet) find(id string) *modelEndpoint {
	for _, endpoint := range s.enabled {
		if endpoint.spec.id == id {
			return endpoint
		}
	}
	return nil
}

// lookup gives the enabled provider with the id, or the default provider for "". It names only a provider of the
// catalog, never an id that only the request named.
func (s *providerSet) lookup(id string) (*modelEndpoint, *contract.Error) {
	switch {
	case s.problem != nil:
		return nil, s.problem
	case id == "" && s.defaultProblem != nil:
		return nil, s.defaultProblem
	case id == "":
		id = s.defaultID
	}
	if endpoint := s.find(id); endpoint != nil {
		return endpoint, nil
	}
	if spec, known := catalogSpec(id); known {
		return nil, &contract.Error{
			Code:    contract.CodeInvalidRequest,
			Message: fmt.Sprintf("The model provider %s is not enabled. An administrator can enable it in the settings of this plugin.", spec.label),
			Field:   "provider",
		}
	}
	return nil, &contract.Error{Code: contract.CodeInvalidRequest, Message: "Select a model provider that an administrator enabled.", Field: "provider"}
}

// status describes the default provider.
func (s *providerSet) status(ctx context.Context) contract.ModelStatus {
	endpoint, problem := s.lookup("")
	if problem != nil {
		return contract.ModelStatus{ComponentStatus: contract.ComponentStatus{Problem: problem}, ContextTokens: defaultContextTokens}
	}
	return endpoint.status(ctx, false)
}

// statuses describes every enabled provider. Each discovers its models at the same time as the others. reload reads
// every model list past the cache.
func (s *providerSet) statuses(ctx context.Context, reload bool) contract.ProvidersResponse {
	response := contract.ProvidersResponse{DefaultProvider: s.defaultID, Providers: make(contract.List[contract.ProviderStatus], len(s.enabled))}
	var wait sync.WaitGroup
	for i, endpoint := range s.enabled {
		wait.Go(func() {
			response.Providers[i] = contract.ProviderStatus{ID: endpoint.spec.id, Label: endpoint.spec.label, ModelStatus: endpoint.status(ctx, reload)}
		})
	}
	wait.Wait()
	return response
}

func (s *providerSet) dispose() {
	for _, endpoint := range s.enabled {
		endpoint.cancelDiscovery()
		if endpoint.client != nil {
			endpoint.client.CloseIdleConnections()
		}
	}
}
