package plugin

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const (
	defaultContextTokens = 32768
	defaultChatTimeout   = 10 * time.Minute
	maxChatTimeout       = 30 * time.Minute
	discoveryTimeout     = 10 * time.Second
	// the model list of OpenRouter describes hundreds of models
	discoveryBodyLimit = 8 << 20
	// a failed read without a list is tried again after this
	failedDiscoveryTTL   = 2 * time.Second
	chatBodyLimit        = 16 << 20
	legacyModelField     = "modelCredential"
	minScreenedKeyLength = 16
	// pages of the model list of the Messages API, of up to 1000 models each
	maxCatalogPages = 5
	// the status of the Messages API for an overloaded service
	statusOverloaded = 529
	// the part of an error body that is read
	statusBodyLimit = 64 << 10
	// a longer name of a model is left out, and the browser makes one of the id
	maxDisplayNameLength = 200
	// the models of a list that the browser shows, in the order of the list, after the allowlist. OpenRouter lists a few
	// hundred, and a longer list would only make the pickers slow. A request is checked against the whole list
	maxListedModels = 1000
)

// errUpstreamMissing is the answer to a status 404 or 410. Only the caller knows what it asked for: the chat and the
// check name the model, so it stays for the model list.
var errUpstreamMissing = &contract.Error{
	Code:    contract.CodeUpstreamError,
	Message: "The model server has no model list at this address. An administrator can check the address in the settings of this plugin.",
}

type modelSettings struct {
	Endpoint       string `json:"modelEndpoint"`
	DefaultModel   string `json:"defaultModel"`
	ContextTokens  int    `json:"contextTokens"`
	TimeoutSeconds int    `json:"chatTimeoutSeconds"`
	CAPEM          string `json:"modelCAPEM"`
}

type modelCredential struct {
	Origin string `json:"origin"`
	Key    string `json:"key"`
}

type modelEndpoint struct {
	spec              providerSpec
	allowed           []string
	excluded          map[string]bool
	baseURL           *url.URL
	client            *netpolicy.Client
	defaultModel      string
	contextTokens     int
	contextConfigured bool
	timeout           time.Duration
	key               string
	problem           *contract.Error

	discoveryMu sync.Mutex
	now         func() time.Time
	inflight    *modelDiscovery
	// cached is the last list that was read, or the failure of a read while there is no list. listed tells which
	cached discoveryResult
	listed bool
	// lastRead is when the last read of the list started, expiresAt when the list goes stale
	lastRead, expiresAt time.Time
	// policy is what the caching headers of the kept list say
	policy catalogPolicy
	// a read failed since the last good read, which was logged
	readFailing      bool
	unsupportedTools map[string]time.Time
	contextLimits    map[string]reportedLimit
	cards            map[string]*cardRead
	ollamaPicks      map[string]*ollamaPick
	ollamaPending    int
}

func newModelEndpoint(spec providerSpec, settings providerSettings, credential string, timeout time.Duration) *modelEndpoint {
	m := &modelEndpoint{spec: spec, timeout: timeout, now: time.Now}
	cfg, problem := m.clientConfig(settings, credential)
	if problem != nil {
		m.problem = problem
		return m
	}
	client, err := netpolicy.New(cfg)
	switch {
	case errors.Is(err, netpolicy.ErrInvalidConfig):
		m.problem = &contract.Error{Code: contract.CodeNotConfigured, Message: "The model URL, credential, or operator origin list is invalid."}
	case err != nil:
		m.problem = modelFailure(err)
	default:
		m.client = client
	}
	return m
}

func (m *modelEndpoint) clientConfig(settings providerSettings, credentialJSON string) (netpolicy.Config, *contract.Error) {
	m.contextTokens = defaultContextTokens
	if settings.ContextTokens < 0 {
		return netpolicy.Config{}, &contract.Error{Code: contract.CodeNotConfigured, Message: "The model context size must be positive."}
	}
	// Older pages filled in 32768 even when the administrator left the field empty.
	if settings.ContextTokens > 0 && (settings.ContextTokens != defaultContextTokens || settings.ContextConfigured) {
		m.contextConfigured = true
		m.contextTokens = settings.ContextTokens
	}
	m.defaultModel = strings.TrimSpace(settings.DefaultModel)
	if len(settings.ExcludedModels) > 0 {
		m.excluded = make(map[string]bool, len(settings.ExcludedModels))
		for _, id := range settings.ExcludedModels {
			m.excluded[strings.TrimSpace(id)] = true
		}
	}
	for _, model := range settings.Models {
		if model = strings.TrimSpace(model); model != "" {
			m.allowed = append(m.allowed, model)
		}
	}
	endpoint, caPEM := m.spec.address(settings)
	if endpoint == "" {
		return netpolicy.Config{}, &contract.Error{Code: contract.CodeNotConfigured, Message: "Configure the model endpoint in the plugin settings."}
	}
	u, err := url.Parse(endpoint)
	if err != nil || !u.IsAbs() || u.Host == "" || u.RawQuery != "" || u.ForceQuery || strings.Contains(endpoint, "#") {
		return netpolicy.Config{}, &contract.Error{Code: contract.CodeNotConfigured, Message: "The model base URL must be an absolute HTTP or HTTPS URL without a query or fragment."}
	}
	m.baseURL = u
	var credential modelCredential
	if json.Unmarshal([]byte(credentialJSON), &credential) == nil && netpolicy.SameOrigin(u, credential.Origin) {
		m.key = credential.Key
	}
	if m.spec.keyRequired && m.key == "" {
		return netpolicy.Config{}, &contract.Error{
			Code:    contract.CodeNotConfigured,
			Message: fmt.Sprintf("Enter the API key of %s in the plugin settings.", m.spec.label),
		}
	}
	cfg := netpolicy.Config{
		Endpoint:        endpoint,
		Kind:            netpolicy.Model,
		Timeout:         m.timeout,
		MaxRequestBytes: chatBodyLimit,
	}
	if m.spec.wire == wireMessages {
		// both are bound to the origin like a bearer token, and netpolicy drops headers of the request itself
		cfg.SecretHeaders = map[string]string{"X-Api-Key": m.key, "Anthropic-Version": anthropicVersion}
	} else {
		cfg.BearerToken = m.key
	}
	if raw := strings.TrimSpace(os.Getenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS")); raw != "" {
		for origin := range strings.SplitSeq(raw, ",") {
			cfg.AllowedOrigins = append(cfg.AllowedOrigins, strings.TrimSpace(origin))
		}
	}
	if caPEM != "" {
		pool, err := x509.SystemCertPool()
		if err != nil || !pool.AppendCertsFromPEM([]byte(caPEM)) {
			return netpolicy.Config{}, &contract.Error{Code: contract.CodeNotConfigured, Message: "The model CA certificate could not be loaded."}
		}
		cfg.RootCAs = pool
	}
	return cfg, nil
}

// status describes the provider. reload reads its model list past the cache.
func (m *modelEndpoint) status(ctx context.Context, reload bool) contract.ModelStatus {
	result := m.discoverList(ctx, reload)
	models, problem := result.models, result.problem
	otherModels := false
	selected := ""
	if problem == nil {
		switch {
		case len(models) == 0 && (len(m.allowed) > 0 || len(m.excluded) > 0):
			problem = &contract.Error{Code: contract.CodeModelNotAllowed, Message: "The provider offers none of the models that an administrator allowed."}
		case len(models) == 0 && result.onlyUnsuitable:
			problem = errNoCompatibleModels
		case len(models) == 0:
			problem = errNoModelsAdvertised
		default:
			// the list was read, so a turn that names one of its models works without a default model that the provider
			// offers. without a default, a list of several models leaves the pick to the user
			selected, problem = m.selectModel("", result)
			otherModels = problem != nil && slices.ContainsFunc(models, func(model contract.Model) bool { return model.Chat })
		}
	}
	defaultModel := m.defaultModel
	if m.echoesKey(defaultModel) || m.excluded[defaultModel] {
		defaultModel = ""
	}
	if problem != nil && problem.Code == contract.CodeModelIncompatible {
		defaultModel = ""
	}
	if defaultModel == "" {
		defaultModel = selected
	}
	return contract.ModelStatus{
		ComponentStatus:   contract.ComponentStatus{Ready: problem == nil, Problem: problem},
		DefaultModel:      defaultModel,
		ContextTokens:     m.contextTokens,
		ContextConfigured: m.contextConfigured,
		KeySet:            m.key != "",
		OtherModels:       otherModels,
	}
}

// address is the base URL of the provider with the settings, and the CA certificate that it trusts. A provider with a
// fixed URL takes neither the URL nor a CA certificate from the settings.
func (spec providerSpec) address(settings providerSettings) (endpoint, caPEM string) {
	if spec.baseURL != "" {
		return spec.baseURL, ""
	}
	endpoint = strings.TrimSpace(settings.Endpoint)
	if endpoint == "" {
		endpoint = spec.defaultURL
	}
	return endpoint, settings.CAPEM
}

// modelCatalog is a page of GET models. The Messages API names the context size max_input_tokens, and it pages.
type modelCatalog struct {
	Data    []catalogModel `json:"data"`
	HasMore bool           `json:"has_more"`
	LastID  string         `json:"last_id"`
}

// catalogModel is a model of the list. The fields that only some providers send are read one by one, so that a value of
// another type leaves out that field and not the list.
type catalogModel struct {
	ID             string `json:"id"`
	ContextLength  int    `json:"context_length"`
	MaxInputTokens int    `json:"max_input_tokens"`
	MaxTokens      int    `json:"max_tokens"`
	// display_name of the Messages API, name of OpenRouter
	DisplayName json.RawMessage `json:"display_name"`
	Name        json.RawMessage `json:"name"`
	// Unix seconds of OpenAI and OpenRouter, an RFC 3339 time of the Messages API
	Created   json.RawMessage `json:"created"`
	CreatedAt json.RawMessage `json:"created_at"`
	// what a model of OpenRouter reads and writes, and the request parameters that it takes
	Architecture        json.RawMessage `json:"architecture"`
	SupportedParameters json.RawMessage `json:"supported_parameters"`
	Endpoints           json.RawMessage `json:"endpoints"`
	Reasoning           json.RawMessage `json:"reasoning"`
	Capabilities        json.RawMessage `json:"capabilities"`
}

func (c catalogModel) displayName() string {
	for _, raw := range []json.RawMessage{c.DisplayName, c.Name} {
		var name string
		if json.Unmarshal(raw, &name) == nil {
			if name = strings.TrimSpace(name); name != "" && utf8.RuneCountInString(name) <= maxDisplayNameLength && !hasHiddenCharacters(name) {
				return name
			}
		}
	}
	return ""
}

// invisibleCharacters show as nothing: format characters such as a bidi override or a zero-width space, variation
// selectors, and the other default ignorable characters, such as the Hangul fillers
var invisibleCharacters = []*unicode.RangeTable{unicode.Cf, unicode.Variation_Selector, unicode.Other_Default_Ignorable_Code_Point}

// hiddenCharacters are the invisible characters, the control characters and the line and paragraph separators
var hiddenCharacters = append(slices.Clone(invisibleCharacters), unicode.Cc, unicode.Zl, unicode.Zp)

// hasHiddenCharacters tells whether a text has a hidden character, which can make a name look like that of another
// model.
func hasHiddenCharacters(text string) bool {
	return strings.ContainsFunc(text, func(r rune) bool { return unicode.In(r, hiddenCharacters...) })
}

// plainText drops the invisible characters of a text from a model server and makes each control character a space.
func plainText(text string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case unicode.In(r, invisibleCharacters...):
			return -1
		case unicode.Is(unicode.Cc, r):
			return ' '
		}
		return r
	}, text)
}

// created is the release of the model in Unix seconds, 0 when the list does not say.
func (c catalogModel) created() int64 {
	var seconds int64
	if json.Unmarshal(c.Created, &seconds) == nil && seconds > 0 {
		return seconds
	}
	var text string
	if json.Unmarshal(c.CreatedAt, &text) == nil {
		// the Messages API gives the epoch for a release date that it does not know
		if at, err := time.Parse(time.RFC3339, text); err == nil && at.Unix() > 0 {
			return at.Unix()
		}
	}
	return 0
}

func namedChatModel(id string, openAI bool) bool {
	id = strings.ToLower(id)
	words := strings.FieldsFunc(id, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	if slices.ContainsFunc(words, func(word string) bool { return slices.Contains(otherModelWords, word) }) ||
		strings.Contains(id, "turbo-instruct") {
		return false
	}
	if !openAI {
		return true
	}
	// the words of the id joined by "-", so that a pattern matches whole words in a row
	joined := "-" + strings.Join(words, "-") + "-"
	return !slices.ContainsFunc(openAIOtherModels, func(pattern string) bool { return strings.Contains(joined, "-"+pattern+"-") })
}

// words of the ids of models for embeddings, speech, transcription, images, moderation and ranking, and of models that
// take only the older completions API
var otherModelWords = []string{
	"embed", "embedding", "embeddings", "minilm", "bge", "rerank", "reranker",
	"whisper", "tts", "transcribe", "speech", "audio", "realtime",
	"dall", "image", "sora", "moderation", "davinci", "babbage",
}

// OpenAI lists model IDs without a kind. Hide specialized or restricted families from suggestions.
// The now-deprecated GPT-5.3-Codex supported function calling on the Responses endpoint used here.
// https://developers.openai.com/api/docs/models/gpt-5.3-codex
var openAIOtherModels = []string{"live", "search", "deep-research", "computer-use", "healthcare"}

// fetchModels applies the allowlist and keeps advertised incompatibilities available to the chat and picker. A list
// that the provider confirmed with a 304 is not read again.
func (m *modelEndpoint) fetchModels(ctx context.Context, kept catalogPolicy) (catalogRead, *contract.Error) {
	read, problem := m.listModels(ctx, kept, slices.Concat(m.allowed, []string{m.defaultModel}))
	if problem != nil || read.notModified {
		return read, problem
	}
	models := m.filterAllowed(read.models)
	if len(m.allowed) > 0 {
		// the allowlist names models of its own, which the provider no longer offers
		read.onlyUnsuitable = false
	}
	m.enrichOllama(ctx, models, m.defaultModel)
	m.promoteChatModels(models)
	read.models = models
	return read, nil
}

func (m *modelEndpoint) filterAllowed(models []contract.Model) []contract.Model {
	if len(m.allowed) == 0 && len(m.excluded) == 0 {
		return models
	}
	return slices.DeleteFunc(models, func(model contract.Model) bool {
		return m.excluded[model.ID] || (len(m.allowed) > 0 && !slices.Contains(m.allowed, model.ID))
	})
}

func (m *modelEndpoint) promoteChatModels(models []contract.Model) {
	for i := range models {
		if !models[i].Incompatible && (len(m.allowed) != 0 || models[i].ID == m.defaultModel) {
			models[i].Chat = true
		}
	}
}

func listedModels(models []contract.Model) []contract.Model {
	if len(models) <= maxListedModels {
		return models
	}
	// retain the provider's order within each group without sorting or mutating the cached list.
	listed := make([]contract.Model, 0, maxListedModels)
	for _, compatible := range []bool{true, false} {
		for _, model := range models {
			if model.Chat == compatible {
				listed = append(listed, model)
				if len(listed) == maxListedModels {
					return listed
				}
			}
		}
	}
	return listed
}

// listModels gives every model of the list of the provider, with what its caching headers say. With the policy of a
// kept list that has validators it asks whether the list changed. A model whose catalog fields show that it cannot or
// should not work as the assistant, as those of OpenRouter can, is left out, unless keep names it: the configured
// default, the allowlist and the model of a check still get a compatibility notice.
func (m *modelEndpoint) listModels(ctx context.Context, kept catalogPolicy, keep []string) (catalogRead, *contract.Error) {
	var read catalogRead
	var models []contract.Model
	seen := make(map[string]bool)
	tooLong := false
	unsuitable := 0
	query := url.Values{}
	if m.spec.wire == wireMessages {
		query.Set("limit", "1000")
	}
	for page := 1; ; page++ {
		catalog, policy, notModified, problem := m.fetchCatalog(ctx, query, kept)
		if problem != nil || notModified {
			return catalogRead{notModified: notModified, policy: policy}, problem
		}
		if page == 1 {
			read.policy = policy
		} else {
			// the strictest page decides, and the validators of the first page do not stand for the others
			read.policy = read.policy.and(policy)
		}
		kept = catalogPolicy{}
		for _, model := range catalog.Data {
			name := model.displayName()
			if m.echoesKey(model.ID) || m.echoesKey(name) {
				return catalogRead{}, modelFailure(netpolicy.ErrUpstream)
			}
			// a longer id could not be stored with a conversation, and a chat that names it is refused as not offered
			if utf8.RuneCountInString(model.ID) > contract.MaxModelIDLength {
				tooLong = true
				continue
			}
			// a name made of such an id could look like that of another model
			if strings.TrimSpace(model.ID) == "" || seen[model.ID] || hasHiddenCharacters(model.ID) {
				continue
			}
			seen[model.ID] = true
			entry := contract.Model{
				ID: model.ID, DisplayName: name, ContextTokens: max(0, model.ContextLength),
				Created: model.created(), Chat: true, Wire: string(m.spec.wire),
			}
			if model.applyCapabilities(m.spec.id, &entry) && !slices.Contains(keep, entry.ID) {
				unsuitable++
				if entry.Incompatible {
					read.leftOut = append(read.leftOut, entry.ID)
				}
				continue
			}
			models = append(models, entry)
		}
		if m.spec.wire != wireMessages || !catalog.HasMore || catalog.LastID == "" || page == maxCatalogPages {
			break
		}
		query.Set("after_id", catalog.LastID)
	}
	if len(models) == 0 && tooLong {
		return catalogRead{}, &contract.Error{
			Code:    contract.CodeUpstreamError,
			Message: fmt.Sprintf("The model endpoint advertised only model ids longer than %d characters, which this plugin does not take.", contract.MaxModelIDLength),
		}
	}
	read.models, read.onlyUnsuitable = models, len(models) == 0 && unsuitable > 0
	return read, nil
}

// fetchCatalog reads a page of the model list, conditionally with the validators of the kept policy. notModified is
// true when the provider answered them with 304, and the policy is then the kept one updated by the 304.
func (m *modelEndpoint) fetchCatalog(ctx context.Context, query url.Values, kept catalogPolicy) (
	catalog modelCatalog, policy catalogPolicy, notModified bool, problem *contract.Error,
) {
	req, problem := m.newRequest(ctx, http.MethodGet, "models", query, "application/json", nil)
	if problem != nil {
		return catalog, policy, false, problem
	}
	validators := kept.validators()
	validators.apply(req.Header)
	requested := m.now()
	response, err := m.client.Do(req)
	if err != nil {
		return catalog, policy, false, modelFailure(err)
	}
	received := m.now()
	if response.StatusCode == http.StatusNotModified && validators != (catalogValidators{}) {
		response.Body.Close()
		return catalog, kept.revalidated(response.Header, requested, received, m.spec.catalogTTL()), true, nil
	}
	policy = readCatalogPolicy(response.Header, requested, received, m.spec.catalogTTL())
	if problem = m.statusProblem(ctx, response, "models"); problem != nil {
		return catalog, policy, false, problem
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, discoveryBodyLimit+1))
	if err != nil {
		return catalog, policy, false, modelFailure(err)
	}
	if len(body) > discoveryBodyLimit {
		return catalog, policy, false, modelFailure(netpolicy.ErrResponseTooLarge)
	}
	if json.Unmarshal(body, &catalog) != nil || catalog.Data == nil {
		return catalog, policy, false, &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint returned an invalid model list."}
	}
	return catalog, policy, false, nil
}

func (m *modelEndpoint) echoesKey(value string) bool {
	return len(m.key) >= minScreenedKeyLength && strings.Contains(value, m.key)
}

func (m *modelEndpoint) validExplicitModel(id string) bool {
	return id != "" && utf8.RuneCountInString(id) <= contract.MaxModelIDLength && !hasHiddenCharacters(id) && !m.echoesKey(id)
}

func (m *modelEndpoint) selectModel(requested string, catalog discoveryResult) (string, *contract.Error) {
	if catalog.problem != nil {
		return "", catalog.problem
	}
	advertised := catalog.models
	if requested == "" {
		requested = m.defaultModel
	}
	only, available, incompatible := "", 0, 0
	incompatiblePick := false
	for _, model := range advertised {
		if model.Incompatible {
			incompatible++
			incompatiblePick = incompatiblePick || model.ID == requested
		} else if model.ID == requested {
			return requested, nil
		}
		if model.Chat {
			only = model.ID
			available++
		}
	}
	if requested == "" && available == 1 {
		return only, nil
	}
	if incompatible > 0 && (incompatible == len(advertised) || (incompatiblePick && available == 0)) {
		return "", errNoCompatibleModels
	}
	if incompatiblePick {
		return "", errModelIncompatible
	}
	if requested == "" && len(m.allowed) == 0 && len(advertised) > 0 && available == 0 && incompatible == 0 {
		return "", errNoModelsAdvertised
	}
	if requested != "" && requested == m.defaultModel && !m.echoesKey(requested) {
		return "", modelNotOffered(requested, "")
	}
	return "", &contract.Error{
		Code:    contract.CodeModelNotAllowed,
		Message: "Select a model advertised by the configured endpoint.",
		Field:   "model",
	}
}

var errNoModelsAdvertised = &contract.Error{
	Code: contract.CodeUpstreamError, Message: "The model endpoint advertised no models.",
}

var errModelIncompatible = &contract.Error{
	Code: contract.CodeModelIncompatible, Field: "model",
	Message: "This model can't work with the assistant. Choose another model.",
}

var errNoCompatibleModels = &contract.Error{
	Code: contract.CodeModelIncompatible, Field: "model",
	Message: "This provider has no models that can work with the assistant.",
}

// modelNotOffered names a model from the settings or the model list, never one that only the request named. since is
// " any more" for a model that the server had before.
func modelNotOffered(model, since string) *contract.Error {
	return &contract.Error{
		Code: contract.CodeModelNotAllowed,
		Message: fmt.Sprintf("The model server does not offer the model %q%s. "+
			"An administrator can choose another one in the settings of this plugin.", model, since),
	}
}

// request sends a request and gives a response with a 2xx status.
func (m *modelEndpoint) request(ctx context.Context, method, path string, query url.Values, accept string, body io.Reader) (*http.Response, *contract.Error) {
	response, problem := m.send(ctx, method, path, query, accept, body)
	if problem != nil {
		return nil, problem
	}
	if problem = m.statusProblem(ctx, response, path); problem != nil {
		return nil, problem
	}
	return response, nil
}

// send sends a request and gives a response with any status.
func (m *modelEndpoint) send(ctx context.Context, method, path string, query url.Values, accept string, body io.Reader) (*http.Response, *contract.Error) {
	req, problem := m.newRequest(ctx, method, path, query, accept, body)
	if problem != nil {
		return nil, problem
	}
	attempt := m.beginUsage(ctx, accept)
	response, err := m.client.Do(req)
	if err != nil {
		return nil, modelFailure(err)
	}
	if attempt != nil {
		response.Body = &usageBody{response.Body, attempt}
	}
	return response, nil
}

// newRequest makes a request to a path under the base URL.
func (m *modelEndpoint) newRequest(ctx context.Context, method, path string, query url.Values, accept string, body io.Reader) (*http.Request, *contract.Error) {
	target := m.baseURL.JoinPath(path)
	target.RawQuery = query.Encode()
	req, err := m.client.NewRequest(ctx, method, *target, body)
	if err != nil {
		return nil, &contract.Error{Code: contract.CodeNotConfigured, Message: "The model request URL could not be constructed."}
	}
	req.Header.Set("Accept", accept)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return req, nil
}

// statusProblem closes the body of a response without a 2xx status, logs the failure and says what the status means.
// path is the path of the request under the base URL. A provider can say in the body of a 429 that the account has no
// credit left, which waiting does not change.
func (m *modelEndpoint) statusProblem(ctx context.Context, response *http.Response, path string) *contract.Error {
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		return nil
	}
	defer response.Body.Close()
	failure := m.failure(ctx, response, path)
	switch response.StatusCode {
	case http.StatusBadRequest, http.StatusUnprocessableEntity, http.StatusNotFound:
		if m.toolRefusal(ctx, path, failure) {
			return errModelIncompatible
		}
	}
	switch response.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden:
		return &contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The model endpoint rejected authentication."}
	case http.StatusPaymentRequired:
		return noCredit(m.spec.label)
	case http.StatusRequestTimeout, http.StatusGatewayTimeout:
		return modelFailure(context.DeadlineExceeded)
	case http.StatusNotFound, http.StatusGone:
		return errUpstreamMissing
	case http.StatusBadRequest, http.StatusUnprocessableEntity, http.StatusRequestEntityTooLarge:
		if call, _ := ctx.Value(upstreamCallKey{}).(*upstreamCall); call != nil {
			if problem := m.contextOverflow(call.model, failure.contextLimit, call.fixedPromptTokens); problem != nil {
				return problem
			}
		}
		if response.StatusCode == http.StatusRequestEntityTooLarge {
			return m.answeredWithError(response.StatusCode, failure)
		}
		return m.refused(ctx, response.StatusCode, failure)
	case http.StatusTooManyRequests:
		if slices.Contains(billingCodes, failure.code) || failure.kind == "insufficient_quota" {
			return noCredit(m.spec.label)
		}
		return rateLimited()
	case statusOverloaded:
		return overloaded()
	default:
		return m.answeredWithError(response.StatusCode, failure)
	}
}

// the error codes of a 429 of OpenAI for an account whose credit or spending limit is used up
var billingCodes = []string{
	"credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded",
	"api_key_spend_limit_exceeded", "organization_usage_limit_exceeded",
}

func noCredit(label string) *contract.Error {
	return &contract.Error{
		Code: contract.CodeUpstreamError,
		Message: fmt.Sprintf("No credit left on the %s account, or it reached its spending limit. "+
			"Add credit or raise the limit in the billing settings of the account, then try again.", label),
	}
}

func rateLimited() *contract.Error {
	return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model provider's rate limit was reached. Wait a moment and try again."}
}

func overloaded() *contract.Error {
	return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model provider is overloaded. Try again in a moment."}
}

func modelFailure(err error) *contract.Error {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return &contract.Error{Code: contract.CodeUpstreamTimeout, Message: "The model request timed out."}
	case errors.Is(err, netpolicy.ErrDestinationDenied):
		return &contract.Error{Code: contract.CodeDestinationDenied, Message: "The model destination is denied by the outbound policy."}
	case errors.Is(err, netpolicy.ErrNameResolution):
		return &contract.Error{Code: contract.CodeUpstreamUnreachable, Message: "The model hostname could not be resolved."}
	case errors.Is(err, netpolicy.ErrConnection):
		return &contract.Error{Code: contract.CodeUpstreamUnreachable, Message: "The model endpoint could not be reached."}
	case errors.Is(err, netpolicy.ErrTLSTrust):
		return &contract.Error{Code: contract.CodeUpstreamUnreachable, Message: "The model endpoint's TLS certificate could not be verified."}
	case errors.Is(err, netpolicy.ErrTLSProtocol):
		return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint did not complete the TLS or HTTP exchange."}
	case errors.Is(err, netpolicy.ErrRequestTooLarge):
		return chatTooLarge()
	case errors.Is(err, netpolicy.ErrResponseTooLarge):
		return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint exceeded the response size limit."}
	default:
		return &contract.Error{Code: contract.CodeUpstreamError, Message: "The model endpoint could not complete the request."}
	}
}
