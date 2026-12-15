package plugin

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func TestUsageRoutes(t *testing.T) {
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	f := newRecordFixture(t)
	admin := f.caller(t, 1, "user:1", "boss", "Admin")
	viewer := f.caller(t, 1, "user:2", "member", "Viewer")
	db := f.app.records.db
	chat := uuid.NewString()
	checkStore(t, db.Write(t.Context(), func(tx *store.Tx) error {
		for _, c := range []recordCaller{{org: 1, sub: "user:1"}, {org: 1, sub: "user:2"}, {org: 2, sub: "user:2"}} {
			a := usageAttempt{provider: "openrouter", requested: "model", wire: wireCompletions, started: time.Unix(1, 0), id: uuid.NewString(), status: "ok", terminal: true}
			a.observe([]byte(`{"usage":{"prompt_tokens":9,"completion_tokens":2,"cost":0}}`))
			if err := a.insert(tx.Context(), tx, c, &usageTurn{conversation: chat, purpose: "summary"}); err != nil {
				return err
			}
		}
		return nil
	}))
	checkStore(t, rollupUsage(t.Context(), db, 1, time.Unix(3600, 0)))
	checkStore(t, db.Write(t.Context(), func(tx *store.Tx) error {
		for i := range 52 {
			label := uuid.NewString()
			if i == 0 {
				label = chat
			}
			a := usageAttempt{provider: "ollama", started: time.Unix(3600, 0), id: uuid.NewString(), status: "cancelled"}
			if err := a.insert(tx.Context(), tx, recordCaller{org: 1, sub: "user:2"}, &usageTurn{conversation: label, purpose: "chat"}); err != nil {
				return err
			}
		}
		return nil
	}))
	const window = "?from=0&to=7200000&interval=hour"
	const users = "/v1/usage/users"
	const me = "/v1/usage/me"
	id := usageUserID(1, "user:2")
	for _, path := range []string{users, users + "/" + id} {
		expectRecord(t, f.app, viewer, "GET", path+window, "", 403, contract.CodeForbidden)
	}
	invalid := admin
	invalid.token = ""
	expectRecord(t, f.app, invalid, "GET", users+window, "", 403, "")
	for _, query := range []string{"", "?from=1&to=3600000", "?from=0&to=0", "?from=0&to=3600000&interval=week"} {
		expectRecord(t, f.app, admin, "GET", me+query, "", 400, contract.CodeInvalidRequest)
	}
	get := func(c testCaller, path string, want int64) usageReport {
		t.Helper()
		res := expectRecord(t, f.app, c, "GET", path, "", 200, "")
		data := jsonBytes(t, res)
		if strings.Contains(string(data), "user:") || strings.Contains(string(data), "prompt_tokens") {
			t.Fatal("raw identity or usage exposed")
		}
		var report usageReport
		if err := json.Unmarshal(data, &report); err != nil || report.Total.Requests != want {
			t.Fatalf("%s got %d want %d: %v", path, report.Total.Requests, want, err)
		}
		return report
	}
	first := get(admin, users+"/"+id+"?from=0&to=3600000", 1).Conversations[0]
	if first.Start == nil || *first.Start != 0 || first.Title != "" {
		t.Fatal("unsaved chat lost the first request date")
	}
	for _, c := range []testCaller{admin, viewer} {
		create := contract.ConversationCreate{CreateMeta: contract.CreateMeta{Scope: contract.ScopeUser}, ConversationFields: contract.ConversationFields{Title: "Private " + c.login, Mode: contract.ModeChat, Entries: contract.List[contract.ConversationEntry]{{ID: "first", UsageID: chat, CreatedAt: time.Now(), Message: contract.ChatMessage{Role: contract.RoleUser, Content: text("Question")}}}}}
		saved := expectRecord(t, f.app, c, "POST", "/v1/conversations", string(jsonBytes(t, create)), 201, "")
		mine := get(c, me+"?from=0&to=3600000", 1)
		record := mine.Conversations[0].Record
		if record == nil || record.Title != "Private "+c.login || record.ID != saved["id"] {
			t.Fatalf("wrong record %v", record)
		}
		if c.login == "boss" {
			expectRecord(t, f.app, c, "DELETE", "/v1/conversations/"+record.ID+"?version=1", "", 204, "")
			if get(c, me+window, 1).Conversations[0].Record != nil {
				t.Fatal("deleted record linked")
			}
		}
	}
	detail := get(admin, users+"/"+id+"?from=3600000&to=7200000", 52)
	for _, g := range detail.Conversations {
		if g.Record != nil {
			t.Fatal("admin received an openable record")
		}
		if g.Conversation == chat {
			if g.Title != "Private member" || g.Start != nil {
				t.Fatal("missing live title")
			}
		} else if g.Start == nil || g.Title != "" {
			t.Fatal("missing fallback date for unsaved chat")
		}
	}
	get(admin, me+window, 1)
	get(admin, me+"/conversations/"+chat, 1)
	if mixed := get(viewer, me+"/conversations/"+chat, 2); mixed.Total.SummaryRequests != 1 {
		t.Fatal("expected one rolled-up summary and one chat request")
	}
	get(viewer, me+"?from=0&to=3600000", 1)
	get(viewer, me+"/conversations/"+uuid.NewString(), 0)
	all := get(admin, users+window, 54)
	if len(all.Users) != 2 || len(all.Conversations) != 0 || len(all.Series) != 2 || len(all.Breakdown) != 2 {
		t.Fatal("wrong groups")
	}
	known, unknown := all.Series[0], all.Series[1]
	if known.Start != 0 || strValue(known.InPaid) != "18" || strValue(known.OutPaid) != "4" ||
		strValue(known.InFree) != "0" || strValue(known.OutFree) != "0" ||
		unknown.InPaid != nil || unknown.OutPaid != nil || strValue(unknown.InFree) != "0" || strValue(unknown.OutFree) != "0" {
		t.Fatalf("wrong token split: %+v %+v", known, unknown)
	}
	get(admin, users+"/"+usageUserID(2, "user:2")+window, 0)
	for _, page := range []usageReport{get(admin, users+"/"+id+window, 53), get(viewer, me+window, 53)} {
		total := page.Total
		if total.Unpriced != 52 || total.Known["output"] != 1 || *total.Values["reportedMicroUSD"] != "0" || *total.Values["inputUncached"] != "9" || total.Values["reasoning"] != nil || total.Status["cancelled"] != 52 || total.Partial != 52 {
			t.Fatalf("coverage %v", total)
		}
		if len(page.Conversations) != 50 || page.Next == "" {
			t.Fatal("missing page")
		}
		next := get(viewer, me+window+"&cursor="+page.Next, 53)
		if len(next.Conversations) != 2 || next.Next != "" || next.Conversations[0].Conversation <= page.Next {
			t.Fatal("bad cursor")
		}
	}
}

func strValue(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

func TestUsageLabels(t *testing.T) {
	db := newRecordFixture(t).app.records.db
	id := uuid.NewString()
	label := uuid.NewString()
	c := recordCaller{org: 17, sub: "user:1"}
	row := &store.Conversation{
		OrgID: c.org, OwnerSub: store.LongKey(c.sub), Scope: "user",
		RecordMeta: store.RecordMeta{ID: store.ID(id), CreatedUS: 1, UpdatedUS: 1},
		Title:      " Private title ", Mode: "chat", Entries: `[{"usageId":"` + label + `"}]`,
	}
	a := usageAttempt{id: uuid.NewString(), started: time.Unix(3601, 0)}
	checkStore(t, db.Write(t.Context(), func(tx *store.Tx) error {
		if err := tx.InsertRecord(row); err != nil {
			return err
		}
		return a.insert(tx.Context(), tx, c, &usageTurn{conversation: "one", purpose: "chat"})
	}))
	mine := &usageGroup{Conversation: label}
	live := &usageGroup{Conversation: label, owner: c.sub}
	untitled := &usageGroup{Conversation: "one", owner: c.sub}
	checkStore(t, db.Read(t.Context(), func(tx *store.Tx) error {
		if err := labelUsage(tx, c, usageQuery{}, []*usageGroup{mine}); err != nil {
			return err
		}
		admin := recordCaller{org: c.org, sub: "admin:1", admin: true}
		return labelUsage(tx, admin, usageQuery{admin: true}, []*usageGroup{live, untitled})
	}))
	if mine.Record == nil || mine.Record.ID != id || mine.Record.Title != " Private title " {
		t.Fatalf("personal label %v", mine.Record)
	}
	if live.Title != "Private title" || live.Record != nil || live.Start != nil {
		t.Fatalf("admin live label %v", live)
	}
	if untitled.Start == nil || *untitled.Start != a.started.UnixMilli() || untitled.Record != nil {
		t.Fatalf("admin date %v", untitled.Start)
	}
}
