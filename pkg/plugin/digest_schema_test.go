package plugin

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

func dropTestDigestTable(t *testing.T, db *sql.DB) {
	t.Helper()
	if _, err := db.Exec("DROP TABLE sha_assistant_chat_digest; DROP INDEX sha_assistant_archive_expiry; ALTER TABLE sha_assistant_conversations DROP COLUMN archived_ms"); err != nil {
		t.Fatal(err)
	}
}

func TestDigestSchemaUpgradeV6AndCleanup(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "records", "records.db")
	db, err := (sqliteRecords{path: path}).open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var installation string
	if err := db.QueryRow("SELECT id FROM sha_assistant_installation").Scan(&installation); err != nil {
		t.Fatal(err)
	}
	dropTestSchemaAfterV6(t, db)
	if _, err := db.Exec(`PRAGMA user_version=6;
		CREATE INDEX sha_assistant_chat_digest_history ON sha_assistant_conversations(org_id)`); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(ctx, db); err == nil {
		t.Fatal("accepted conflicting digest index")
	}
	if sqliteInt(t, db, "PRAGMA user_version") != 6 ||
		sqliteInt(t, db, "SELECT count(*) FROM sqlite_schema WHERE name='sha_assistant_chat_digest'") != 0 {
		t.Fatal("failed digest migration left schema changes")
	}
	if _, err := db.Exec("DROP INDEX sha_assistant_chat_digest_history"); err != nil {
		t.Fatal(err)
	}
	openConcurrently(t, path)
	if sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion ||
		sqliteInt(t, db, "SELECT strict FROM pragma_table_list('sha_assistant_chat_digest')") != 1 ||
		sqliteInt(t, db, "SELECT count(*) FROM pragma_index_list('sha_assistant_chat_digest') WHERE name='sha_assistant_chat_digest_history'") != 1 {
		t.Fatal("digest upgrade left the version, strict table or history index incorrect")
	}
	testDigestRetention(t, db, false)
	if err := CleanupStorage(ctx, path, installation, recordsSchemaVersion); err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, db, "PRAGMA user_version") != 0 || sqliteInt(t, db, "SELECT count(*) FROM sqlite_schema") != 0 {
		t.Fatal("cleanup left version metadata or schema objects")
	}
}

func TestDigestSchemaUpgradeV7(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "records", "records.db")
	db, err := (sqliteRecords{path: path}).open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	dropTestDigestTable(t, db)
	if _, err := db.Exec(`PRAGMA user_version=7;
		INSERT INTO sha_assistant_billing_sync VALUES (42,'anthropic','scope',1,2,3,4,'ready')`); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(ctx, db); err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, db, "SELECT refreshed_ms FROM sha_assistant_billing_sync WHERE org_id=42") != 4 ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_chat_digest") != 0 ||
		sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion {
		t.Fatal("v7 upgrade lost billing or failed to create an empty digest table")
	}
}

func testDigestRetention(t *testing.T, db *sql.DB, postgres bool) {
	t.Helper()
	const org = int64(2147483648)
	const cutoffMS = int64(1766100239123)
	if _, err := db.Exec(`INSERT INTO sha_assistant_chat_digest (`+chatDigestColumns+`) VALUES
		($1, 'user:1', 'digest-retention', $2, 'First', '', 'openai', 'model'),
		($1, 'user:2', 'digest-retention', $3, 'Second', 'Done', 'openai', 'model'),
		($4, 'user:1', 'digest-retention', $2, 'Third', 'Done', 'openai', 'model')`,
		org, cutoffMS-1, cutoffMS, org+1); err != nil {
		t.Fatal(err)
	}
	if err := rollupUsage(t.Context(), db, postgres, org, time.UnixMilli(cutoffMS)); err != nil {
		t.Fatal(err)
	}
	var total, atCutoff, otherOrg int
	if err := db.QueryRow(`SELECT count(*),
		count(*) FILTER (WHERE org_id=$1 AND deleted_ms=$2),
		count(*) FILTER (WHERE org_id=$3 AND deleted_ms<$2)
		FROM sha_assistant_chat_digest WHERE conversation_id='digest-retention'`,
		org, cutoffMS, org+1).Scan(&total, &atCutoff, &otherOrg); err != nil {
		t.Fatal(err)
	}
	if total != 3 || atCutoff != 1 || otherOrg != 1 {
		t.Fatalf("digest retention left total=%d, at cutoff=%d, other org=%d", total, atCutoff, otherOrg)
	}
}

func TestArchiveUpgradeV8(t *testing.T) {
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "member", "Viewer")
	const label = "cafecafe-0000-4000-8000-000000000005"
	path := saveDigestChat(t, f.app, owner, label)
	db := f.app.records.db
	if _, err := db.Exec(`DROP INDEX sha_assistant_archive_expiry;
		ALTER TABLE sha_assistant_conversations DROP COLUMN archived_ms;
		ALTER TABLE sha_assistant_chat_digest DROP COLUMN usage_id;
		PRAGMA user_version=8;
		INSERT INTO sha_assistant_chat_digest VALUES(1,'user:1','` + label + `',1,'Old title','Summary','openai','model')`); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	items := getDeleted(t, f.app, owner, "").Items
	if len(items) != 1 || items[0].HasContent || items[0].Title != "Old title" || items[0].Digest != "Summary" || items[0].Model != "model" {
		t.Fatalf("migration changed legacy summary: %+v", items)
	}
	expectRecord(t, f.app, owner, "DELETE", path+"?version=1", "", 204, "")
	items = getDeleted(t, f.app, owner, "").Items
	if len(items) != 2 || !items[0].HasContent || items[1].HasContent {
		t.Fatal("reused usage label replaced an existing archive")
	}
	expectRecord(t, f.app, owner, "DELETE", "/v1/deleted-chats/"+label+"?deletedMs=1", "", 204, "")
	if items = getDeleted(t, f.app, owner, "").Items; len(items) != 1 || !items[0].HasContent {
		t.Fatal("deleting a legacy summary affected another archive")
	}
}
