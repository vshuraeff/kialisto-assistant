package plugin

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

// Tests must never inherit the operator's production storage target.
func TestMain(m *testing.M) {
	for _, name := range []string{"GF_PLUGIN_POSTGRES_ALLOWED_HOSTS", "GF_PLUGIN_POSTGRES_CA_FILE", "GF_PLUGIN_POSTGRES", "GF_PLUGIN_POSTGRES_PASSWORD_FILE", "GF_PLUGIN_POSTGRES_PLAINTEXT", "GF_PLUGIN_MCP_KEY_FILE"} {
		if err := os.Unsetenv(name); err != nil {
			panic(err)
		}
	}
	os.Exit(m.Run())
}

func TestStorageConfiguration(t *testing.T) {
	f := newRecordFixture(t)
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	viewer := f.caller(t, 1, "user:2", "member", "Viewer")
	expectRecord(t, f.app, viewer, "POST", "/v1/storage/test", "{}", 403, contract.CodeForbidden)
	policy := expectRecord(t, f.app, admin, "GET", "/v1/storage/policy", "", 200, "")
	if policy["enabled"] != false {
		t.Fatal("empty policy enabled")
	}
	var first map[string]any
	refuse := func(body string) {
		t.Helper()
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			result := expectRecord(t, f.app, admin, "POST", "/v1/storage/test", body, 503, contract.CodeStorageUnavailable)
			if time.Since(start) != storageTestFailureDelay || first != nil && !reflect.DeepEqual(result, first) {
				t.Fatal("storage test failures differ")
			}
			first = result
		})
	}
	refuse("{}")
	probe := postgresRecords{Storage: databaseAddress{"127.0.0.1", 5432, "assistant", "assistant"}, Password: uuid.NewString()}
	refuse(string(jsonBytes(t, probe)))
	t.Setenv("GF_PLUGIN_POSTGRES_ALLOWED_HOSTS", "db.example.org:5432,10.1.0.0/16:5432")
	probe.Storage.Host = "other.example.org"
	refuse(string(jsonBytes(t, probe)))
	probe.Storage.Host = "db.example.org"
	// Listed but missing the required shared key.
	refuse(string(jsonBytes(t, probe)))
	p := postgresRecords{Storage: databaseAddress{"metadata.google.internal", 5432, "assistant", "assistant"}, Password: uuid.NewString()}
	if _, err := p.connect(); err != netpolicy.ErrDestinationDenied {
		t.Fatal("metadata destination accepted")
	}
	p.CA = "fixture"
	secure := jsonBytes(t, p)
	p.Storage.Host = "different.example.com"
	data := jsonBytes(t, map[string]any{"storage": p.Storage})
	settings := backend.AppInstanceSettings{JSONData: data, DecryptedSecureJSONData: map[string]string{"storageCredential": string(secure)}}
	changed, ok := storageDriver(settings, f.path).(*postgresRecords)
	if !ok || changed.Password != "" || changed.CA != "" {
		t.Fatal("reused a credential after destination changed")
	}
	instance, err := NewApp(f.ctx, settings)
	if err != nil {
		t.Fatal(err)
	}
	app := instance.(*App)
	defer app.Dispose()
	if app.records.db != nil || app.records.ensureOpen(f.ctx) == nil {
		t.Fatal("fell back to SQLite")
	}
	t.Setenv("GF_PLUGIN_POSTGRES", "invalid")
	if _, ok := storageDriver(backend.AppInstanceSettings{}, f.path).(*postgresRecords); !ok {
		t.Fatal("ignored invalid operator setting")
	}
}

func TestStorageFailureTiming(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		admin := testCaller{org: 1, role: "Admin"}
		ctx := backend.WithPluginContext(t.Context(), admin.pluginContext())
		reader, writer := io.Pipe()
		defer reader.Close()
		time.AfterFunc(storageProbeTimeout, func() { writer.CloseWithError(io.ErrUnexpectedEOF) })
		start := time.Now()
		w := &httptest.ResponseRecorder{}
		app := &App{}
		app.testStorage(w, httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/storage/test", reader))
		if elapsed := time.Since(start); elapsed != storageProbeTimeout+time.Second || w.Code != http.StatusServiceUnavailable {
			t.Fatalf("slow failure returned %d after %v", w.Code, elapsed)
		}

		ctx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		start = time.Now()
		w = &httptest.ResponseRecorder{}
		app.testStorage(w, httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/storage/test", strings.NewReader("{}")))
		if elapsed := time.Since(start); elapsed != time.Second || w.Code != 0 {
			t.Fatalf("canceled request returned %d after %v", w.Code, elapsed)
		}
	})
}

func TestPostgresStorage(t *testing.T) {
	raw := os.Getenv("ASSISTANT_TEST_POSTGRES_PORT")
	if raw == "" {
		t.Skip("requires a disposable local PostgreSQL cluster")
	}
	port, err := strconv.ParseUint(raw, 10, 16)
	if err != nil {
		t.Fatal(err)
	}
	f := newRecordFixture(t)
	ctx := f.ctx
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	other := f.caller(t, 2, "user:1", "admin", "Admin")
	const rules = "/v1/rules"
	rule := expectRecord(t, f.app, admin, "POST", rules, testRule, 201, "")
	path := rules + "/" + rule["id"].(string)
	up := newUnitsFixture(t)
	server := serverBody(t, up.url, "user", 0, []any{map[string]any{"name": "X-Units-Access", "value": up.header}}, []string{}, true)
	expectRecord(t, f.app, admin, "POST", serverPath, server, 201, "")
	testUsageRollup(t, f.app.records.db, false)
	const fetched = 1766100239000
	const expires = fetched + 3600000
	const catalogPayload = `{"data":[{"id":"openai/model","pricing":{"prompt":"0.000001","completion":"0.000002"}}]}`
	prices, err := os.ReadFile("testdata/usage/openrouter-models.json")
	if err != nil {
		t.Fatal(err)
	}
	fetchedDay := time.UnixMilli(fetched).UTC().Truncate(24 * time.Hour)
	snapshotDay := fetchedDay.AddDate(0, 0, -1).UnixMilli()
	if _, err := f.app.records.db.Exec(
		"INSERT INTO sha_assistant_price_catalog VALUES (?, ?, ?, 'etag', 'modified', ?)",
		f.app.records.installation, int64(fetched), int64(expires), catalogPayload,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := f.app.records.db.Exec(
		"INSERT INTO sha_assistant_price_snapshot VALUES (?, ?, ?)",
		f.app.records.installation, snapshotDay, string(prices),
	); err != nil {
		t.Fatal(err)
	}
	if _, err := f.app.records.db.Exec(`
		INSERT INTO sha_assistant_price_override VALUES
			(1,'openai','model','{"input":"1"}','2025-12-01'),
			(2,'openai','model','{"input":"2"}','2025-12-02');
		INSERT INTO sha_assistant_price_settings VALUES (1,0), (2,1);
		INSERT INTO sha_assistant_billing_sync VALUES (42,'anthropic','scope',1,2,3,4,'ready');
		INSERT INTO sha_assistant_billing_cost VALUES (42,'anthropic',0,'sonnet','key','workspace','standard','tokens','input',80000000,100000000);
		INSERT INTO sha_assistant_chat_digest (` + chatDigestColumns + `) VALUES
			(17,'user:1','digest-import',1766100239123,'Fixture chat','Fixture result','openai','model')`); err != nil {
		t.Fatal(err)
	}
	snapshot := filepath.Join(t.TempDir(), "snapshot.db")
	if _, err := f.app.records.db.Exec("VACUUM INTO ?", snapshot); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	a := databaseAddress{"127.0.0.1", uint16(port), "postgres", "assistant"}
	address := jsonBytes(t, a)
	t.Setenv("GF_PLUGIN_POSTGRES", string(address))

	file := filepath.Join(t.TempDir(), "fixture")
	if err := os.WriteFile(file, []byte(uuid.NewString()), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GF_PLUGIN_POSTGRES_PASSWORD_FILE", file)
	t.Setenv("GF_PLUGIN_MCP_KEY_FILE", f.path+".key")
	// The local fixture has no TLS. A normal connection must fail closed.
	unavailable := f.open(t)
	if unavailable.records.db != nil || unavailable.records.ensureOpen(ctx) == nil {
		t.Fatal("accepted plaintext or fell back to SQLite")
	}
	unavailable.Dispose()
	t.Setenv("GF_PLUGIN_POSTGRES_PLAINTEXT", "127.0.0.1:"+raw)
	// The operator connection works even with no organization destinations.
	db, err := operatorPostgres().connect()
	if err != nil {
		t.Fatal(err)
	}
	err = db.PingContext(ctx)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("GF_PLUGIN_POSTGRES_ALLOWED_HOSTS", "127.0.0.1:"+raw)
	probe := jsonBytes(t, operatorPostgres())
	expectRecord(t, f.app, admin, "POST", "/v1/storage/test", string(probe), 200, "")
	wrong := filepath.Join(t.TempDir(), "wrong")
	if err := os.WriteFile(wrong, make([]byte, 32), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GF_PLUGIN_MCP_KEY_FILE", wrong)
	if _, err := ImportStorage(ctx, snapshot); err != errHeaderValues {
		t.Fatalf("incorrect key did not abort import: %v", err)
	}
	t.Setenv("GF_PLUGIN_MCP_KEY_FILE", f.path+".key")
	testPostgresImportV5(t, f.app.records, fetchedDay.UnixMilli(), catalogPayload)
	id, err := ImportStorage(ctx, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if id != f.app.records.installation {
		t.Fatal("installation changed")
	}
	if _, err = ImportStorage(ctx, snapshot); err == nil {
		t.Fatal("overwrote an installation")
	}
	after, err := os.ReadFile(snapshot)
	if err != nil || !bytes.Equal(original, after) {
		t.Fatal("snapshot changed")
	}
	first := f.open(t)
	defer first.Dispose()
	data := jsonBytes(t, map[string]any{"storage": a})
	instance, err := NewApp(ctx, backend.AppInstanceSettings{JSONData: data, DecryptedSecureJSONData: map[string]string{"storageCredential": string(probe)}})
	if err != nil {
		t.Fatal(err)
	}
	second := instance.(*App)
	defer second.Dispose()
	if first.records.installation != id || second.records.installation != id {
		t.Fatal("replicas did not open imported database")
	}
	if !reflect.DeepEqual(rule, expectRecord(t, second, admin, "GET", path, "", 200, "")) {
		t.Fatal("import changed rule metadata or contents")
	}
	shared := expectRecord(t, first, admin, "POST", rules, strings.Replace(testRule, "user", "org", 1), 201, "")
	expectRecord(t, second, other, "GET", rules+"/"+shared["id"].(string), "", 404, contract.CodeNotFound)
	expectRecord(t, second, other, "GET", path, "", 404, contract.CodeNotFound)
	expectRecord(t, second, other, "PUT", path, changeRule, 404, contract.CodeNotFound)
	expectRecord(t, second, other, "DELETE", path+"?version=1", "", 404, contract.CodeNotFound)
	for _, collection := range []string{rules, serverPath} {
		if len(expectRecord(t, second, other, "GET", collection, "", 200, "")["items"].([]any)) != 0 {
			t.Fatal("cross-organization list")
		}
	}
	expectRecord(t, second, other, "POST", rules, testRule, 201, "")
	statuses := make(chan int, 2)
	for _, app := range []*App{first, second} {
		go func() { status, _ := admin.call(t, app, "PUT", path, changeRule); statuses <- status }()
	}
	got := []int{<-statuses, <-statuses}
	slices.Sort(got)
	if !slices.Equal(got, []int{200, 409}) {
		t.Fatalf("version race: %v", got)
	}
	expectRecord(t, first, admin, "DELETE", path+"?version=2", "", 204, "")
	expectRecord(t, f.app, admin, "DELETE", path+"?version=1", "", 204, "")
	var want, actual int64
	const usage = "SELECT bytes FROM sha_assistant_private_usage WHERE org_id=1 AND owner_sub='user:1'"
	if err := f.app.records.db.QueryRow(usage).Scan(&want); err != nil {
		t.Fatal(err)
	}
	if err := first.records.db.QueryRow(usage).Scan(&actual); err != nil || actual != want {
		t.Fatalf("usage %d want %d: %v", actual, want, err)
	}
	const skill = `{"scope":"user","name":"find","description":"Find","content":"Find it","enabled":true}`
	expectRecord(t, first, admin, "POST", "/v1/skills", skill, 201, "")
	expectRecord(t, second, admin, "POST", "/v1/skills", skill, 409, contract.CodeAlreadyExists)
	expectRecord(t, second, other, "POST", "/v1/skills", skill, 201, "")
	// A rule costs 32 metadata bytes plus 36+4+6+3+3+1 UTF-8 bytes.
	if _, err := first.records.db.Exec("UPDATE sha_assistant_private_usage SET bytes=$1 WHERE org_id=1 AND owner_sub='user:1'", maxPrivateBytes-85); err != nil {
		t.Fatal(err)
	}
	for _, app := range []*App{first, second} {
		go func() { status, _ := admin.call(t, app, "POST", rules, testRule); statuses <- status }()
	}
	got = []int{<-statuses, <-statuses}
	slices.Sort(got)
	if !slices.Equal(got, []int{201, 413}) {
		t.Fatalf("quota race: %v", got)
	}
	testPostgresWriteRaces(t, f, first, second)
	testUsageLabelsPostgres(t, first.records)
	if err := CleanupStorage(ctx, "", uuid.NewString(), recordsSchemaVersion); err == nil {
		t.Fatal("wrong installation accepted")
	}
	if err := CleanupStorage(ctx, "", id, 5); err == nil {
		t.Fatal("wrong version accepted")
	}
	t.Setenv("GF_PLUGIN_MCP_KEY_FILE", wrong)
	if db, err := operatorPostgres().open(ctx); err == nil {
		db.Close()
		t.Fatal("an existing store accepted the wrong key")
	}
	t.Setenv("GF_PLUGIN_MCP_KEY_FILE", f.path+".key")
	if sqliteInt(t, first.records.db, "SELECT count(*) FROM sha_assistant_usage_hour WHERE org_id=17") != 1 {
		t.Fatal("missing imported rollup")
	}
	if sqliteInt(t, first.records.db, `SELECT count(*) FROM sha_assistant_chat_digest
		WHERE org_id=17 AND owner_sub='user:1' AND conversation_id='digest-import'
		AND deleted_ms=1766100239123 AND title='Fixture chat' AND digest='Fixture result'
		AND provider='openai' AND model='model'`) != 1 {
		t.Fatal("digest snapshot import changed the row")
	}
	var gotID, etag, modified, payload string
	var fetchedMS, expiresMS int64
	if err := first.records.db.QueryRow("SELECT installation_id,fetched_ms,expires_ms,etag,modified,payload FROM sha_assistant_price_catalog").
		Scan(&gotID, &fetchedMS, &expiresMS, &etag, &modified, &payload); err != nil {
		t.Fatal(err)
	}
	if gotID != id || fetchedMS != fetched || expiresMS != expires || etag != "etag" || modified != "modified" || payload != catalogPayload ||
		sqliteInt(t, first.records.db, "SELECT count(*) FROM sha_assistant_price_override WHERE provider='openai' AND model='model'") != 2 ||
		sqliteInt(t, first.records.db, "SELECT enabled FROM sha_assistant_price_settings WHERE org_id=1") != 0 ||
		sqliteInt(t, first.records.db, "SELECT enabled FROM sha_assistant_price_settings WHERE org_id=2") != 1 {
		t.Fatal("import changed prices or catalog settings")
	}
	checkPriceSnapshot(t, first.records.db, id, snapshotDay, string(prices))
	checkPriceOverrideDate(t, first.records.db, "2025-12-01")
	if sqliteInt(t, first.records.db, "SELECT refreshed_ms FROM sha_assistant_billing_sync WHERE org_id=42") != 4 ||
		sqliteInt(t, first.records.db, "SELECT amount FROM sha_assistant_billing_cost WHERE org_id=42") != 80000000 {
		t.Fatal("import changed billing")
	}
	dropTestSchemaAfterV6(t, first.records.db)
	if _, err := first.records.db.Exec("UPDATE sha_assistant_installation SET version=6"); err != nil {
		t.Fatal(err)
	}
	upgraded, err := operatorPostgres().open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	checkPriceSnapshot(t, upgraded, id, snapshotDay, string(prices))
	checkPriceOverrideDate(t, upgraded, "2025-12-01")
	upgraded.Close()
	testPriceOverrides(t, first, admin, other)
	serverPrices := newFakeProvider(t, listOf(string(prices)), answer("unused"))
	pointProvider(t, "openrouter", serverPrices.server.URL+"/api/v1")
	if _, err := first.records.refreshPriceCatalog(ctx); err != nil {
		t.Fatal(err)
	}
	expectRecord(t, first, admin, "PUT", pricePath, `{"enabled":true}`, 200, "")
	testRepriceLedger(t, first, admin)
	testBillingStore(t, first)
	testDeletedChatAccess(t, first, admin, f.caller(t, 1, "user:991", "digest-owner", "Viewer"), other)
	dropTestDigestTable(t, first.records.db)
	if _, err := first.records.db.Exec("UPDATE sha_assistant_installation SET version=7"); err != nil {
		t.Fatal(err)
	}
	upgraded, err = operatorPostgres().open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, upgraded, "SELECT version FROM sha_assistant_installation") != recordsSchemaVersion ||
		sqliteInt(t, upgraded, "SELECT count(*) FROM sha_assistant_chat_digest") != 0 {
		t.Fatal("v7 upgrade left the version or digest schema incorrect")
	}
	testDigestRetention(t, upgraded, true)
	upgraded.Close()
	if err := first.records.db.QueryRow("SELECT fetched_ms,payload FROM sha_assistant_price_catalog WHERE installation_id=$1", id).
		Scan(&fetchedMS, &payload); err != nil {
		t.Fatal(err)
	}
	dropTestSchemaAfterV5(t, first.records.db)
	if _, err := first.records.db.Exec("UPDATE sha_assistant_installation SET version=5"); err != nil {
		t.Fatal(err)
	}
	upgraded, err = operatorPostgres().open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, upgraded, "SELECT version FROM sha_assistant_installation") != recordsSchemaVersion {
		t.Fatal("v5 upgrade left the old version")
	}
	checkPriceSnapshot(t, upgraded, id, time.UnixMilli(fetchedMS).UTC().Truncate(24*time.Hour).UnixMilli(), payload)
	checkPriceOverrideDate(t, upgraded, "1970-01-01")
	upgraded.Close()
	dropTestSchemaAfterV4(t, first.records.db)
	if _, err := first.records.db.Exec("UPDATE sha_assistant_installation SET version=4"); err != nil {
		t.Fatal(err)
	}
	upgraded, err = operatorPostgres().open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, upgraded, "SELECT version FROM sha_assistant_installation") != recordsSchemaVersion ||
		sqliteInt(t, upgraded, "SELECT count(*) FROM sha_assistant_usage_hour WHERE org_id=17") != 1 {
		t.Fatal("v4 upgrade changed usage or left the old version")
	}
	upgraded.Close()
	dropTestSchemaAfterV4(t, first.records.db)
	for _, table := range usageTables {
		if _, err := first.records.db.Exec("DROP TABLE " + table.name); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := first.records.db.Exec("UPDATE sha_assistant_installation SET version=3"); err != nil {
		t.Fatal(err)
	}
	upgraded, err = operatorPostgres().open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	testUsageRollup(t, upgraded, true)
	upgraded.Close()
	first.records.close()
	second.records.close()
	if err := CleanupStorage(ctx, "", id, recordsSchemaVersion); err != nil {
		t.Fatal(err)
	}
	starts := make(chan string, 2)
	for range 2 {
		go func() {
			s := newRecordStore(ctx, backend.AppInstanceSettings{})
			defer s.close()
			starts <- s.installation
		}()
	}
	left, right := <-starts, <-starts
	if left == "" || left != right || left == id {
		t.Fatal("racing migrations disagreed")
	}
	if err := CleanupStorage(ctx, "", left, recordsSchemaVersion); err != nil {
		t.Fatal(err)
	}
	if err := CleanupStorage(ctx, snapshot, id, recordsSchemaVersion); err != nil {
		t.Fatal(err)
	}
}

func testPostgresImportV5(t *testing.T, source *recordStore, wantDay int64, wantPayload string) {
	t.Helper()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "v5.db")
	if _, err := source.db.Exec("VACUUM INTO ?", path); err != nil {
		t.Fatal(err)
	}
	legacy, err := existingSQLite(path, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { legacy.Close() })
	dropTestSchemaAfterV5(t, legacy)
	if _, err := legacy.Exec("PRAGMA user_version=5"); err != nil {
		t.Fatal(err)
	}
	if err := legacy.Close(); err != nil {
		t.Fatal(err)
	}
	id, err := ImportStorage(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	if id != source.installation {
		t.Fatal("v5 import changed installation")
	}
	db, err := operatorPostgres().open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if sqliteInt(t, db, "SELECT version FROM sha_assistant_installation") != recordsSchemaVersion {
		t.Fatal("v5 import left the old version")
	}
	checkPriceSnapshot(t, db, id, wantDay, wantPayload)
	checkPriceOverrideDate(t, db, "1970-01-01")
	if sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_chat_digest") != 0 {
		t.Fatal("v5 import copied digest rows")
	}
	if err := CleanupStorage(ctx, "", id, recordsSchemaVersion); err != nil {
		t.Fatal(err)
	}
	if err := CleanupStorage(ctx, path, id, 5); err != nil {
		t.Fatal(err)
	}
}

func testPostgresWriteRaces(t *testing.T, f *recordFixture, first, second *App) {
	admin := f.caller(t, 3, "user:3", "writer", "Admin")
	db := first.records.db
	// only these requests can be waiting on locks in the disposable database
	waitForLocks := func(t *testing.T, want int) {
		t.Helper()
		for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
			var waiting int
			if err := db.QueryRowContext(t.Context(), `SELECT count(*) FROM pg_stat_activity
				WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'`).Scan(&waiting); err != nil {
				t.Fatal(err)
			}
			if waiting == want {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Errorf("expected %d blocked writes", want)
	}
	t.Run("last private delete and new post", func(t *testing.T) {
		const rules = "/v1/rules"
		old := expectRecord(t, first, admin, "POST", rules, testRule, 201, "")
		path := rules + "/" + old["id"].(string)
		// let delete lock the owner, then block it at the actual deletion
		tx, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if _, err := tx.Exec("LOCK TABLE sha_assistant_rules IN SHARE MODE"); err != nil {
			t.Fatal(err)
		}
		deleted, posted := make(chan int, 1), make(chan int, 1)
		go func() { status, _ := admin.call(t, first, "DELETE", path+"?version=1", ""); deleted <- status }()
		waitForLocks(t, 1)
		go func() { status, _ := admin.call(t, second, "POST", rules, testRule); posted <- status }()
		waitForLocks(t, 2)
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		if d, p := <-deleted, <-posted; d != 204 || p != 201 {
			t.Fatalf("last record DELETE and replacement POST returned %d and %d", d, p)
		}
		expectRecord(t, first, admin, "GET", path, "", 404, contract.CodeNotFound)
		var used int64
		if err := db.QueryRow("SELECT bytes FROM sha_assistant_private_usage WHERE org_id=3 AND owner_sub='user:3'").Scan(&used); err != nil || used != 85 {
			t.Fatalf("expected a single private rule charge, got %d bytes: %v", used, err)
		}
	})
	t.Run("shared server cap with repeatable read default", func(t *testing.T) {
		if _, err := db.Exec("ALTER ROLE assistant IN DATABASE postgres SET default_transaction_isolation TO 'repeatable read'"); err != nil {
			t.Fatal(err)
		}
		defer func() {
			if _, err := db.Exec("ALTER ROLE assistant IN DATABASE postgres RESET default_transaction_isolation"); err != nil {
				t.Error(err)
			}
		}()
		writer := f.open(t)
		defer writer.Dispose()
		var isolation string
		if err := writer.records.db.QueryRow("SHOW transaction_isolation").Scan(&isolation); err != nil || isolation != "repeatable read" {
			t.Fatalf("fresh connection isolation %q: %v", isolation, err)
		}
		body := serverBody(t, "https://units.invalid/units", "org", 0, []any{}, []string{}, true)
		for range maxServersPerScope - 1 {
			expectRecord(t, writer, admin, "POST", serverPath, body, 201, "")
		}
		// force both transactions to start before either can count the remaining slots
		tx, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if _, err := tx.Exec("SELECT pg_advisory_xact_lock($1)", admin.org); err != nil {
			t.Fatal(err)
		}
		statuses := make(chan int, 2)
		for range 2 {
			go func() { status, _ := admin.call(t, writer, "POST", serverPath, body); statuses <- status }()
		}
		waitForLocks(t, 2)
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		got := []int{<-statuses, <-statuses}
		slices.Sort(got)
		if !slices.Equal(got, []int{201, 413}) {
			t.Fatalf("last shared server slot: %v", got)
		}
		if n := len(expectRecord(t, first, admin, "GET", serverPath+"?scope=org", "", 200, "")["items"].([]any)); n != maxServersPerScope {
			t.Fatalf("got %d shared servers, want %d", n, maxServersPerScope)
		}
	})
}

func TestPostgresTrust(t *testing.T) {
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	address := databaseAddress{"127.0.0.1", 5432, "assistant", "assistant"}
	p := postgresRecords{Storage: address}
	connect := func(p *postgresRecords) error {
		cfg, err := p.tlsConfig()
		if err != nil {
			return err
		}
		conn, err := tls.Dial("tcp", server.Listener.Addr().String(), cfg)
		if err != nil {
			return err
		}
		return conn.Close()
	}
	if connect(&p) == nil {
		t.Fatal("system roots accepted private fixture")
	}
	p.CA = string(ca)
	if err := connect(&p); err != nil {
		t.Fatal(err)
	}
	p.Storage.Host = "wrong.example.org"
	if connect(&p) == nil {
		t.Fatal("accepted wrong server name")
	}
	p.CA = "invalid"
	if _, err := p.tlsConfig(); err == nil {
		t.Fatal("accepted invalid PEM")
	}
	file := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(file, ca, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GF_PLUGIN_POSTGRES_CA_FILE", file)
	t.Setenv("GF_PLUGIN_POSTGRES", string(jsonBytes(t, address)))
	if err := connect(operatorPostgres()); err != nil {
		t.Fatal(err)
	}
}
