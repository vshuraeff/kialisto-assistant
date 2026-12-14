package plugin

import (
	"context"
	"database/sql"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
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
	err := &os.PathError{Op: "fixture operation", Path: "fixture path", Err: os.ErrPermission}
	for range 2 {
		warnRecordFailure("open", storageFailureClass(err))
	}
	want := [][]any{{"Assistant record operation failed", "operation", "open", "class", "permission"}}
	if !reflect.DeepEqual(capture.messages, want) {
		t.Fatal("warning was repeated or carried details outside the fixed classes")
	}
}

func sqliteInt(t *testing.T, db *sql.DB, query string) int {
	t.Helper()
	var n int
	if err := db.QueryRow(query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func openConcurrently(t *testing.T, path string) {
	t.Helper()
	ch := make(chan error, 4)
	for range cap(ch) {
		go func() {
			db, err := (sqliteRecords{path: path}).open(t.Context())
			if err == nil {
				err = db.Close()
			}
			ch <- err
		}()
	}
	for range cap(ch) {
		if err := <-ch; err != nil {
			t.Fatal(err)
		}
	}
}

func TestRecordDatabaseStartsOnceAndRollsBack(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "records")
	path := filepath.Join(dir, "records.db")
	openConcurrently(t, path)
	db, err := (sqliteRecords{path: path}).open(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion || sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_installation") != 1 {
		t.Fatal("schema not initialized once")
	}
	failed, err := sql.Open("sqlite", filepath.Join(dir, "partial.db")+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	defer failed.Close()
	failed.SetMaxOpenConns(1)
	if _, err := failed.Exec("PRAGMA max_page_count=4"); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(t.Context(), failed); err == nil {
		t.Fatal("expected migration to exceed available pages")
	}
	if sqliteInt(t, failed, "SELECT count(*) FROM sqlite_schema") != 0 || sqliteInt(t, failed, "PRAGMA user_version") != 0 {
		t.Fatal("partial schema survived migration failure")
	}
	if _, err := failed.Exec("PRAGMA max_page_count=100"); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(t.Context(), failed); err != nil {
		t.Fatalf("failed migration did not retry: %v", err)
	}
}

func TestRecordDatabasePreservesForeignFiles(t *testing.T) {
	for _, tc := range []struct {
		name, setup, query string
		want               int
	}{
		{"unknown schema", "CREATE TABLE existing(value); INSERT INTO existing VALUES(87)", "SELECT value FROM existing", 87},
		{"future schema", "PRAGMA user_version=42", "PRAGMA user_version", 42},
		{"foreign version one", "PRAGMA user_version=1", "PRAGMA application_id", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "private")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "existing.db")
			file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
			if err != nil {
				t.Fatal(err)
			}
			file.Close()
			db, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec(tc.setup); err != nil {
				t.Fatal(err)
			}
			if _, err := (sqliteRecords{path: path}).open(t.Context()); err == nil {
				t.Fatal("accepted unknown database")
			}
			if got := sqliteInt(t, db, tc.query); got != tc.want {
				t.Fatalf("foreign database changed: got %d", got)
			}
		})
	}
}

func TestRecordStatusForUnwritablePath(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "reader", "Admin")
	t.Setenv("GF_PLUGIN_DATABASE_PATH", filepath.Join(f.path, "unusable.db"))
	app := f.open(t)
	defer app.Dispose()
	expectRecord(t, app, c, "POST", "/v1/rules", testRule, 503, contract.CodeStorageUnavailable)
	req := httptest.NewRequest("GET", "/v1/status", nil)
	req = req.WithContext(backend.WithPluginContext(t.Context(), c.pluginContext()))
	req.Header.Set("X-Grafana-Id", c.token)
	if status := app.records.status(req); status.Ready || status.Problem != errStorage {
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
	if _, err := other.records.db.Exec("PRAGMA busy_timeout=25"); err != nil {
		t.Fatal(err)
	}
	tx, err := f.app.records.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	expectRecord(t, other, c, "PUT", path, changeRule, 503, contract.CodeStorageUnavailable)
	record := expectRecord(t, other, c, "GET", path, "", 200, "")
	if record["version"] != original["version"] || record["content"] != original["content"] {
		t.Fatal("a failed write changed the record")
	}
}

func TestApplicationCanRecoverStorageAndUseGroupVolume(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:8", "member", "Admin")
	dir := filepath.Join(t.TempDir(), "group-volume")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0707); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "group.db")
	t.Setenv("GF_PLUGIN_DATABASE_PATH", path)
	app := f.open(t)
	defer app.Dispose()
	expectRecord(t, app, c, "GET", "/v1/rules", "", 503, contract.CodeStorageUnavailable)
	if err := os.Chmod(dir, 0770); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0660); err != nil {
		t.Fatal(err)
	}
	app.records.retryOpen = time.Time{}
	expectRecord(t, app, c, "POST", "/v1/rules", testRule, 201, "")
	cancelled, cancel := context.WithCancel(f.ctx)
	cancel()
	instance, err := NewApp(cancelled, backend.AppInstanceSettings{})
	if err != nil {
		t.Fatal(err)
	}
	reopened := instance.(*App)
	defer reopened.Dispose()
	expectRecord(t, reopened, c, "GET", "/v1/rules", "", 200, "")
	if err := os.Chmod(path, 0606); err != nil {
		t.Fatal(err)
	}
	refused := f.open(t)
	defer refused.Dispose()
	expectRecord(t, refused, c, "GET", "/v1/rules", "", 503, contract.CodeStorageUnavailable)
}

func TestNewIssuerPreservesInstallationAndOwner(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	record := expectRecord(t, f.app, c, "POST", "/v1/rules", testRule, 201, "")
	installation := func(app *App) string {
		var id string
		if err := app.records.db.QueryRow("SELECT id FROM sha_assistant_installation").Scan(&id); err != nil {
			t.Fatal(err)
		}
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
	t.Setenv("GF_PLUGIN_DATABASE_PATH", filepath.Join(t.TempDir(), "fresh", "records.db"))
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

func TestPrivateQuotaAccountsAcrossCollections(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Admin")
	usage := func() (int, int) {
		var count, size int
		err := f.app.records.db.QueryRow("SELECT conversations,bytes FROM sha_assistant_private_usage WHERE org_id=1 AND owner_sub='user:1'").Scan(&count, &size)
		if err != nil {
			t.Fatal(err)
		}
		return count, size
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
	db := f.app.records.db
	// represent an owner's existing usage near the limit without writing 256 mib to disk.
	seed := func(n, bytes int) {
		if _, err := db.Exec("UPDATE sha_assistant_private_usage SET conversations=?,bytes=? WHERE org_id=1 AND owner_sub='user:1'", n, bytes); err != nil {
			t.Fatal(err)
		}
	}
	seed(maxPrivateConversations-1, maxPrivateBytes-(total-ruleBytes))
	last := expectRecord(t, f.app, c, "POST", "/v1/conversations", body, 201, "")
	if n, bytes := usage(); n != maxPrivateConversations || bytes != maxPrivateBytes {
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
	seed(maxPrivateConversations+1, maxPrivateBytes+1)
	expectRecord(t, f.app, c, "DELETE", "/v1/conversations/"+last["id"].(string)+"?version=1", "", 204, "")
	if n, bytes := usage(); n != maxPrivateConversations+1 || bytes != maxPrivateBytes+1 {
		t.Fatal("archive released retained content from quota")
	}
	deleteOnlyArchive(t, f.app, c)
	if n, bytes := usage(); n != maxPrivateConversations || bytes >= maxPrivateBytes {
		t.Fatal("over-quota deletion failed to release usage")
	}
	seed(1, total)
	expectRecord(t, f.app, c, "DELETE", "/v1/conversations/"+conversation["id"].(string)+"?version=1", "", 204, "")
	deleteOnlyArchive(t, f.app, c)
	if n, bytes := usage(); n != 0 || bytes != ruleBytes {
		t.Fatal("delete did not restore previous usage")
	}
	expectRecord(t, f.app, c, "DELETE", rulePath+"?version=1", "", 204, "")
	if sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_private_usage WHERE org_id=1 AND owner_sub='user:1'") != 0 {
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

func TestRecordSnapshotIncludesWALAndRestoresScopes(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:9", "reader", "Admin")
	if _, err := f.app.records.db.Exec("PRAGMA wal_autocheckpoint=0"); err != nil {
		t.Fatal(err)
	}
	path := "/v1/rules"
	id := expectRecord(t, f.app, c, "POST", path, testRule, 201, "")["id"].(string)
	updated := expectRecord(t, f.app, c, "PUT", path+"/"+id, changeRule, 200, "")
	wal, err := os.Stat(f.path + "-wal")
	if err != nil || wal.Size() == 0 {
		t.Fatalf("no committed WAL: %v", err)
	}
	dir := filepath.Join(t.TempDir(), "restore")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	snapshot := filepath.Join(dir, "snapshot.db")
	file, err := os.OpenFile(snapshot, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	if _, err := f.app.records.db.Exec("VACUUM INTO ?", snapshot); err != nil {
		t.Fatal(err)
	}
	expectRecord(t, f.app, c, "DELETE", path+"/"+id+"?version=2", "", 204, "")
	t.Setenv("GF_PLUGIN_DATABASE_PATH", snapshot)
	restored := f.open(t)
	defer restored.Dispose()
	var integrity string
	db := restored.records.db
	if db == nil || db.QueryRow("PRAGMA integrity_check").Scan(&integrity) != nil || integrity != "ok" || sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion {
		t.Fatal("snapshot integrity or version failed")
	}
	got := expectRecord(t, restored, c, "GET", path+"/"+id, "", 200, "")
	if got["version"] != updated["version"] || got["content"] != updated["content"] {
		t.Fatal("restored record is stale")
	}
	for _, foreign := range []testCaller{f.caller(t, 2, "user:9", "reader", "Admin"), f.caller(t, 1, "user:8", "other", "Admin")} {
		expectRecord(t, restored, foreign, "GET", path+"/"+id, "", 404, contract.CodeNotFound)
	}
}

func TestRecordBudgets(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "writer", "Admin")
	markup := `{"scope":"user","title":"html","mode":"chat","entries":[{"id":"a","createdAt":"2020-01-01T00:00:00Z","message":{"role":"user","content":"<a>&"}}]}`
	html := expectRecord(t, f.app, c, "POST", "/v1/conversations", markup, 201, "")
	var stored string
	if err := f.app.records.db.QueryRow("SELECT entries FROM sha_assistant_conversations WHERE id=?", html["id"]).Scan(&stored); err != nil || !strings.Contains(stored, "<a>&") {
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
		_, err := f.app.records.db.Exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<256)
			INSERT INTO sha_assistant_rules SELECT ? || i,1,?,?,1,1,1,'rule',?,1 FROM ids`, scope, scope, owner, content)
		if err != nil {
			t.Fatal(err)
		}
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
	// A second organization can import the same id without sharing a row or quota.
	if _, err := f.app.records.db.ExecContext(t.Context(), `INSERT INTO sha_assistant_rules
		SELECT id,2,scope,owner_sub,version,created_at,updated_at,name,'other',enabled
		FROM sha_assistant_rules WHERE org_id=1 AND id=?`, id); err != nil {
		t.Fatal(err)
	}
	expectRecord(t, f.app, first, "PUT", path, changeRule, 200, "")
	other := expectRecord(t, f.app, second, "GET", path, "", 200, "")
	if other["version"] != 1.0 || other["content"] != "other" {
		t.Fatal("update crossed organization boundary")
	}
	expectRecord(t, f.app, second, "DELETE", path+"?version=1", "", 204, "")
	if got := expectRecord(t, f.app, first, "GET", path, "", 200, ""); got["version"] != 2.0 || got["content"] != "two" {
		t.Fatal("delete crossed organization boundary")
	}
	if sqliteInt(t, f.app.records.db, "SELECT org_id FROM sha_assistant_private_usage WHERE owner_sub='user:1'") != 1 ||
		sqliteInt(t, f.app.records.db, "SELECT count(*) FROM sha_assistant_private_usage") != 1 {
		t.Fatal("quota crossed organization boundary")
	}
}

func TestRecordUpgradeV2WithConcurrentOpeners(t *testing.T) {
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
	db := f.app.records.db
	installation := f.app.records.installation
	const ownerUsage = " FROM sha_assistant_private_usage WHERE org_id=1 AND owner_sub='user:1'"
	size := sqliteInt(t, db, "SELECT bytes"+ownerUsage)
	legacyRecordLayout(t, db, 2)
	f.app.Dispose()

	openConcurrently(t, f.path)
	app := f.open(t)
	defer app.Dispose()
	db = app.records.db
	if app.records.installation != installation || sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion ||
		sqliteInt(t, db, "SELECT bytes"+ownerUsage) != size || sqliteInt(t, db, "SELECT conversations"+ownerUsage) != 1 {
		t.Fatal("migration changed installation or quota")
	}
	if sqliteInt(t, db, `SELECT count(*) FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB 'sha_assistant_*'`) != 0 {
		t.Fatal("unprefixed objects remain")
	}
	for target, want := range before {
		got := expectRecord(t, app, c, "GET", target, "", 200, "")
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("migration changed %s", target)
		}
	}
	expectRecord(t, app, c, "POST", "/v1/skills", bodies["/v1/skills"], 409, contract.CodeAlreadyExists)
	for target, item := range before {
		expectRecord(t, app, c, "DELETE", target+"?version="+strconv.Itoa(int(item["version"].(float64))), "", 204, "")
	}
	deleteOnlyArchive(t, app, c)
	if sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_private_usage") != 0 {
		t.Fatal("upgraded triggers did not release the quota")
	}
}
