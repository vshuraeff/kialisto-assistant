package plugin

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestStoredRandomNonces_G407(t *testing.T) {
	var key [32]byte
	rand.Read(key[:])
	block, err := aes.NewCipher(key[:])
	if err != nil {
		t.Fatal(err)
	}
	box, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		t.Fatal(err)
	}
	binding := []byte("fixture")
	if manual, err := cipher.NewGCM(block); err == nil {
		if _, err := sealWithRandomNonce(manual, nil, binding); err != errHeaderKeyFile {
			t.Fatal("accepted a cipher that requires a caller-supplied nonce")
		}
	}
	for _, value := range [][]byte{nil, []byte("header")} {
		first, err := sealWithRandomNonce(box, value, binding)
		if err != nil {
			t.Fatal(err)
		}
		second, err := sealWithRandomNonce(box, value, binding)
		if err != nil {
			t.Fatal(err)
		}
		if len(first) != len(value)+28 || len(second) != len(first) {
			t.Fatal("expected a 12-byte nonce and a 16-byte tag")
		}
		if bytes.Equal(first[:12], second[:12]) || bytes.Equal(first[12:], second[12:]) {
			t.Fatal("repeated nonce or ciphertext")
		}
		for _, sealed := range [][]byte{first, second} {
			if got, err := box.Open(nil, nil, sealed, binding); err != nil || !bytes.Equal(got, value) {
				t.Fatal("stored value does not match the existing read format")
			}
		}
	}
}

func TestMCPMissingKeyRepairAndRestore(t *testing.T) {
	up := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	edit := func(version int, value any) string {
		h := map[string]any{"name": "X-Units-Access"}
		if value != nil {
			h["value"] = value
		}
		return serverBody(t, up.url, "user", version, []any{h}, []string{}, true)
	}
	id := expectRecord(t, f.app, c, "POST", serverPath, edit(0, up.header), 201, "")["id"].(string)
	path := serverPath + "/" + id
	keyPath := f.path + ".key"
	backup := keyPath + ".backup"
	if err := os.Rename(keyPath, backup); err != nil {
		t.Fatal(err)
	}
	check := func(app *App, want bool) {
		t.Helper()
		row := expectRecord(t, app, c, "GET", path, "", 200, "")
		h := row["headers"].([]any)[0].(map[string]any)
		if h["isSet"] != want || len(h) != 2 {
			t.Fatal("incorrect credential presence")
		}
	}
	check(f.app, false)
	row := expectRecord(t, f.app, c, "PUT", path, edit(1, nil), 200, "")
	before := up.requests.Load()
	out := expectRecord(t, f.app, c, "GET", "/v1/mcp/tools", "", 200, "")
	p := out["failures"].([]any)[0].(map[string]any)["error"].(map[string]any)
	if p["message"] != errHeaderValues.Message || len(out["items"].([]any)) != 0 {
		t.Fatal("no re-entry diagnostic")
	}
	expectRecord(t, f.app, c, "POST", "/v1/mcp/call", unitsCall(t, c, row, "describe_units", "", true), 503, contract.CodeNotConfigured)
	if _, err := os.Stat(keyPath); !os.IsNotExist(err) || up.requests.Load() != before {
		t.Fatal("missing key triggered creation or network")
	}
	var wrong [32]byte
	rand.Read(wrong[:])
	if err := os.WriteFile(keyPath, wrong[:], 0600); err != nil {
		t.Fatal(err)
	}
	check(f.app, false)
	expectRecord(t, f.app, c, "POST", "/v1/mcp/call", unitsCall(t, c, row, "describe_units", "", true), 503, contract.CodeNotConfigured)
	if up.requests.Load() != before {
		t.Fatal("sent a request with undecryptable headers")
	}
	if err := os.Rename(backup, keyPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(keyPath, 0660); err != nil {
		t.Fatal(err)
	}
	reopened := f.open(t)
	defer reopened.Dispose()
	check(reopened, true)
	expectRecord(t, reopened, c, "POST", "/v1/mcp/call", unitsCall(t, c, row, "describe_units", "", true), 200, "")
	restoreDir := filepath.Join(t.TempDir(), "restore")
	if err := os.Mkdir(restoreDir, 0700); err != nil {
		t.Fatal(err)
	}
	snapshot := filepath.Join(restoreDir, "restored.db")
	file, err := os.OpenFile(snapshot, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := reopened.records.db.Exec("VACUUM INTO ?", snapshot); err != nil {
		t.Fatal(err)
	}
	syntheticKey, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(snapshot+".key", syntheticKey, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GF_PLUGIN_DATABASE_PATH", snapshot)
	restored := f.open(t)
	defer restored.Dispose()
	check(restored, true)
	expectRecord(t, restored, c, "POST", "/v1/mcp/call", unitsCall(t, c, row, "describe_units", "", true), 200, "")
	if err := os.Chmod(keyPath, 0604); err != nil {
		t.Fatal(err)
	}
	check(reopened, false)
	checkKeyProblem := func() {
		t.Helper()
		res := expectRecord(t, reopened, c, "GET", "/v1/mcp/tools", "", 200, "")
		if res["failures"].([]any)[0].(map[string]any)["error"].(map[string]any)["message"] != errHeaderKeyFile.Message {
			t.Fatal("operator key diagnostic missing")
		}
		write := expectRecord(t, reopened, c, "PUT", path, edit(2, up.header), 503, contract.CodeNotConfigured)
		if write["error"].(map[string]any)["message"] != errHeaderKeyFile.Message {
			t.Fatal("credential edit did not report the key file problem")
		}
	}
	checkKeyProblem()
	if err := os.Chmod(keyPath, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(keyPath, 8); err != nil {
		t.Fatal(err)
	}
	checkKeyProblem()
	if info, err := os.Stat(keyPath); err != nil || info.Size() != 8 {
		t.Fatal("bad key file was overwritten")
	}
	recordWarnings.Lock()
	_, invalidLogged := recordWarnings.next["mcp_key/invalid_file"]
	_, permissionsLogged := recordWarnings.next["mcp_key/permission"]
	recordWarnings.Unlock()
	if !invalidLogged || !permissionsLogged {
		t.Fatal("fixed key-file diagnostic classes were missing")
	}
	if err := os.Remove(keyPath); err != nil {
		t.Fatal(err)
	}
	expectRecord(t, f.app, c, "PUT", path, edit(2, up.header), 200, "")
	check(f.app, true)
}

func TestMCPKeyPublicationAndBinding(t *testing.T) {
	f := newRecordFixture(t)
	const count = 8
	type result struct {
		value []byte
		err   error
	}
	done := make(chan result, count)
	id := "sample-units"
	origin := "https://units.invalid:443"
	name := "X-Units-Access"
	binding := f.app.records.headerBinding(id, origin, name)
	for range count {
		go func() {
			box, err := f.app.records.headerCipher(true)
			if err != nil {
				done <- result{err: err}
				return
			}
			done <- result{value: box.Seal(nil, nil, []byte("sample"), binding)}
		}()
	}
	for range count {
		got := <-done
		box, err := f.app.records.headerCipher(false)
		if got.err != nil || err != nil {
			t.Fatal("atomic key publication failed")
		}
		value, err := box.Open(nil, nil, got.value, binding)
		if err != nil || !bytes.Equal(value, []byte("sample")) {
			t.Fatal("simultaneous writers used different keys")
		}
		for _, altered := range [][]byte{f.app.records.headerBinding("second", origin, name), f.app.records.headerBinding(id, "https://units.invalid:8443", name), f.app.records.headerBinding(id, origin, "X-Second"), (&recordStore{installation: "new"}).headerBinding(id, origin, name)} {
			if _, err := box.Open(nil, nil, got.value, altered); err == nil {
				t.Fatal("credential lost its associated-data binding")
			}
		}
	}
	if files, err := filepath.Glob(filepath.Join(filepath.Dir(f.path), ".mcp-key-*")); err != nil || len(files) != 0 {
		t.Fatal("temporary keys remained")
	}
}

// Put populated records back under the old names and global primary key.
// Versions 1 and 2 had the same columns, but v1 had no MCP registrations.
func legacyRecordLayout(t *testing.T, db *sql.DB, version int) {
	t.Helper()
	for _, table := range usageTables {
		if _, err := db.Exec("DROP TABLE " + table.name); err != nil {
			t.Fatal(err)
		}
	}
	dropTestSchemaAfterV4(t, db)
	for _, table := range slices.Concat(recordTables, []recordTable{serverTable}) {
		if version == 1 && table.name == serverTable.name {
			if _, err := db.Exec("DROP TABLE sha_assistant_mcp_servers"); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if _, err := db.Exec("CREATE TABLE " + table.name + ` (
			id TEXT PRIMARY KEY, org_id INTEGER NOT NULL, scope TEXT NOT NULL, owner_sub TEXT NOT NULL,
			version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ` +
			table.definition + ") STRICT; INSERT INTO " + table.name + " SELECT * FROM " + table.sqlName() + "; DROP TABLE " + table.sqlName()); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(fmt.Sprintf(`ALTER TABLE sha_assistant_private_usage RENAME TO private_usage;
		ALTER TABLE sha_assistant_installation RENAME TO installation;
		CREATE UNIQUE INDEX skill_command ON skills(org_id,scope,owner_sub,name);
		CREATE TRIGGER conversations_usage_delete AFTER DELETE ON conversations WHEN OLD.scope='user' BEGIN
			UPDATE private_usage SET conversations=conversations-1 WHERE org_id=OLD.org_id AND owner_sub=OLD.owner_sub;
		END;
		PRAGMA user_version=%d`, version)); err != nil {
		t.Fatal(err)
	}
}

func TestMCPUpgradePreservesRecordsAndQuotas(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	rule := expectRecord(t, f.app, c, "POST", "/v1/rules", testRule, 201, "")
	db := f.app.records.db
	legacyRecordLayout(t, db, 1)
	var installation string
	if err := db.QueryRow("SELECT id FROM installation").Scan(&installation); err != nil {
		t.Fatal(err)
	}
	// Force a failure after the copy, before the schema version advances.
	if _, err := db.Exec("CREATE INDEX sha_assistant_skill_command ON private_usage(bytes)"); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(t.Context(), db); err == nil {
		t.Fatal("expected migration failure")
	}
	if sqliteInt(t, db, "PRAGMA user_version") != 1 || sqliteInt(t, db, "SELECT count(*) FROM sqlite_schema WHERE name='sha_assistant_mcp_servers'") != 0 || sqliteInt(t, db, "SELECT count(*) FROM rules") != 1 {
		t.Fatal("failed v3 migration changed the v1 store")
	}
	if _, err := db.Exec("DROP INDEX sha_assistant_skill_command"); err != nil {
		t.Fatal(err)
	}
	f.app.Dispose()
	app := f.open(t)
	defer app.Dispose()
	if app.records.installation != installation || sqliteInt(t, app.records.db, "PRAGMA user_version") != recordsSchemaVersion {
		t.Fatal("migration did not preserve installation")
	}
	expectRecord(t, app, c, "GET", "/v1/rules/"+rule["id"].(string), "", 200, "")
	body := serverBody(t, "https://units.invalid/units", "user", 0, []any{}, []string{}, true)
	for range maxServersPerScope {
		expectRecord(t, app, c, "POST", serverPath, body, 201, "")
	}
	expectRecord(t, app, c, "POST", serverPath, body, 413, contract.CodePayloadTooLarge)
	list := expectRecord(t, app, c, "GET", serverPath+"?scope=user", "", 200, "")["items"].([]any)
	if len(list) != maxServersPerScope {
		t.Fatal("server count changed on rejected insert")
	}
	target := serverPath + "/" + list[0].(map[string]any)["id"].(string)
	expectRecord(t, app, c, "DELETE", target+"?version=1", "", 204, "")
	expectRecord(t, app, c, "POST", serverPath, body, 201, "")
}

func TestMCPServerReplacementAndBounds(t *testing.T) {
	up := newUnitsFixture(t)
	second := newUnitsFixture(t)
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	create := serverBody(t, up.url, "user", 0, []any{}, []string{}, true)
	id := expectRecord(t, f.app, c, "POST", serverPath, create, 201, "")["id"].(string)
	path := serverPath + "/" + id
	bad := serverBody(t, up.url, "", 1, []any{map[string]any{"name": "X-Grafana-Id"}}, []string{}, true)
	expectRecord(t, f.app, c, "PUT", path, bad, 400, contract.CodeInvalidRequest)
	var fields map[string]any
	if err := json.Unmarshal([]byte(create), &fields); err != nil {
		t.Fatal(err)
	}
	delete(fields, "autoApprovedTools")
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	expectRecord(t, f.app, c, "POST", serverPath, string(raw), 400, contract.CodeInvalidRequest)
	update := serverBody(t, second.url, "", 1, []any{map[string]any{"name": "X-Units-Access", "value": second.header}}, []string{"describe_units"}, true)
	row := expectRecord(t, f.app, c, "PUT", path, update, 200, "")
	if row["headers"].([]any)[0].(map[string]any)["isSet"] != true || len(row["autoApprovedTools"].([]any)) != 0 {
		t.Fatal("new origin did not retain newly supplied values and clear exceptions")
	}
}
