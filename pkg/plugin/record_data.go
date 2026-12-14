package plugin

import (
	"encoding/json"
	"io"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const (
	conversationLimit = 16 << 20
	recordLimit       = 256 << 10
	entryLimit        = 2000
)

type recordWrite struct {
	server    *contract.MCPServerFields
	digest    *deletedChat
	permanent bool
	entries   contract.List[contract.ConversationEntry]
	scope     contract.Scope
	version   int64
	values    []any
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
	switch f := fields.(type) {
	case *contract.MCPServerFields:
		w.server = f
	case *contract.ConversationFields:
		if len(f.Entries) > entryLimit {
			return w, &contract.Error{Code: contract.CodePayloadTooLarge, Field: "entries", Message: "A conversation may contain at most 2000 entries."}
		}
		w.entries = f.Entries
		w.values = []any{f.Title, f.Mode}
	case *contract.RuleFields:
		w.values = []any{f.Name, f.Content, f.Enabled}
	case *contract.SkillFields:
		w.values = []any{f.Name, f.Description, f.Content, f.Enabled}
	case *contract.QuickstartFields:
		w.values = []any{f.Title, f.Description, f.Prompt, f.Mode}
	}
	return w, nil
}

func (w *recordWrite) bindConversation() error {
	if w.entries == nil {
		return nil
	}
	stripSharedState(w.scope, w.entries)
	entries, err := w.entries.MarshalJSON()
	if err != nil {
		return err
	}
	if len(entries) > conversationLimit {
		return &contract.Error{Code: contract.CodePayloadTooLarge, Field: "entries", Message: "Saved entries exceed 16 MiB."}
	}
	w.values = append(w.values, string(entries))
	return nil
}

func stripSharedState(scope contract.Scope, entries contract.List[contract.ConversationEntry]) {
	if scope == contract.ScopeOrg {
		for i := range entries {
			entries[i].Message.ProviderState = ""
		}
	}
}

type recordScanner interface{ Scan(...any) error }

func (s *recordStore) scan(t recordTable, row recordScanner, summary bool) (any, error) {
	if t.name == serverTable.name {
		server, err := s.readServer(row)
		return server.record, err
	}
	var record contract.Record
	var created, updated int64
	scan := func(fields ...any) error {
		meta := []any{&record.ID, &record.Scope, &record.Version, &created, &updated}
		err := row.Scan(append(meta, fields...)...)
		record.CreatedAt, record.UpdatedAt = time.UnixMicro(created).UTC(), time.UnixMicro(updated).UTC()
		return err
	}
	switch t.name {
	case "conversations":
		var f contract.ConversationFields
		if summary {
			err := scan(&f.Title, &f.Mode)
			return contract.ConversationSummary{Record: record, Title: f.Title, Mode: f.Mode}, err
		}
		var entries []byte
		if err := scan(&f.Title, &f.Mode, &entries); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(entries, &f.Entries); err != nil {
			return nil, err
		}
		stripSharedState(record.Scope, f.Entries)
		return contract.Conversation{Record: record, ConversationFields: f}, nil
	case "rules":
		var f contract.RuleFields
		err := scan(&f.Name, &f.Content, &f.Enabled)
		return contract.Rule{Record: record, RuleFields: f}, err
	case "skills":
		var f contract.SkillFields
		err := scan(&f.Name, &f.Description, &f.Content, &f.Enabled)
		return contract.Skill{Record: record, SkillFields: f}, err
	case "quickstarts":
		var f contract.QuickstartFields
		err := scan(&f.Title, &f.Description, &f.Prompt, &f.Mode)
		return contract.Quickstart{Record: record, QuickstartFields: f}, err
	}
	return nil, errStorage
}
