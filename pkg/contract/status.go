package contract

import (
	"slices"
	"unicode/utf8"
)

// ComponentStatus tells whether a part of the plugin can be used. Problem is set when Ready is false.
type ComponentStatus struct {
	Ready   bool   `json:"ready"`
	Problem *Error `json:"problem,omitempty"`
}

type StorageStatus struct {
	ComponentStatus
	Kind     string `json:"kind,omitempty"`
	Volatile bool   `json:"volatile,omitempty"`
}

// ModelStatus is the state of the model endpoint.
type ModelStatus struct {
	ComponentStatus
	// KeySet is true when an API key is stored. A local endpoint can work without one.
	KeySet       bool   `json:"keySet"`
	DefaultModel string `json:"defaultModel,omitempty"`
	// ContextTokens is the context size from the settings.
	ContextTokens int `json:"contextTokens"`
	// ContextConfigured distinguishes an explicit setting even when it equals the fallback.
	ContextConfigured bool `json:"contextConfigured,omitempty"`
	// OtherModels is true when the provider is not ready only because it does not offer its default model, or has no
	// default and offers several models: a turn that names a model of its list works.
	OtherModels bool `json:"otherModels,omitempty"`
}

// Status is the answer of GET /v1/status, for every signed-in user. It does not name the endpoint.
type Status struct {
	UsageGap        *UsageGap     `json:"usageGap,omitempty"`
	SettingsUpdated string        `json:"settingsUpdated,omitempty"`
	PluginVersion   string        `json:"pluginVersion"`
	Model           ModelStatus   `json:"model"`
	Storage         StorageStatus `json:"storage"`
}

// Model is an item of GET /v1/models.
type Model struct {
	ID string `json:"id"`
	// DisplayName is the name that the provider gives the model, empty when it gives none.
	DisplayName string `json:"displayName,omitempty"`
	// Keep catalog data available after the reported limit expires (Unix milliseconds).
	ContextTokens    int   `json:"contextTokens,omitempty"`
	ReportedTokens   int   `json:"reportedTokens,omitempty"`
	ContextExpiresAt int64 `json:"contextExpiresAt,omitempty"`
	// Created is the release of the model in Unix seconds, 0 when the model server does not report it.
	Created int64 `json:"created,omitempty"`
	// Chat is true when the model is suggested in the picker.
	Chat bool `json:"chat"`
	// Incompatible is set only when the provider confirms that the model cannot work with the assistant.
	Incompatible bool `json:"incompatible,omitempty"`
	// Tools, Reasoning and Images are absent when support is unknown.
	Tools     *bool `json:"tools,omitempty"`
	Reasoning *bool `json:"reasoning,omitempty"`
	Images    *bool `json:"images,omitempty"`
	// Wire is the provider API used for this model.
	Wire string `json:"wire,omitempty"`
	// MaxOutputTokens is the largest answer that the model server reports for the model, 0 when unknown. It stays in
	// the backend.
	MaxOutputTokens int `json:"-"`
}

// ModelList is the answer of GET /v1/models. Truncated is true when the provider offers more models than Items holds, so
// that a model which Items lacks can still be offered.
type ModelList struct {
	Items     List[Model] `json:"items"`
	Truncated bool        `json:"truncated,omitempty"`
	Card      *ModelCard  `json:"card,omitempty"`
}

// the selected model can be outside the first page of a truncated list.
type ModelCard struct {
	ID             string `json:"id"`
	ContextTokens  int    `json:"contextTokens"`
	MaxInputTokens int    `json:"maxInputTokens,omitempty"`
}

// ProviderStatus is an item of GET /v1/providers. Like Status, it names no URL and no key.
type ProviderStatus struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	ModelStatus
}

// ProvidersResponse is the answer of GET /v1/providers: the providers that an administrator enabled, in a fixed order.
type ProvidersResponse struct {
	DefaultProvider string               `json:"defaultProvider"`
	Providers       List[ProviderStatus] `json:"providers"`
}

// ProviderTestRequest is the body of POST /v1/providers/test, for an administrator of the organization. Without Key the
// stored key of the provider is used, unless WithoutStoredKey asks for a check with no key, as after a save that removes
// the stored key. Endpoint and CAPEM are those of the settings form, which may not be saved yet; a
// provider with a fixed URL ignores them, and without them the saved ones are used. Without Model or on
// POST /v1/providers/models, only the catalog is requested. Models is the allowlist of the settings form, saved or
// not, whose models that cannot work the answer names.
type ProviderTestRequest struct {
	Provider string   `json:"provider"`
	Key      string   `json:"key,omitempty"`
	Endpoint *string  `json:"endpoint,omitempty"`
	CAPEM    *string  `json:"caPEM,omitempty"`
	Model    string   `json:"model,omitempty"`
	Models   []string `json:"models,omitempty"`
	// WithoutStoredKey leaves the stored key out of the check. A typed Key is still used.
	WithoutStoredKey bool `json:"withoutStoredKey,omitempty"`
}

// MaxProviderKeySize is the byte limit of an API key.
const MaxProviderKeySize = 4096

// MaxProviderTestModels is the most models of the allowlist that a check takes.
const MaxProviderTestModels = 1000

// MaxProviderTestSize is the byte limit of the body of POST /v1/providers/test: 64 KiB for the key, the URL, the CA
// certificate and the model, and room for the largest allowlist even when every character of it is sent as a \uXXXX
// escape of 6 bytes, with the quotes and the comma of each id.
const MaxProviderTestSize = 64<<10 + MaxProviderTestModels*(MaxModelIDLength*len(`\u0000`)+len(`"",`))

// Validate implements Request.
func (r *ProviderTestRequest) Validate() error {
	switch {
	case r.Provider == "":
		return invalid("provider", "is required")
	case len(r.Key) > MaxProviderKeySize:
		return invalid("key", "is too long")
	case r.Endpoint != nil && len(*r.Endpoint) > 2048:
		return invalid("endpoint", "is too long")
	case utf8.RuneCountInString(r.Model) > MaxModelIDLength:
		return invalid("model", "is too long")
	case len(r.Models) > MaxProviderTestModels:
		return invalid("models", "has too many models")
	case slices.ContainsFunc(r.Models, func(model string) bool { return utf8.RuneCountInString(model) > MaxModelIDLength }):
		return invalid("models", "has a model id that is too long")
	}
	return nil
}

// ProviderTestResponse is the answer of POST /v1/providers/test. Models is every model that the provider lists, without
// the allowlist, or empty with ModelsProblem. TestedModel is the model of the test chat, which succeeded when
// ChatProblem is absent. TestedTools is true when the successful chat called the offered tool or the current catalog
// reports tool support for the tested model. Reply is the start of any answer text. IncompatibleModels are the models
// of the allowlist of the request that the list of the provider shows cannot work. Like every answer, it names no URL
// and no key.
type ProviderTestResponse struct {
	TestedTools        bool        `json:"testedTools,omitempty"`
	Models             List[Model] `json:"models"`
	ModelsProblem      *Error      `json:"modelsProblem,omitempty"`
	TestedModel        string      `json:"testedModel,omitempty"`
	Reply              string      `json:"reply,omitempty"`
	LatencyMs          int64       `json:"latencyMs,omitempty"`
	ChatProblem        *Error      `json:"chatProblem,omitempty"`
	IncompatibleModels []string    `json:"incompatibleModels,omitempty"`
}

// UsageGap describes an approximate accounting outage. An absent end means recovery is pending.
type UsageGap struct {
	StartedMS int64  `json:"startedMs"`
	EndedMS   int64  `json:"endedMs,omitempty"`
	Note      string `json:"note"`
}
