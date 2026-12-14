package plugin

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// what of the error body of a provider is shown and logged
const (
	maxReasonLength = 300
	// a word that holds this many bytes of the key in a row is hidden
	keyFragmentLength = 8
	// a run of letters and digits this long, with both in it, is taken for a key or a token
	secretRunLength = 20
	hiddenWord      = "[hidden]"
	// the longest tool call id that OpenAI takes
	maxCallIDLength = 40
	// the layers of percent-encoding that the screen decodes; a word with more is hidden, so that the work stays linear
	maxDecodeLayers = 3
)

var errorFieldPattern = regexp.MustCompile(`^[A-Za-z0-9_.\-]{1,64}$`)

// upstreamFailure is what a provider said in the body of a response without a 2xx status, screened: the error of
// OpenAI {"error":{"message","type","code","param"}}, of the Messages API {"type":"error","error":{"type","message"}},
// or {"error":"message"}. A field that is not there, or does not pass the screen, is empty.
type upstreamFailure struct {
	code, kind, param, message string
	contextLimit               int
}

func (f upstreamFailure) refusesTools() bool {
	if (f.code == "unsupported_parameter" || f.code == "unsupported_value") && (f.param == "tools" || f.param == "tool_choice") {
		return true
	}
	message := strings.ToLower(f.message)
	return strings.Contains(message, "does not support tools") ||
		strings.Contains(message, "does not support tool calling") ||
		strings.Contains(message, "no endpoints found that support tool use")
}

// upstreamCall is a request that a chat or a check sends for a model. statusProblem names the model in a refusal and
// keeps the refusal here, so that the caller can tell it from the other problems.
type upstreamCall struct {
	fixedPromptTokens int
	model, name       string
	refusal           *contract.Error
}

type upstreamCallKey struct{}

// withUpstreamCall gives a context for the requests of a chat with the model, named as in the model list.
func withUpstreamCall(ctx context.Context, model string, models []contract.Model) (context.Context, *upstreamCall) {
	call := &upstreamCall{model: model, name: model}
	for _, listed := range models {
		if listed.ID == model && listed.DisplayName != "" {
			call.name = listed.DisplayName
		}
	}
	return context.WithValue(ctx, upstreamCallKey{}, call), call
}

// failure reads the error body of a response, bounded, and writes one warning about the request: the provider, the
// model, the path under the base URL, the status and the screened fields. Never the URL, a query or a header, and for
// a 401 or a 403 no message, because providers repeat a part of the key there. A redirect names the host it points
// to, and nothing else of the address.
func (m *modelEndpoint) failure(ctx context.Context, response *http.Response, path string) upstreamFailure {
	data, _ := io.ReadAll(io.LimitReader(response.Body, statusBodyLimit))
	failure := m.parseFailure(data)
	args := []any{"provider", m.spec.id}
	if call, _ := ctx.Value(upstreamCallKey{}).(*upstreamCall); call != nil {
		args = append(args, "model", call.model)
	}
	args = append(args, "path", path, "status", response.StatusCode)
	fields := []string{"code", failure.code}
	if response.StatusCode != http.StatusUnauthorized && response.StatusCode != http.StatusForbidden {
		fields = append(fields, "type", failure.kind, "param", failure.param, "message", failure.message)
	}
	for i := 0; i < len(fields); i += 2 {
		if fields[i+1] != "" {
			args = append(args, fields[i], fields[i+1])
		}
	}
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		if u, err := url.Parse(response.Header.Get("Location")); err == nil && u.Host != "" && !m.echoesKey(u.Host) {
			args = append(args, "location", u.Host)
		}
	}
	// the reads of the model list log only the first failure of a streak
	if ctx.Value(quietFailureKey{}) == nil {
		backend.Logger.Warn("Model provider request failed", args...)
	}
	return failure
}

func (m *modelEndpoint) warnStreamFailure(model, code, kind string) {
	screen := m.failureScreen()
	fields := []any{"provider", m.spec.id}
	if value := screen.reason(model); value != "" {
		fields = append(fields, "model", value)
	}
	for _, field := range []struct{ name, value string }{{"code", code}, {"type", kind}} {
		if value := screen.field(field.value); value != "" && (m.key == "" || !strings.Contains(value, m.key)) {
			fields = append(fields, field.name, value)
		}
	}
	backend.Logger.Warn("Model provider stream failed", fields...)
}

func (m *modelEndpoint) parseFailure(data []byte) upstreamFailure {
	var body struct {
		Error json.RawMessage `json:"error"`
	}
	if json.Unmarshal(data, &body) != nil {
		return upstreamFailure{}
	}
	screen := m.failureScreen()
	var message string
	if json.Unmarshal(body.Error, &message) == nil {
		screened := screen.screenedText(message)
		return upstreamFailure{message: screen.trimKeyPrefix(screened), contextLimit: screenedLimit(message, screened)}
	}
	var detail struct {
		Code    json.RawMessage `json:"code"`
		Type    json.RawMessage `json:"type"`
		Param   json.RawMessage `json:"param"`
		Message json.RawMessage `json:"message"`
	}
	if json.Unmarshal(body.Error, &detail) != nil {
		return upstreamFailure{}
	}
	message = jsonText(detail.Message)
	screened := screen.screenedText(message)
	return upstreamFailure{
		code:         screen.field(jsonText(detail.Code)),
		kind:         screen.field(jsonText(detail.Type)),
		param:        screen.field(jsonText(detail.Param)),
		message:      screen.trimKeyPrefix(screened),
		contextLimit: screenedLimit(message, screened),
	}
}

// jsonText is a JSON string, or the text of a JSON number, such as the numeric code of some servers.
func jsonText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var number json.Number
	if json.Unmarshal(raw, &number) == nil {
		return number.String()
	}
	return ""
}

type failureScreen struct {
	key       string
	fragments keyFragments
}

type keyFragments map[string]struct{}

// Index each byte window once so the cost per word is independent of the key length.
func (m *modelEndpoint) failureScreen() failureScreen {
	if len(m.key) < minScreenedKeyLength {
		return failureScreen{key: m.key}
	}
	fragments := make(keyFragments, len(m.key)-keyFragmentLength+1)
	for i := 0; i+keyFragmentLength <= len(m.key); i++ {
		fragments[m.key[i:i+keyFragmentLength]] = struct{}{}
	}
	return failureScreen{key: m.key, fragments: fragments}
}

func (m failureScreen) field(field string) string {
	if !errorFieldPattern.MatchString(field) || m.fragments.secretLike(field) {
		return ""
	}
	return field
}

// reason gives the message of a provider as plain text of at most maxReasonLength characters. A message that
// holds the key is dropped, whatever the length of the key, and a word that looks like a key, a token or an address is
// hidden.
func (m failureScreen) reason(message string) string {
	return m.trimKeyPrefix(m.screenedText(message))
}

// A possible split key prefix must be trimmed from displayed text, but a single
// trailing "s" in "tokens" is harmless when extracting only a number.
func (m failureScreen) screenedText(message string) string {
	// first, so that a zero-width character inside the key does not hide it
	message = plainText(message)
	if m.key != "" && strings.Contains(message, m.key) {
		return ""
	}
	words := strings.Fields(message)
	afterBearer := false
	for i, word := range words {
		if afterBearer || m.fragments.secretLike(word) {
			words[i] = hiddenWord
		}
		afterBearer = strings.EqualFold(trimWord(word), "bearer")
	}
	reason := strings.Join(words, " ")
	if utf8.RuneCountInString(reason) > maxReasonLength {
		reason = string([]rune(reason)[:maxReasonLength])
	}
	return reason
}
func (m failureScreen) trimKeyPrefix(reason string) string {
	if len(m.key) >= minScreenedKeyLength {
		reason = reason[:len(reason)-startOfKey(reason, m.key)]
	}
	return strings.TrimSpace(reason)
}

func trimWord(word string) string {
	return strings.Trim(word, "\"'`()[]{}<>,;:!?.")
}

// secretLike tells whether a word looks like a key or a bearer token, a masked key, a part of the key, or an address,
// also one with user:password@ in front of the host, and also when it is percent-encoded up to maxDecodeLayers times.
// A word with another encoded layer after those is hidden whole.
func (fragments keyFragments) secretLike(word string) bool {
	for layer := 0; ; layer++ {
		core := trimWord(word)
		if core == "" {
			return false
		}
		if fragments.plainSecretLike(core) {
			return true
		}
		decoded, err := url.PathUnescape(core)
		if err != nil || decoded == core {
			return false
		}
		if layer == maxDecodeLayers {
			return true
		}
		word = decoded
	}
}

// plainSecretLike is secretLike for one layer of a word, trimmed and not empty.
func (fragments keyFragments) plainSecretLike(core string) bool {
	lower := strings.ToLower(core)
	if strings.HasPrefix(lower, "sk-") || strings.HasPrefix(lower, "sk_") || strings.Contains(core, "***") ||
		strings.Contains(core, "…") || strings.Contains(core, "...") || strings.Contains(core, "://") {
		return true
	}
	if at := strings.LastIndexByte(core, '@'); at > 0 && strings.ContainsRune(core[:at], ':') {
		return true
	}
	host := core
	if h, _, err := net.SplitHostPort(core); err == nil {
		host = h
	}
	if net.ParseIP(host) != nil {
		return true
	}
	if len(fragments) > 0 {
		for i := 0; i+keyFragmentLength <= len(core); i++ {
			if _, found := fragments[core[i:i+keyFragmentLength]]; found {
				return true
			}
		}
	}
	run, letters, digits := 0, false, false
	for _, r := range core {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			run, letters, digits = 0, false, false
			continue
		}
		run++
		letters = letters || unicode.IsLetter(r)
		digits = digits || unicode.IsDigit(r)
		if run >= secretRunLength && letters && digits {
			return true
		}
	}
	return false
}

// refused is the problem of a request that the provider did not take, with the reason of the provider.
func (m *modelEndpoint) refused(ctx context.Context, status int, failure upstreamFailure) *contract.Error {
	call, _ := ctx.Value(upstreamCallKey{}).(*upstreamCall)
	text := m.spec.subject() + " did not accept the request"
	if call != nil {
		text += " for " + call.name
	}
	if failure.message == "" {
		text += fmt.Sprintf(" (status %d)", status)
	}
	problem := &contract.Error{Code: contract.CodeUpstreamError, Message: withReason(text, failure.message)}
	if call != nil {
		call.refusal = problem
	}
	return problem
}

// answeredWithError is the problem of a response with a status that has no meaning of its own here.
func (m *modelEndpoint) answeredWithError(status int, failure upstreamFailure) *contract.Error {
	text := fmt.Sprintf("%s answered with an error (status %d)", m.spec.subject(), status)
	if status >= 300 && status < 400 {
		text = fmt.Sprintf("%s sent the request elsewhere (status %d), which this plugin does not follow", m.spec.subject(), status)
	}
	return &contract.Error{Code: contract.CodeUpstreamError, Message: withReason(text, failure.message)}
}

func withReason(text, reason string) string {
	if reason == "" {
		return text + "."
	}
	if !strings.ContainsAny(reason[len(reason)-1:], ".!?") {
		reason += "."
	}
	return text + ": " + reason
}

// subject names the provider at the start of a sentence.
func (spec providerSpec) subject() string {
	if spec.id == "custom" {
		return "The model server"
	}
	return spec.label
}

// shortCallID gives a tool call id that is too long for OpenAI a short one, the same for the call and for its result.
// Other servers make longer ids, and so does this plugin for a call that came without one.
func shortCallID(id string) string {
	if len(id) <= maxCallIDLength {
		return id
	}
	sum := sha256.Sum256([]byte(id))
	return "call_" + hex.EncodeToString(sum[:16])
}
