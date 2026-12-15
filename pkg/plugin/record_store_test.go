package plugin

import (
	"context"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

type warningCapture struct {
	log.Logger
	messages [][]any
}

func (c *warningCapture) Warn(message string, args ...any) {
	c.messages = append(c.messages, append([]any{message}, args...))
}

func TestRecordWarningsAreRateLimitedAndPayloadFree(t *testing.T) {
	previous := backend.Logger
	capture := &warningCapture{Logger: previous}
	backend.Logger = capture
	t.Cleanup(func() { backend.Logger = previous })
	recordWarnings.Lock()
	delete(recordWarnings.next, "open/permission")
	recordWarnings.Unlock()
	err := fmt.Errorf("fixture details: %w", store.ErrPermission)
	for range 2 {
		warnRecordFailure("open", store.Class(err))
	}
	want := [][]any{{"Assistant record operation failed", "operation", "open", "class", "permission"}}
	if !reflect.DeepEqual(capture.messages, want) {
		t.Fatal("warning was repeated or carried details outside the fixed classes")
	}
}

func openConcurrently(t *testing.T, f *recordFixture) {
	t.Helper()
	ids := make(chan string, 4)
	for range cap(ids) {
		go func() {
			s := newRecordStore(f.ctx, backend.AppInstanceSettings{})
			s.close()
			ids <- s.installation
		}()
	}
	for range cap(ids) {
		if id := <-ids; id == "" || id != f.app.records.installation {
			t.Error("openers disagreed on the installation")
		}
	}
}

func TestRecordDatabaseStartsOnceAndRollsBack(t *testing.T) {
	f := newRecordFixture(t)
	openConcurrently(t, f)
	db := f.app.records.db
	err := db.Write(t.Context(), func(tx *store.Tx) error {
		if err := tx.LockOwner(1, "user:1"); err != nil {
			return err
		}
		return errRecordConflict
	})
	if recordError(err) != errRecordConflict {
		t.Fatal("lost callback error")
	}
	assertPrivateRows(t, f.app, 0)
}

func assertPrivateRows(t *testing.T, app *App, want int) {
	t.Helper()
	var rows []store.PrivateUsage
	checkStore(t, fixtureDB(t, app).Where("owner_sub <> ?", "").Find(&rows).Error)
	if len(rows) != want || want == 1 && (rows[0].OrgID != 1 || rows[0].OwnerSub != "user:1") {
		t.Fatal("unexpected private quota rows")
	}
}

func TestRecordStatusForUnavailableDatabase(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "reader", "Admin")
	t.Setenv("GF_PLUGIN_STORAGE", oldStorageAddress)
	t.Setenv("GF_PLUGIN_STORAGE_PASSWORD", "")
	app := f.open(t)
	defer app.Dispose()
	expectRecord(t, app, c, "POST", "/v1/rules", testRule, 503, contract.CodeStorageUnavailable)
	req := httptest.NewRequestWithContext(backend.WithPluginContext(t.Context(), c.pluginContext()), "GET", "/v1/status", nil)
	req.Header.Set("X-Grafana-Id", c.token)
	if status := app.records.status(req); status.Ready || status.Problem == nil || app.records.db != nil {
		t.Fatal("unusable database reported ready")
	}
}

func TestBusyStorePreservesRecord(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "writer", "Admin")
	original := expectRecord(t, f.app, c, "POST", "/v1/rules", testRule, 201, "")
	path := "/v1/rules/" + original["id"].(string)
	other := f.open(t)
	defer other.Dispose()
	expectRecord(t, other, c, "GET", path, "", 200, "")
	checkStore(t, f.app.records.db.Write(t.Context(), func(tx *store.Tx) error {
		if err := tx.GetRecord(1, "user:1", store.ID(original["id"].(string)), true, &store.Rule{}); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
		defer cancel()
		status, _ := c.callContext(ctx, t, other, "PUT", path, changeRule)
		if status != 503 {
			t.Errorf("blocked write returned %d", status)
		}
		return nil
	}))
	record := expectRecord(t, other, c, "GET", path, "", 200, "")
	if record["version"] != original["version"] || record["content"] != original["content"] {
		t.Fatal("a failed write changed the record")
	}
}

func TestApplicationCanRecoverStorage(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:8", "member", "Admin")
	s := &recordStore{identity: identityVerifier{issuer: f.issuer}, cfg: store.Config{Kind: store.Postgres}}
	defer s.close()
	if s.ensureOpen(f.ctx) == nil || s.db != nil || s.retryOpen.IsZero() {
		t.Fatal("failed open did not schedule retry")
	}
	s.cfg = f.app.records.cfg
	s.retryOpen = time.Time{}
	if s.ensureOpen(f.ctx) != nil || s.installation != f.app.records.installation {
		t.Fatal("storage did not recover")
	}
	expectRecord(t, f.app, c, "POST", "/v1/rules", testRule, 201, "")
	cancelled, cancel := context.WithCancel(f.ctx)
	cancel()
	instance, err := NewApp(cancelled, backend.AppInstanceSettings{})
	if err != nil {
		t.Fatal(err)
	}
	reopened := instance.(*App)
	defer reopened.Dispose()
	expectRecord(t, reopened, c, "GET", "/v1/rules", "", 200, "")
}

func TestNewIssuerPreservesInstallationAndOwner(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	record := expectRecord(t, f.app, c, "POST", "/v1/rules", testRule, 201, "")
	installation := func(app *App) string {
		id := app.records.db.InstallationID()
		if uuid.Validate(id) != nil {
			t.Fatal("invalid installation ID")
		}
		return id
	}
	before := installation(f.app)
	t.Setenv("GF_PLUGIN_IDENTITY_JWKS_URL", f.app.records.identity.keysURL)
	f.issuer = "https://new-grafana.invalid/"
	t.Setenv("GF_PLUGIN_IDENTITY_ISSUER", f.issuer)
	changed := f.open(t)
	defer changed.Dispose()
	path := "/v1/rules/" + record["id"].(string)
	expectRecord(t, changed, c, "GET", path, "", 403, contract.CodeIdentityMissing)
	c = f.caller(t, 1, "user:1", "owner", "Viewer")
	expectRecord(t, changed, c, "GET", path, "", 200, "")
	if installation(changed) != before {
		t.Fatal("changed root URL reset the installation ID")
	}
	t.Setenv("GF_PLUGIN_STORAGE", "")
	f.ctx = memoryContext(t, f.ctx)
	fresh := f.open(t)
	defer fresh.Dispose()
	if installation(fresh) == before {
		t.Fatal("independent databases share installation ID")
	}
}

func deleteOnlyArchive(t *testing.T, app *App, c testCaller) {
	t.Helper()
	page := getDeleted(t, app, c, "")
	if len(page.Items) != 1 || !page.Items[0].HasContent {
		t.Fatal("expected one archived record")
	}
	item := page.Items[0]
	expectRecord(t, app, c, "DELETE", "/v1/deleted-chats/"+item.Conversation+"?deletedMs="+strconv.FormatInt(item.DeletedMS, 10), "", 204, "")
}

func userQuota(t *testing.T, app *App, org int64, owner store.LongKey) store.PrivateUsage {
	t.Helper()
	var usage store.PrivateUsage
	checkStore(t, app.records.db.Read(t.Context(), func(tx *store.Tx) error {
		var err error
		usage, err = tx.Quota(org, owner)
		return err
	}))
	return usage
}

func TestPrivateQuotaAccountsAcrossCollections(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Admin")
	usage := func() (int, int) {
		u := userQuota(t, f.app, 1, "user:1")
		return int(u.Conversations), int(u.Bytes)
	}
	rule := expectRecord(t, f.app, c, "POST", "/v1/rules", testRule, 201, "")
	_, ruleBytes := usage()
	if ruleBytes <= len("Oneone") {
		t.Fatal("record metadata was not charged")
	}
	body := `{"scope":"user","title":"chat","mode":"chat","entries":[]}`
	conversation := expectRecord(t, f.app, c, "POST", "/v1/conversations", body, 201, "")
	count, total := usage()
	if count != 1 || total <= ruleBytes {
		t.Fatal("wrong usage across collections")
	}
	maxChats, maxBytes := maxPrivateConversations, maxPrivateBytes
	if f.app.records.cfg.Kind == store.Memory {
		maxChats, maxBytes = 200, 16<<20
	}
	db := fixtureDB(t, f.app)
	seed := func(n, size int) {
		checkStore(t, db.Model(&store.PrivateUsage{}).Where("org_id = ? AND owner_sub = ?", 1, "user:1").Updates(map[string]any{"conversations": n, "bytes": size}).Error)
	}
	seed(maxChats-1, maxBytes-(total-ruleBytes))
	last := expectRecord(t, f.app, c, "POST", "/v1/conversations", body, 201, "")
	if n, bytes := usage(); n != maxChats || bytes != maxBytes {
		t.Fatal("exact quota boundary not admitted")
	}
	expectRecord(t, f.app, c, "POST", "/v1/conversations", body, 413, contract.CodePayloadTooLarge)
	rulePath := "/v1/rules/" + rule["id"].(string)
	expectRecord(t, f.app, c, "PUT", rulePath, changeRule, 413, contract.CodePayloadTooLarge)
	got := expectRecord(t, f.app, c, "GET", rulePath, "", 200, "")
	if got["version"] != 1.0 || got["content"] != "one" {
		t.Fatal("rejected update altered a record")
	}
	skill := `{"scope":"user","name":"cmd","description":"command","content":"text","enabled":true}`
	quick := `{"scope":"user","title":"one","description":"","prompt":"go","mode":"chat"}`
	for path, data := range map[string]string{"rules": testRule, "skills": skill, "quickstarts": quick} {
		expectRecord(t, f.app, c, "POST", "/v1/"+path, data, 413, contract.CodePayloadTooLarge)
	}
	expectRecord(t, f.app, c, "POST", "/v1/rules", strings.Replace(testRule, `"user"`, `"org"`, 1), 201, "")
	for _, other := range []testCaller{f.caller(t, 2, "user:1", "owner", "Admin"), f.caller(t, 1, "user:2", "another", "Admin")} {
		expectRecord(t, f.app, other, "POST", "/v1/conversations", body, 201, "")
	}
	seed(maxChats+1, maxBytes+1)
	expectRecord(t, f.app, c, "DELETE", "/v1/conversations/"+last["id"].(string)+"?version=1", "", 204, "")
	if n, bytes := usage(); n != maxChats+1 || bytes != maxBytes+1 {
		t.Fatal("archive released retained content from quota")
	}
	deleteOnlyArchive(t, f.app, c)
	if n, bytes := usage(); n != maxChats || bytes >= maxBytes {
		t.Fatal("over-quota deletion failed to release usage")
	}
	seed(1, total)
	expectRecord(t, f.app, c, "DELETE", "/v1/conversations/"+conversation["id"].(string)+"?version=1", "", 204, "")
	deleteOnlyArchive(t, f.app, c)
	if n, bytes := usage(); n != 0 || bytes != ruleBytes {
		t.Fatal("delete did not restore previous usage")
	}
	expectRecord(t, f.app, c, "DELETE", rulePath+"?version=1", "", 204, "")
	var remaining int64
	checkStore(t, db.Model(&store.PrivateUsage{}).Where("org_id = ? AND owner_sub = ?", 1, "user:1").Count(&remaining).Error)
	if remaining != 0 {
		t.Fatal("empty owner usage persisted")
	}
}

func TestWriteAdmissionSeparateFromChat(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "writer", "Admin")
	other := f.caller(t, 1, "user:2", "reader", "Admin")
	hold := func(login string) {
		if !processRecordWrites.tryAcquire(login) {
			t.Fatal("failed to reserve test slot")
		}
		t.Cleanup(func() { processRecordWrites.release(login) })
	}
	hold(c.login)
	hold(c.login)
	expectRecord(t, f.app, c, "POST", "/v1/rules", testRule, 429, contract.CodeTooManyRequests)
	expectRecord(t, f.app, other, "POST", "/v1/rules", testRule, 201, "")
	hold("other1")
	hold("other2")
	expectRecord(t, f.app, other, "POST", "/v1/rules", testRule, 429, contract.CodeTooManyRequests)
	expectRecord(t, f.app, other, "GET", "/v1/rules", "", 200, "")
	if !processChats.tryAcquire(c.login) {
		t.Fatal("record admission consumed a chat slot")
	}
	processChats.release(c.login)
}

func TestRecordBudgets(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "writer", "Admin")
	markup := `{"scope":"user","title":"html","mode":"chat","entries":[{"id":"a","createdAt":"2020-01-01T00:00:00Z","message":{"role":"user","content":"<a>&"}}]}`
	html := expectRecord(t, f.app, c, "POST", "/v1/conversations", markup, 201, "")
	var stored store.Conversation
	checkStore(t, f.app.records.db.Read(t.Context(), func(tx *store.Tx) error {
		return tx.GetRecord(1, "user:1", store.ID(html["id"].(string)), false, &stored)
	}))
	if !strings.Contains(stored.Entries, "<a>&") {
		t.Fatal("storage did not preserve the literal markup byte length")
	}
	expectRecord(t, f.app, c, "DELETE", "/v1/conversations/"+html["id"].(string)+"?version=1", "", 204, "")
	for _, row := range []struct {
		table, body string
		limit       int
	}{
		{"rules", testRule, recordLimit}, {"conversations", `{"scope":"user","title":"chat","mode":"chat","entries":[]}`, conversationLimit},
	} {
		body := row.body + strings.Repeat(" ", row.limit-len(row.body))
		path := "/v1/" + row.table
		expectRecord(t, f.app, c, "POST", path, body, 201, "")
		expectRecord(t, f.app, c, "POST", path, body+" ", 413, contract.CodePayloadTooLarge)
		items := expectRecord(t, f.app, c, "GET", path, "", 200, "")["items"].([]any)
		if len(items) != 1 {
			t.Fatal("over-budget write committed")
		}
	}
	entries := make([]map[string]any, entryLimit+1)
	for i := range entries {
		entries[i] = map[string]any{"id": strconv.Itoa(i), "createdAt": "2020-01-01T00:00:00Z", "message": map[string]any{"role": "user", "content": "text"}}
	}
	conversation := map[string]any{"scope": "user", "title": "many", "mode": "chat", "entries": entries[:entryLimit]}
	got := expectRecord(t, f.app, c, "POST", "/v1/conversations", string(jsonBytes(t, conversation)), 201, "")
	delete(conversation, "scope")
	conversation["version"] = 1
	conversation["entries"] = entries
	path := "/v1/conversations/" + got["id"].(string)
	expectRecord(t, f.app, c, "PUT", path, string(jsonBytes(t, conversation)), 413, contract.CodePayloadTooLarge)
	got = expectRecord(t, f.app, c, "GET", path, "", 200, "")
	if got["version"] != 1.0 || len(got["entries"].([]any)) != entryLimit {
		t.Fatal("oversize update changed the record")
	}
}

func TestRecordListBudgetReturnsWholeEnvelopeOrError(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "reader", "Admin")
	// each row fits the contract's character limit; together their serialized content exceeds the list bound.
	content := strings.Repeat("x", 32768)
	for _, scope := range []string{"org", "user"} {
		owner := ""
		if scope == "user" {
			owner = "user:1"
		}
		rows := make([]store.Rule, 256)
		for i := range rows {
			rows[i] = store.Rule{Record: store.Record{OrgID: 1, Scope: store.Label(scope), OwnerSub: store.LongKey(owner), RecordMeta: store.RecordMeta{ID: store.ID(uuid.NewString()), Version: 1, CreatedUS: 1, UpdatedUS: 1}}, Name: "rule", Content: content, Enabled: true}
		}
		checkStore(t, fixtureDB(t, f.app).CreateInBatches(&rows, 32).Error)
	}
	got := expectRecord(t, f.app, c, "GET", "/v1/rules", "", 413, contract.CodePayloadTooLarge)
	if _, ok := got["items"]; ok {
		t.Fatal("partial list exposed")
	}
	items := expectRecord(t, f.app, c, "GET", "/v1/rules?scope=user", "", 200, "")["items"].([]any)
	if len(items) != 256 {
		t.Fatal("narrower list incomplete")
	}
}

func TestRecordIDIsScopedToOrganization(t *testing.T) {
	f := newRecordFixture(t)
	first := f.caller(t, 1, "user:1", "owner", "Viewer")
	second := f.caller(t, 2, "user:1", "owner", "Viewer")
	id := expectRecord(t, f.app, first, "POST", "/v1/rules", testRule, 201, "")["id"].(string)
	path := "/v1/rules/" + id
	expectRecord(t, f.app, second, "GET", path, "", 404, contract.CodeNotFound)
	checkStore(t, f.app.records.db.Write(t.Context(), func(tx *store.Tx) error {
		return tx.InsertRecord(&store.Rule{Record: store.Record{OrgID: 2, OwnerSub: "user:1", Scope: "user", RecordMeta: store.RecordMeta{ID: store.ID(id)}}, Name: "One", Content: "other", Enabled: true})
	}))
	expectRecord(t, f.app, first, "PUT", path, changeRule, 200, "")
	other := expectRecord(t, f.app, second, "GET", path, "", 200, "")
	if other["version"] != 1.0 || other["content"] != "other" {
		t.Fatal("update crossed organization boundary")
	}
	expectRecord(t, f.app, second, "DELETE", path+"?version=1", "", 204, "")
	if got := expectRecord(t, f.app, first, "GET", path, "", 200, ""); got["version"] != 2.0 || got["content"] != "two" {
		t.Fatal("delete crossed organization boundary")
	}
	assertPrivateRows(t, f.app, 1)
}

func TestRecordCollectionsWithConcurrentOpeners(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	up := newUnitsFixture(t)
	headers := []any{map[string]any{"name": "X-Units-Access", "value": up.header}}
	bodies := map[string]string{
		"/v1/conversations": `{"scope":"user","title":"chat","mode":"chat","entries":[]}`,
		"/v1/rules":         testRule,
		"/v1/skills":        `{"scope":"user","name":"cmd","description":"command","content":"text","enabled":true}`,
		"/v1/quickstarts":   `{"scope":"user","title":"one","description":"","prompt":"go","mode":"chat"}`,
		serverPath:          serverBody(t, up.url, "user", 0, headers, []string{}, true),
	}
	before := make(map[string]map[string]any)
	for path, body := range bodies {
		item := expectRecord(t, f.app, c, "POST", path, body, 201, "")
		target := path + "/" + item["id"].(string)
		if path == "/v1/rules" {
			item = expectRecord(t, f.app, c, "PUT", target, changeRule, 200, "")
		}
		before[target] = item
	}
	beforeQuota := userQuota(t, f.app, 1, "user:1")
	f.app.Dispose()
	openConcurrently(t, f)
	app := f.open(t)
	defer app.Dispose()
	if after := userQuota(t, app, 1, "user:1"); after != beforeQuota || after.Conversations != 1 {
		t.Fatal("reopen changed quota")
	}
	for target, want := range before {
		got := expectRecord(t, app, c, "GET", target, "", 200, "")
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("reopen changed %s", target)
		}
	}
	expectRecord(t, app, c, "POST", "/v1/skills", bodies["/v1/skills"], 409, contract.CodeAlreadyExists)
	for target, item := range before {
		expectRecord(t, app, c, "DELETE", target+"?version="+strconv.Itoa(int(item["version"].(float64))), "", 204, "")
	}
	deleteOnlyArchive(t, app, c)
	assertPrivateRows(t, app, 0)
}
