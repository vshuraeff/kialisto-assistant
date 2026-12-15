package plugin

import (
	"encoding/json"
	"io"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

const (
	conversationLimit = 16 << 20
	recordLimit       = 256 << 10
	entryLimit        = 2000
	recordIDLimit     = 36
)

type recordTable struct {
	name   string
	newRow func() store.RecordRow
}

var conversationTable = recordTable{"conversations", func() store.RecordRow { return &store.Conversation{} }}
var serverTable = recordTable{"mcp_servers", func() store.RecordRow { return &store.MCPServer{} }}

var recordTables = []recordTable{
	conversationTable,
	{"rules", func() store.RecordRow { return &store.Rule{} }},
	{"skills", func() store.RecordRow { return &store.Skill{} }},
	{"quickstarts", func() store.RecordRow { return &store.Quickstart{} }},
}

type recordWrite struct {
	fields    any
	digest    *store.ChatDigest
	permanent bool
	scope     contract.Scope
	version   int64
}

func (t recordTable) decode(body io.Reader, create bool) (recordWrite, error) {
	var request contract.Request
	var scope *contract.Scope
	var version *int64
	var fields any
	limit := int64(recordLimit)
	switch t.name {
	case "mcp_servers":
		if create {
			var r contract.MCPServerCreate
			request, scope, fields = &r, &r.Scope, &r.MCPServerFields
		} else {
			var r contract.MCPServerUpdate
			request, version, fields = &r, &r.Version, &r.MCPServerFields
		}
	case "conversations":
		limit = conversationLimit
		if create {
			var r contract.ConversationCreate
			request, scope, fields = &r, &r.Scope, &r.ConversationFields
		} else {
			var r contract.ConversationUpdate
			request, version, fields = &r, &r.Version, &r.ConversationFields
		}
	case "rules":
		if create {
			var r contract.RuleCreate
			request, scope, fields = &r, &r.Scope, &r.RuleFields
		} else {
			var r contract.RuleUpdate
			request, version, fields = &r, &r.Version, &r.RuleFields
		}
	case "skills":
		if create {
			var r contract.SkillCreate
			request, scope, fields = &r, &r.Scope, &r.SkillFields
		} else {
			var r contract.SkillUpdate
			request, version, fields = &r, &r.Version, &r.SkillFields
		}
	case "quickstarts":
		if create {
			var r contract.QuickstartCreate
			request, scope, fields = &r, &r.Scope, &r.QuickstartFields
		} else {
			var r contract.QuickstartUpdate
			request, version, fields = &r, &r.Version, &r.QuickstartFields
		}
	}
	var w recordWrite
	if err := contract.DecodeRequest(body, limit, request); err != nil {
		if t.name == serverTable.name {
			return w, safeMCPInput(err)
		}
		return w, err
	}
	if scope != nil {
		w.scope = *scope
	}
	if version != nil {
		w.version = *version
	}
	if f, ok := fields.(*contract.ConversationFields); ok && len(f.Entries) > entryLimit {
		return w, &contract.Error{Code: contract.CodePayloadTooLarge, Field: "entries", Message: "A conversation may contain at most 2000 entries."}
	}
	w.fields = fields
	return w, nil
}

func stripSharedState(scope contract.Scope, entries contract.List[contract.ConversationEntry]) {
	if scope == contract.ScopeOrg {
		for i := range entries {
			entries[i].Message.ProviderState = ""
		}
	}
}

func (s *recordStore) recordRow(r store.Record, fields any, previous store.RecordRow) (store.RecordRow, error) {
	switch f := fields.(type) {
	case *contract.ConversationFields:
		stripSharedState(contract.Scope(r.Scope), f.Entries)
		entries, err := f.Entries.MarshalJSON()
		if err != nil {
			return nil, err
		}
		if len(entries) > conversationLimit {
			return nil, &contract.Error{Code: contract.CodePayloadTooLarge, Field: "entries", Message: "Saved entries exceed 16 MiB."}
		}
		return &store.Conversation{OrgID: r.OrgID, Scope: r.Scope, OwnerSub: r.OwnerSub, RecordMeta: r.RecordMeta, Title: f.Title, Mode: string(f.Mode), Entries: string(entries)}, nil
	case *contract.RuleFields:
		return &store.Rule{Record: r, Name: f.Name, Content: f.Content, Enabled: f.Enabled}, nil
	case *contract.SkillFields:
		return &store.Skill{OrgID: r.OrgID, Scope: r.Scope, OwnerSub: r.OwnerSub, RecordMeta: r.RecordMeta, Name: store.Label(f.Name), Description: f.Description, Content: f.Content, Enabled: f.Enabled}, nil
	case *contract.QuickstartFields:
		return &store.Quickstart{Record: r, Title: f.Title, Description: f.Description, Prompt: f.Prompt, Mode: string(f.Mode)}, nil
	case *contract.MCPServerFields:
		old, _ := previous.(*store.MCPServer)
		return s.serverRow(r, f, old)
	}
	return nil, errStorage
}

func apiRecord(meta store.RecordMeta, scope store.Label) contract.Record {
	return contract.Record{
		ID: string(meta.ID), Scope: contract.Scope(scope), Version: meta.Version,
		CreatedAt: time.UnixMicro(meta.CreatedUS).UTC(), UpdatedAt: time.UnixMicro(meta.UpdatedUS).UTC(),
	}
}

func recordMeta(row store.RecordRow) (store.RecordMeta, store.Label) {
	switch r := row.(type) {
	case *store.Conversation:
		return r.RecordMeta, r.Scope
	case *store.Rule:
		return r.RecordMeta, r.Scope
	case *store.Skill:
		return r.RecordMeta, r.Scope
	case *store.Quickstart:
		return r.RecordMeta, r.Scope
	case *store.MCPServer:
		return r.RecordMeta, r.Scope
	}
	return store.RecordMeta{}, ""
}

func (s *recordStore) recordView(row store.RecordRow, summary bool) (any, error) {
	meta, scope := recordMeta(row)
	record := apiRecord(meta, scope)
	switch r := row.(type) {
	case *store.Conversation:
		if summary {
			return contract.ConversationSummary{Record: record, Title: r.Title, Mode: contract.AssistantMode(r.Mode)}, nil
		}
		f := contract.ConversationFields{Title: r.Title, Mode: contract.AssistantMode(r.Mode)}
		if err := json.Unmarshal([]byte(r.Entries), &f.Entries); err != nil {
			return nil, err
		}
		stripSharedState(record.Scope, f.Entries)
		return contract.Conversation{Record: record, ConversationFields: f}, nil
	case *store.Rule:
		return contract.Rule{Record: record, RuleFields: contract.RuleFields{Name: r.Name, Content: r.Content, Enabled: r.Enabled}}, nil
	case *store.Skill:
		return contract.Skill{Record: record, SkillFields: contract.SkillFields{Name: string(r.Name), Description: r.Description, Content: r.Content, Enabled: r.Enabled}}, nil
	case *store.Quickstart:
		return contract.Quickstart{Record: record, QuickstartFields: contract.QuickstartFields{Title: r.Title, Description: r.Description, Prompt: r.Prompt, Mode: contract.AssistantMode(r.Mode)}}, nil
	case *store.MCPServer:
		saved, err := s.readServer(*r)
		return saved.record, err
	}
	return nil, errStorage
}
