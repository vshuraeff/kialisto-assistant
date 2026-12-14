package plugin

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func dropTestSchemaAfterV6(t *testing.T, db *sql.DB) {
	t.Helper()
	dropTestDigestTable(t, db)
	for _, table := range billingTables {
		if _, err := db.Exec("DROP TABLE " + table.name); err != nil {
			t.Fatal(err)
		}
	}
}

func dropTestSchemaAfterV4(t *testing.T, db *sql.DB) {
	t.Helper()
	dropTestSchemaAfterV6(t, db)
	if _, err := db.Exec("DROP TABLE sha_assistant_price_snapshot"); err != nil {
		t.Fatal(err)
	}
	for _, table := range priceTablesV5 {
		if _, err := db.Exec("DROP TABLE " + table.name); err != nil {
			t.Fatal(err)
		}
	}
}

func dropTestSchemaAfterV5(t *testing.T, db *sql.DB) {
	t.Helper()
	dropTestSchemaAfterV6(t, db)
	if _, err := db.Exec(`DROP TABLE sha_assistant_price_snapshot;
		ALTER TABLE sha_assistant_price_override DROP COLUMN applies_from`); err != nil {
		t.Fatal(err)
	}
}

func checkPriceSnapshot(t *testing.T, db *sql.DB, id string, wantDay int64, wantPayload string) {
	t.Helper()
	var count int
	var day int64
	var payload string
	if err := db.QueryRow(`SELECT count(*),min(day_ms),min(payload)
		FROM sha_assistant_price_snapshot WHERE installation_id=$1`, id).Scan(&count, &day, &payload); err != nil {
		t.Fatal(err)
	}
	if count != 1 || day != wantDay || payload != wantPayload {
		t.Fatalf("snapshot rows=%d day=%d want day=%d, payload match=%t", count, day, wantDay, payload == wantPayload)
	}
}

func checkPriceOverrideDate(t *testing.T, db *sql.DB, wantDate string) {
	t.Helper()
	var rates, date string
	if err := db.QueryRow(`SELECT rates,applies_from FROM sha_assistant_price_override
		WHERE org_id=1 AND provider='openai' AND model='model'`).Scan(&rates, &date); err != nil {
		t.Fatal(err)
	}
	if rates != `{"input":"1"}` || date != wantDate {
		t.Fatalf("override rates or date changed, got date %q want %q", date, wantDate)
	}
}

func TestPriceSchemaUpgradeV4AndCleanup(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "records", "records.db")
	db, err := (sqliteRecords{path: path}).open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var id string
	if err := db.QueryRow("SELECT id FROM sha_assistant_installation").Scan(&id); err != nil {
		t.Fatal(err)
	}
	dropTestSchemaAfterV4(t, db)
	if _, err := db.Exec(`PRAGMA user_version=4;
		INSERT INTO sha_assistant_usage_gap VALUES (17,100,200);
		CREATE TABLE sha_assistant_price_settings (conflict INTEGER)`); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(ctx, db); err == nil {
		t.Fatal("accepted a conflicting price table")
	}
	if sqliteInt(t, db, "PRAGMA user_version") != 4 ||
		sqliteInt(t, db, "SELECT count(*) FROM sqlite_schema WHERE name IN ('sha_assistant_price_catalog','sha_assistant_price_override')") != 0 ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_gap WHERE org_id=17") != 1 {
		t.Fatal("failed migration changed the v4 database")
	}
	if _, err := db.Exec("DROP TABLE sha_assistant_price_settings"); err != nil {
		t.Fatal(err)
	}
	openConcurrently(t, path)
	if sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_gap WHERE org_id=17") != 1 ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_price_settings") != 0 {
		t.Fatal("upgrade changed usage or stored a default setting")
	}
	if _, err := db.Exec("INSERT INTO sha_assistant_price_settings VALUES (17,2)"); err == nil {
		t.Fatal("accepted invalid catalog setting")
	}
	if err := CleanupStorage(ctx, path, id, 4); err == nil {
		t.Fatal("cleanup accepted the pre-upgrade version")
	}
	if err := CleanupStorage(ctx, path, id, recordsSchemaVersion); err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, db, "PRAGMA user_version") != 0 || sqliteInt(t, db, "PRAGMA application_id") != 0 ||
		sqliteInt(t, db, "SELECT count(*) FROM sqlite_schema") != 0 {
		t.Fatal("cleanup left schema objects or version metadata")
	}
}

func TestPriceSchemaUpgradeV5(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "records", "records.db")
	db, err := (sqliteRecords{path: path}).open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var id string
	if err := db.QueryRow("SELECT id FROM sha_assistant_installation").Scan(&id); err != nil {
		t.Fatal(err)
	}
	dropTestSchemaAfterV5(t, db)
	if _, err := db.Exec(`PRAGMA user_version=5;
		INSERT INTO sha_assistant_price_override VALUES (1,'openai','model','{"input":"1"}');
		CREATE TABLE sha_assistant_price_snapshot (conflict INTEGER)`); err != nil {
		t.Fatal(err)
	}
	const payload = `{ "data": [] }`
	if _, err := db.Exec("INSERT INTO sha_assistant_price_catalog VALUES (?, -1, 0, '', '', ?)", id, payload); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(ctx, db); err == nil {
		t.Fatal("accepted a conflicting snapshot table")
	}
	if sqliteInt(t, db, "PRAGMA user_version") != 5 ||
		sqliteInt(t, db, "SELECT count(*) FROM pragma_table_info('sha_assistant_price_override') WHERE name='applies_from'") != 0 {
		t.Fatal("failed migration changed the v5 version or override schema")
	}
	if _, err := db.Exec("DROP TABLE sha_assistant_price_snapshot"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := migrateRecords(ctx, db); err != nil {
			t.Fatal(err)
		}
	}
	if sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion {
		t.Fatal("v5 upgrade left the old version")
	}
	checkPriceSnapshot(t, db, id, -86400000, payload)
	checkPriceOverrideDate(t, db, "1970-01-01")

	dropTestSchemaAfterV6(t, db)
	if _, err := db.Exec("PRAGMA user_version=6"); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(ctx, db); err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_billing_cost") != 0 {
		t.Fatal("v6 upgrade did not initialize billing")
	}
	checkPriceSnapshot(t, db, id, -86400000, payload)
	checkPriceOverrideDate(t, db, "1970-01-01")
	if _, err := db.Exec("INSERT INTO sha_assistant_price_snapshot VALUES (?, 1, '')", id); err == nil {
		t.Fatal("accepted a snapshot outside UTC midnight")
	}
}
