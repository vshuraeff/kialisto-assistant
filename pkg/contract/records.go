package contract

import (
	"encoding/json"
	"fmt"
	"regexp"
	"time"
	"unicode/utf8"
)

// limits of the text fields, in characters.
const (
	maxNameLength        = 200
	maxDescriptionLength = 1000
	maxContentLength     = 32768
)

// MaxModelIDLength bounds a model id, in characters. Model discovery leaves out longer ids, so every model that a user
// can pick can also be stored with a conversation.
const MaxModelIDLength = 512

// Scope tells who sees a record.
type Scope string

const (
	// ScopeUser records are private to their owner.
	ScopeUser Scope = "user"
	// ScopeOrg records are shared in the org, and only an Admin changes them.
	ScopeOrg Scope = "org"
)

// AssistantMode selects the system prompt and the tools of a conversation.
type AssistantMode string

const (
	ModeChat          AssistantMode = "chat"
	ModeDashboard     AssistantMode = "dashboard"
	ModeInvestigation AssistantMode = "investigation"
	ModeLearn         AssistantMode = "learn"
)

// Record holds the fields that the server sets. The owner and the org are known to the server only, so
// they are not part of any wire type.
type Record struct {
	ID    string `json:"id"`
	Scope Scope  `json:"scope"`
	// Version grows with every change. An update or delete with another version is a version_conflict.
	Version   int64     `json:"version"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// CreateMeta is the part that all create requests have in common.
type CreateMeta struct {
	Scope Scope `json:"scope"`
}

func (m CreateMeta) check() error {
	if m.Scope != ScopeUser && m.Scope != ScopeOrg {
		return invalid("scope", "must be user or org")
	}
	return nil
}

// UpdateMeta is the part that all update requests have in common. An update replaces all fields, so it has to
// send all of them. The scope of a record never changes.
type UpdateMeta struct {
	Version int64 `json:"version"`
}

func (m UpdateMeta) check() error {
	if m.Version < 1 {
		return invalid("version", "must be the version of the record that is changed")
	}
	return nil
}

// RuleFields is an instruction added to every conversation.
type RuleFields struct {
	Name    string `json:"name"`
	Content string `json:"content"`
	Enabled bool   `json:"enabled"`
}

func (f RuleFields) check() error {
	return firstError(
		checkText("name", f.Name, maxNameLength),
		checkText("content", f.Content, maxContentLength),
	)
}

// Rule is a stored rule.
type Rule struct {
	Record
	RuleFields
}

// RuleCreate is the body of POST /v1/rules.
type RuleCreate struct {
	CreateMeta
	RuleFields
}

// Validate implements Request.
func (r *RuleCreate) Validate() error { return firstError(r.CreateMeta.check(), r.RuleFields.check()) }

// RuleUpdate is the body of PUT /v1/rules/{id}.
type RuleUpdate struct {
	UpdateMeta
	RuleFields
}

// Validate implements Request.
func (r *RuleUpdate) Validate() error { return firstError(r.UpdateMeta.check(), r.RuleFields.check()) }

// SkillFields is a document that the model finds by its description and the user starts as /name.
type SkillFields struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Content     string `json:"content"`
	Enabled     bool   `json:"enabled"`
}

var skillNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

func (f SkillFields) check() error {
	if !skillNamePattern.MatchString(f.Name) {
		return invalid("name", "must be 1 to 64 lowercase letters, digits or -, and not start with -")
	}
	return firstError(
		checkText("description", f.Description, maxDescriptionLength),
		checkText("content", f.Content, maxContentLength),
	)
}

// Skill is a stored skill.
type Skill struct {
	Record
	SkillFields
}

// SkillCreate is the body of POST /v1/skills.
type SkillCreate struct {
	CreateMeta
	SkillFields
}

// Validate implements Request.
func (r *SkillCreate) Validate() error {
	return firstError(r.CreateMeta.check(), r.SkillFields.check())
}

// SkillUpdate is the body of PUT /v1/skills/{id}.
type SkillUpdate struct {
	UpdateMeta
	SkillFields
}

// Validate implements Request.
func (r *SkillUpdate) Validate() error {
	return firstError(r.UpdateMeta.check(), r.SkillFields.check())
}

// QuickstartFields is a suggestion on the empty chat. The description may be empty.
type QuickstartFields struct {
	Title       string        `json:"title"`
	Description string        `json:"description"`
	Prompt      string        `json:"prompt"`
	Mode        AssistantMode `json:"mode"`
}

func (f QuickstartFields) check() error {
	return firstError(
		checkText("title", f.Title, maxNameLength),
		checkLength("description", f.Description, maxDescriptionLength),
		checkText("prompt", f.Prompt, maxContentLength),
		checkMode(f.Mode),
	)
}

// Quickstart is a stored quickstart.
type Quickstart struct {
	Record
	QuickstartFields
}

// QuickstartCreate is the body of POST /v1/quickstarts.
type QuickstartCreate struct {
	CreateMeta
	QuickstartFields
}

// Validate implements Request.
func (r *QuickstartCreate) Validate() error {
	return firstError(r.CreateMeta.check(), r.QuickstartFields.check())
}

// QuickstartUpdate is the body of PUT /v1/quickstarts/{id}.
type QuickstartUpdate struct {
	UpdateMeta
	QuickstartFields
}

// Validate implements Request.
func (r *QuickstartUpdate) Validate() error {
	return firstError(r.UpdateMeta.check(), r.QuickstartFields.check())
}

// ConversationEntry is one stored message. Only Message goes to the model.
type ConversationEntry struct {
	UsageID string `json:"usageId,omitempty"`
	// ID is made by the client and is unique within the conversation.
	ID        string      `json:"id"`
	CreatedAt time.Time   `json:"createdAt"`
	Message   ChatMessage `json:"message"`
	// Provider and Model name what wrote an assistant message, for display only.
	Provider  string `json:"provider,omitempty"`
	Model     string `json:"model,omitempty"`
	Reasoning string `json:"reasoning,omitempty"`
	// Display is a JSON object that only the UI reads. Store it as it is.
	Display      json.RawMessage `json:"display,omitempty"`
	UserDecision string          `json:"userDecision,omitempty"`
}

var usageLabel = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

// ConversationFields is the content of a conversation.
type ConversationFields struct {
	Title   string                  `json:"title"`
	Mode    AssistantMode           `json:"mode"`
	Entries List[ConversationEntry] `json:"entries"`
}

func (f ConversationFields) check() error {
	err := firstError(checkText("title", f.Title, maxNameLength), checkMode(f.Mode), checkList("entries", f.Entries))
	if err != nil {
		return err
	}
	seen := make(map[string]bool, len(f.Entries))
	for i, entry := range f.Entries {
		path := fmt.Sprintf("entries[%d]", i)
		if entry.UsageID != "" && (i != 0 || !usageLabel.MatchString(entry.UsageID)) {
			return invalid(path+".usageId", "must be a UUID on the first entry")
		}
		if entry.ID == "" || seen[entry.ID] {
			return invalid(path+".id", "is required and must be unique within the conversation")
		}
		seen[entry.ID] = true
		if entry.CreatedAt.IsZero() {
			return invalid(path+".createdAt", "is required")
		}
		if err := firstError(
			entry.Message.validate(path+".message"),
			checkLength(path+".provider", entry.Provider, maxNameLength),
			checkLength(path+".model", entry.Model, MaxModelIDLength),
		); err != nil {
			return err
		}
		if _, ok := readObject(entry.Display); entry.Display != nil && !ok {
			return invalid(path+".display", "must be an object")
		}
		if entry.UserDecision != "" &&
			(entry.Message.Role != RoleTool || (entry.UserDecision != "rejected" && entry.UserDecision != "reopened")) {
			return invalid(path+".userDecision", "must be rejected or reopened on a tool result")
		}
	}
	return nil
}

// Conversation is a stored conversation.
type Conversation struct {
	Record
	ConversationFields
}

// ConversationSummary is the list item of GET /v1/conversations.
type ConversationSummary struct {
	Record
	Title string        `json:"title"`
	Mode  AssistantMode `json:"mode"`
}

// ConversationCreate is the body of POST /v1/conversations.
type ConversationCreate struct {
	CreateMeta
	ConversationFields
}

// Validate implements Request.
func (r *ConversationCreate) Validate() error {
	return firstError(r.CreateMeta.check(), r.ConversationFields.check())
}

// ConversationUpdate is the body of PUT /v1/conversations/{id}.
type ConversationUpdate struct {
	UpdateMeta
	ConversationFields
}

// Validate implements Request.
func (r *ConversationUpdate) Validate() error {
	return firstError(r.UpdateMeta.check(), r.ConversationFields.check())
}

func firstError(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func checkText(field, value string, maxLength int) error {
	if value == "" {
		return invalid(field, "is required")
	}
	return checkLength(field, value, maxLength)
}

func checkLength(field, value string, maxLength int) error {
	if utf8.RuneCountInString(value) > maxLength {
		return invalid(field, fmt.Sprintf("must not be longer than %d characters", maxLength))
	}
	return nil
}

// checkList refuses a list that was not sent. DecodeRequest alone does not find a null under a second spelling
// of the name, such as "Entries", because encoding/json ignores the case of a name.
func checkList[T any](field string, list List[T]) error {
	if list == nil {
		return invalid(field, "must be a list, which can be empty")
	}
	return nil
}

func checkMode(mode AssistantMode) error {
	switch mode {
	case ModeChat, ModeDashboard, ModeInvestigation, ModeLearn:
		return nil
	default:
		return invalid("mode", "must be chat, dashboard, investigation or learn")
	}
}
