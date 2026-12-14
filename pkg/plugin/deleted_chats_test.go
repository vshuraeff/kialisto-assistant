package plugin

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func saveDigestChat(t *testing.T, app *App, owner testCaller, label string) string {
	t.Helper()
	create := contract.ConversationCreate{
		CreateMeta: contract.CreateMeta{Scope: contract.ScopeUser},
		ConversationFields: contract.ConversationFields{
			Title: "Latency", Mode: contract.ModeChat,
			Entries: contract.List[contract.ConversationEntry]{
				{ID: "a", UsageID: label, CreatedAt: time.Now(), Message: contract.ChatMessage{Role: contract.RoleUser, Content: text("Check private latency")}},
				{ID: "b", Provider: "openai", Model: "gpt-6.2-sol", CreatedAt: time.Now(), Message: contract.ChatMessage{Role: contract.RoleAssistant,
					ToolCalls: []contract.ToolCall{{ID: "x", Type: "function", Function: contract.FunctionCall{Name: "query_prometheus", Arguments: `{"datasource":"example"}`}}}}},
				{ID: "c", CreatedAt: time.Now(), Message: contract.ChatMessage{Role: contract.RoleTool, ToolCallID: "x", Content: text("private data")}},
			},
		},
	}
	saved := expectRecord(t, app, owner, "POST", "/v1/conversations", string(jsonBytes(t, create)), 201, "")
	return "/v1/conversations/" + saved["id"].(string)
}

func getDeleted(t *testing.T, app *App, caller testCaller, query string) deletedPage {
	t.Helper()
	var page deletedPage
	data := jsonBytes(t, expectRecord(t, app, caller, "GET", "/v1/deleted-chats"+query, "", 200, ""))
	if err := json.Unmarshal(data, &page); err != nil || strings.Contains(string(data), "private") {
		t.Fatalf("invalid deleted history or leaked conversation: %v", err)
	}
	return page
}

func TestArchiveUpgradeV8DigestCollision(t *testing.T) {
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "member", "Viewer")
	path := saveDigestChat(t, f.app, owner, "")
	id := strings.TrimPrefix(path, "/v1/conversations/")
	legacyMS := time.Now().Add(-time.Minute).UnixMilli()
	db := f.app.records.db
	if _, err := db.Exec(`DROP INDEX sha_assistant_archive_expiry;
		ALTER TABLE sha_assistant_conversations DROP COLUMN archived_ms;
		ALTER TABLE sha_assistant_chat_digest DROP COLUMN usage_id;
		PRAGMA user_version=8`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO sha_assistant_chat_digest VALUES
		(1,'user:1',$1,$2,'Old title','Summary','openai','model'),
		(1,'user:2',$1,$2,'Other owner','','',''),
		(2,'user:1',$1,$2,'Other org','','','')`, id, legacyMS); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	expectRecord(t, f.app, owner, "DELETE", path+"?version=1", "", 204, "")
	items := getDeleted(t, f.app, owner, "").Items
	if len(items) != 2 || items[0].Conversation != id || !items[0].HasContent {
		t.Fatalf("missing restorable archive: %+v", items)
	}
	legacy := items[1]
	if legacy.HasContent || legacy.Conversation == id || uuid.Validate(legacy.Conversation) != nil ||
		legacy.DeletedMS != legacyMS || legacy.Title != "Old title" || legacy.Digest != "Summary" ||
		legacy.Provider != "openai" || legacy.Model != "model" {
		t.Fatalf("legacy summary changed: %+v", legacy)
	}
	var usageID string
	if err := db.QueryRow(`SELECT `+usageLabel+` FROM sha_assistant_chat_digest
		WHERE org_id=1 AND owner_sub='user:1' AND conversation_id=$1`, legacy.Conversation).Scan(&usageID); err != nil || usageID != id {
		t.Fatalf("legacy usage label changed: %q, %v", usageID, err)
	}
	var unchanged int
	if err := db.QueryRow(`SELECT count(*) FROM sha_assistant_chat_digest
		WHERE (org_id=1 AND owner_sub='user:2' OR org_id=2 AND owner_sub='user:1')
		AND conversation_id=$1 AND usage_id=''`, id).Scan(&unchanged); err != nil || unchanged != 2 {
		t.Fatalf("other owners' digests changed: %d, %v", unchanged, err)
	}
	legacyURL := "/v1/deleted-chats/" + legacy.Conversation + "?deletedMs=" + strconv.FormatInt(legacyMS, 10)
	expectRecord(t, f.app, owner, "GET", legacyURL, "", 404, "")
	expectRecord(t, f.app, owner, "DELETE", legacyURL, "", 204, "")
	archiveURL := "/v1/deleted-chats/" + id + "/restore?deletedMs=" + strconv.FormatInt(items[0].DeletedMS, 10)
	expectRecord(t, f.app, owner, "POST", archiveURL, "", 204, "")
	expectRecord(t, f.app, owner, "GET", path, "", 200, "")
}

func TestDeletedChatVersionAndSummary(t *testing.T) {
	for _, scenario := range []string{"success", "failure", "timeout", "concurrent edit"} {
		t.Run(scenario, func(t *testing.T) {
			f := newRecordFixture(t)
			owner := f.caller(t, 1, "user:1", "member", "Viewer")
			label := uuid.NewString()
			path := saveDigestChat(t, f.app, owner, label)
			other := contract.ConversationCreate{CreateMeta: contract.CreateMeta{Scope: contract.ScopeUser},
				ConversationFields: contract.ConversationFields{Title: "Other", Mode: contract.ModeChat, Entries: contract.List[contract.ConversationEntry]{
					{ID: "d", CreatedAt: time.Now(), Message: contract.ChatMessage{Role: contract.RoleUser, Content: text("unrelated message")}},
				}}}
			expectRecord(t, f.app, owner, "POST", "/v1/conversations", string(jsonBytes(t, other)), 201, "")
			release := make(chan struct{})
			defer close(release)
			fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, body []byte) {
				if !strings.Contains(string(body), "Check private latency") || strings.Contains(string(body), "unrelated message") || strings.Contains(string(body), "private data") || !strings.Contains(string(body), "second-model") {
					t.Error("wrong summary transcript or model")
				}
				switch scenario {
				case "failure":
					w.WriteHeader(http.StatusBadRequest)
					return
				case "timeout":
					<-release
					return
				case "concurrent edit":
					if _, err := f.app.records.db.Exec("UPDATE sha_assistant_conversations SET version=2 WHERE title='Latency'"); err != nil {
						t.Error(err)
					}
				}
				eventStream(w, textChunk+finishChunk+done)
			})
			settings := map[string]any{"providers": map[string]providerSettings{"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: modelID}},
				"summaryModel": map[string]string{"provider": "custom", "model": "second-model"}}
			instance, err := NewApp(f.ctx, backend.AppInstanceSettings{JSONData: jsonBytes(t, settings)})
			if err != nil {
				t.Fatal(err)
			}
			app := instance.(*App)
			defer app.Dispose()
			want := 204
			if scenario == "concurrent edit" {
				want = 409
			}
			start := time.Now()
			expectRecord(t, app, owner, "DELETE", path+"?version=1", "", want, "")
			if time.Since(start) > 5*time.Second {
				t.Fatal("deletion exceeded summary budget")
			}
			app.usage.close()
			var got string
			if err := app.records.db.QueryRow("SELECT conversation_id FROM sha_assistant_usage_ledger WHERE org_id=1 AND owner_sub='user:1' AND purpose='summary'").Scan(&got); err != nil || got != label {
				t.Fatalf("missing summary usage on original chat: %v", err)
			}
			page := getDeleted(t, app, owner, "")
			if want == 409 {
				expectRecord(t, app, owner, "GET", path, "", 200, "")
				if len(page.Items) != 0 {
					t.Fatal("retained a stale digest")
				}
				return
			}
			expectRecord(t, app, owner, "GET", path, "", 404, "")
			digest := "Source example"
			if scenario == "success" {
				digest = "hello"
			}
			if len(page.Items) != 1 || page.Items[0].Digest != digest {
				t.Fatalf("unexpected deleted history: %+v", page)
			}
		})
	}
}

func TestDeletedChatAutomaticPricing(t *testing.T) {
	f := newRecordFixture(t)
	app := f.app
	if problem := app.records.ensureOpen(t.Context()); problem != nil {
		t.Fatal(problem)
	}
	const rates = `{"data":[
		{"id":"openai/expensive","pricing":{"prompt":"0.000010","completion":"0.000012"}},
		{"id":"openai/fee","pricing":{"prompt":"0","completion":"0","request":"0.010"}},
		{"id":"openai/test-only","pricing":{"prompt":"0.000001","completion":"0.000002"}}
	]}`
	expires := time.Now().Add(time.Hour)
	if _, err := app.records.db.Exec("INSERT INTO sha_assistant_price_settings VALUES (1,1)"); err != nil {
		t.Fatal(err)
	}
	if _, err := app.records.db.Exec("INSERT INTO sha_assistant_price_catalog VALUES (?,1,?,'','',?)", app.records.installation, expires.UnixMilli(), rates); err != nil {
		t.Fatal(err)
	}
	cached := func(provider string, ids ...string) *modelEndpoint {
		spec, ok := catalogSpec(provider)
		if !ok {
			t.Fatal(provider)
		}
		ep := &modelEndpoint{spec: spec, now: time.Now, expiresAt: expires, defaultModel: ids[0]}
		for _, id := range ids {
			ep.cached.models = append(ep.cached.models, contract.Model{ID: id, Chat: true, Tools: knownCapability(true)})
		}
		return ep
	}
	remote := cached("openai", "expensive", "fee", "test-only", "unknown")
	ollama := cached("ollama-local", "alias:cloud")
	app.providers = &providerSet{enabled: []*modelEndpoint{remote, ollama}, defaultID: "openai"}
	check := func(want string) {
		t.Helper()
		if got := app.chooseDigestModel(t.Context(), 1).id; got != want {
			t.Fatalf("summary model %q, want %q", got, want)
		}
	}
	check("test-only")
	app.providers.enabled[1] = cached("ollama-local", "alias:cloud", "local")
	check("local")
	app.summaryModel = priceKey{Provider: "openai", Model: "expensive"}
	check("expensive")
	app.summaryModel.Model = "gone"
	check("")
}

func TestArchivedSummaryCharge(t *testing.T) {
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "member", "Viewer")
	label := uuid.NewString()
	path := saveDigestChat(t, f.app, owner, label)
	expectRecord(t, f.app, owner, "DELETE", path+"?version=1", "", 204, "")

	tx, err := f.app.records.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	a := usageAttempt{provider: "openrouter", requested: "upstage/solar-mini-4-5", wire: wireCompletions, started: time.Unix(1, 0), id: uuid.NewString(), status: "ok", terminal: true}
	a.observe([]byte(`{"usage":{"prompt_tokens":538,"completion_tokens":110,"cost":0.00001}}`))
	if err := a.insert(t.Context(), tx, recordCaller{org: owner.org, sub: owner.sub}, &usageTurn{conversation: label, purpose: "summary"}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	archived := getDeleted(t, f.app, owner, "").Items[0]
	if archived.Model != "gpt-6.2-sol" {
		t.Fatal("the summary replaced the last chat model")
	}
	var report usageReport
	data := jsonBytes(t, expectRecord(t, f.app, owner, "GET", "/v1/usage/me?from=0&to=3600000", "", 200, ""))
	if err := json.Unmarshal(data, &report); err != nil || len(report.Conversations) != 1 || report.Conversations[0].Deleted == nil {
		t.Fatalf("missing archived usage: %v", err)
	}
	for _, total := range []*usageSum{&archived.Total, &report.Conversations[0].Total} {
		if total.Requests != 1 || total.SummaryRequests != 1 || strValue(total.Values["reportedMicroUSD"]) != "10" || total.Values["estimatedMicroUSD"] != nil {
			t.Fatalf("expected only the provider-reported summary charge: %+v", total)
		}
	}
}

func TestDeletedChatAccess(t *testing.T) {
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	f := newRecordFixture(t)
	testDeletedChatAccess(t, f.app, f.caller(t, 1, "user:1", "boss", "Admin"), f.caller(t, 1, "user:991", "digest-owner", "Viewer"), f.caller(t, 2, "user:991", "digest-owner", "Admin"))
}

func testDeletedChatAccess(t *testing.T, app *App, admin, owner, other testCaller) {
	t.Helper()
	label := uuid.NewString()
	path := saveDigestChat(t, app, owner, label)
	tx, err := app.records.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for _, caller := range []testCaller{owner, admin, other} {
		a := usageAttempt{provider: "openrouter", requested: "model", wire: wireCompletions, started: time.Unix(864000, 0), id: uuid.NewString(), status: "ok", terminal: true}
		a.observe([]byte(`{"usage":{"prompt_tokens":9,"completion_tokens":2,"cost":0.001}}`))
		if err := a.insert(t.Context(), tx, recordCaller{org: caller.org, sub: caller.sub}, &usageTurn{conversation: label, purpose: "chat"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	const window = "?from=864000000&to=867600000"
	const me = "/v1/usage/me"
	detail := "/v1/usage/users/" + usageUserID(owner.org, owner.sub)
	group := func(c testCaller, url string) *usageGroup {
		t.Helper()
		var report usageReport
		data := jsonBytes(t, expectRecord(t, app, c, "GET", url+window, "", 200, ""))
		if err := json.Unmarshal(data, &report); err != nil || strings.Contains(string(data), "private") {
			t.Fatalf("invalid report or leaked conversation: %v", err)
		}
		for _, g := range report.Conversations {
			if g.Conversation == label {
				return g
			}
		}
		t.Fatal("missing usage")
		return nil
	}
	expectRecord(t, app, owner, "GET", detail+window, "", 403, contract.CodeForbidden)
	for _, c := range []testCaller{admin, other} {
		expectRecord(t, app, c, "DELETE", path+"?version=1", "", 404, "")
	}
	expectRecord(t, app, owner, "DELETE", path+"?version=2", "", 409, "")
	if g := group(admin, detail); g.Title != "Latency" || g.Start != nil || g.Deleted != nil || g.Record != nil {
		t.Fatal("expected only a title for the live chat")
	}
	expectRecord(t, app, admin, "GET", path, "", 404, "")
	member := admin
	member.role = "Viewer"
	expectRecord(t, app, member, "GET", detail+window, "", 403, contract.CodeForbidden)
	for _, g := range []*usageGroup{group(member, me), group(other, "/v1/usage/users/"+usageUserID(other.org, other.sub))} {
		if g.Title != "" || g.Record != nil || g.Deleted != nil {
			t.Fatal("live title crossed owners or organizations")
		}
	}
	expectRecord(t, app, owner, "DELETE", path+"?version=1", "", 204, "")
	expectRecord(t, app, owner, "GET", path, "", 404, "")
	history := getDeleted(t, app, owner, "")
	if len(history.Items) != 1 {
		t.Fatalf("history count %d", len(history.Items))
	}
	d := history.Items[0]
	cost := d.Total.Values["reportedMicroUSD"]
	if !d.HasContent || history.Count != 1 || d.Conversation != strings.TrimPrefix(path, "/v1/conversations/") || d.Title != "Latency" || d.Digest != "Source example" || d.Model != "gpt-6.2-sol" || d.Provider != "openai" || d.DeletedMS <= 0 || d.Total.Requests != 1 || cost == nil || *cost != "1000" {
		t.Fatalf("wrong deleted label or totals: %+v", d)
	}
	for _, g := range []*usageGroup{group(admin, detail), group(owner, me)} {
		if g.Record != nil || g.Deleted == nil || *g.Deleted != d.digestLabel {
			t.Fatal("wrong usage label")
		}
	}
	archive := "/v1/deleted-chats/" + d.Conversation
	restore := archive + "/restore?deletedMs="
	remove := archive + "?deletedMs="
	when := strconv.FormatInt(d.DeletedMS, 10)
	expectRecord(t, app, member, "GET", detail+window, "", 403, contract.CodeForbidden)
	for _, c := range []testCaller{admin, member, other} {
		if len(getDeleted(t, app, c, "").Items) != 0 || group(c, me).Deleted != nil {
			t.Fatal("digest crossed owners or organizations")
		}
		expectRecord(t, app, c, "GET", remove+when, "", 404, "")
		expectRecord(t, app, c, "POST", restore+when, "", 404, "")
		expectRecord(t, app, c, "DELETE", remove+when, "", 404, "")
	}
	expectRecord(t, app, owner, "DELETE", remove+"1", "", 404, "")
	saved := expectRecord(t, app, owner, "GET", remove+when, "", 200, "")
	if !strings.Contains(string(jsonBytes(t, saved)), "Check private latency") {
		t.Fatal("archive lost messages")
	}
	expectRecord(t, app, owner, "DELETE", path+"?version=2", "", 404, "")
	expectRecord(t, app, owner, "POST", restore+when, "", 204, "")
	expectRecord(t, app, owner, "GET", remove+when, "", 404, "")
	expectRecord(t, app, owner, "GET", path, "", 200, "")
	if len(getDeleted(t, app, owner, "").Items) != 0 || group(owner, me).Record == nil {
		t.Fatal("restore left an archive or failed to relink usage")
	}
	expectRecord(t, app, owner, "DELETE", path+"?version=1", "", 409, "")
	expectRecord(t, app, owner, "DELETE", path+"?version=3", "", 204, "")
	when = strconv.FormatInt(getDeleted(t, app, owner, "").Items[0].DeletedMS, 10)
	reused := saveDigestChat(t, app, owner, label)
	if g := group(admin, detail); g.Deleted != nil || g.Title != "Latency" || g.Record != nil || group(owner, me).Record == nil {
		t.Fatal("an old digest displaced a live chat with the same usage label")
	}
	expectRecord(t, app, owner, "DELETE", remove+when, "", 204, "")
	if len(getDeleted(t, app, owner, "").Items) != 0 || group(admin, detail).Deleted != nil || group(owner, me).Total.Requests != 1 {
		t.Fatal("manual removal changed usage or left a digest")
	}
	expectRecord(t, app, owner, "DELETE", reused+"?version=1", "", 204, "")
	expired := getDeleted(t, app, owner, "").Items[0]
	for _, query := range []string{
		"UPDATE sha_assistant_chat_digest SET deleted_ms=1 WHERE org_id=$1 AND owner_sub=$2 AND conversation_id=$3",
		"UPDATE sha_assistant_conversations SET archived_ms=1 WHERE org_id=$1 AND owner_sub=$2 AND id=$3",
	} {
		if _, err := app.records.db.Exec(query, owner.org, owner.sub, expired.Conversation); err != nil {
			t.Fatal(err)
		}
	}
	expiredURL := "/v1/deleted-chats/" + expired.Conversation
	expectRecord(t, app, owner, "GET", expiredURL+"?deletedMs=1", "", 404, "")
	expectRecord(t, app, owner, "POST", expiredURL+"/restore?deletedMs=1", "", 404, "")
	if getDeleted(t, app, owner, "").Items[0].HasContent {
		t.Fatal("expired content still available before rollup")
	}
	_, pg := app.records.recordDriver.(*postgresRecords)
	if err := rollupUsage(t.Context(), app.records.db, pg, owner.org, time.UnixMilli(2)); err != nil {
		t.Fatal(err)
	}
	kept := getDeleted(t, app, owner, "").Items
	if len(kept) != 1 || kept[0].HasContent || kept[0].Digest != "Source example" || kept[0].Total.Requests != 1 || group(admin, detail).Deleted == nil || group(owner, me).Deleted == nil {
		t.Fatal("lost archived label or cost")
	}
	var charged int
	if err := app.records.db.QueryRow("SELECT coalesce(sum(conversations),0) FROM sha_assistant_private_usage WHERE org_id=$1 AND owner_sub=$2", owner.org, owner.sub).Scan(&charged); err != nil || charged != 0 {
		t.Fatalf("archive quota after deletion and expiry: %d, %v", charged, err)
	}
	expectRecord(t, app, owner, "DELETE", expiredURL+"?deletedMs=1", "", 204, "")
}

func TestDeletedChatPagingAndWriteFailure(t *testing.T) {
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "member", "Viewer")
	path := saveDigestChat(t, f.app, owner, uuid.NewString())
	db := f.app.records.db
	ms := time.Now().UnixMilli()
	for i := range 27 {
		if i == 26 {
			ms = 1
		}
		if _, err := db.Exec(`INSERT INTO sha_assistant_chat_digest(org_id,owner_sub,conversation_id,deleted_ms,title,digest,provider,model)
			VALUES(1,'user:1',$1,$2,'Title','','','')`, uuid.NewString(), ms); err != nil {
			t.Fatal(err)
		}
	}
	first := getDeleted(t, f.app, owner, "")
	if len(first.Items) != 25 || first.Next == "" {
		t.Fatal("missing first page")
	}
	last := getDeleted(t, f.app, owner, "?cursor="+first.Next)
	if first.Count != 27 || len(last.Items) != 2 || last.Items[1].HasContent || last.Items[0].Conversation <= first.Items[24].Conversation || last.Next != "" {
		t.Fatal("repeated or missing archive")
	}
	expectRecord(t, f.app, owner, "GET", "/v1/deleted-chats?cursor=invalid", "", 400, "")
	if _, err := db.Exec(`CREATE TRIGGER reject_digest BEFORE INSERT ON sha_assistant_chat_digest BEGIN SELECT RAISE(ABORT,'reject'); END`); err != nil {
		t.Fatal(err)
	}
	expectRecord(t, f.app, owner, "DELETE", path+"?version=1", "", 503, "")
	expectRecord(t, f.app, owner, "GET", path, "", 200, "")
}

func TestDigestSentences(t *testing.T) {
	for _, tt := range []struct{ input, want string }{
		{"Проверили метрики. " + strings.Repeat("д", 201), "Проверили метрики."},
		{"Цена 0.25. Рост? Лишнее.", "Цена 0.25. Рост?"},
		{"查完了。没有问题！第三句。", "查完了。没有问题！"},
		{strings.Repeat("x", 201), ""},
		{strings.Repeat("x", 199) + ".", strings.Repeat("x", 199) + "."},
	} {
		if got := digestSentences(tt.input, false); got != tt.want {
			t.Errorf("digest %q, want %q", got, tt.want)
		}
	}
	if got := digestSentences("First. Incomplete", true); got != "First." {
		t.Fatal("retained clipped sentence")
	}
}
