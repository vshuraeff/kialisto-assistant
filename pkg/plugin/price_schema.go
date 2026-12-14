package plugin

import (
	"context"
	"database/sql"
	"strings"
)

const (
	priceOverrideTableName = "sha_assistant_price_override"
	priceSnapshotTableName = "sha_assistant_price_snapshot"
	priceSnapshotColumns   = "installation_id,day_ms,payload"
)

var priceTablesV5 = [...]struct{ name, columns, definition string }{
	{"sha_assistant_price_catalog", "installation_id,fetched_ms,expires_ms,etag,modified,payload", `installation_id TEXT NOT NULL PRIMARY KEY,
 fetched_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, etag TEXT NOT NULL, modified TEXT NOT NULL, payload TEXT NOT NULL`},
	{priceOverrideTableName, "org_id,provider,model,rates", `org_id INTEGER NOT NULL,
 provider TEXT NOT NULL, model TEXT NOT NULL, rates TEXT NOT NULL, PRIMARY KEY(org_id,provider,model)`},
	{"sha_assistant_price_settings", "org_id,enabled", `org_id INTEGER NOT NULL PRIMARY KEY,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1))`},
}

func createPriceSchemaV5(ctx context.Context, tx *sql.Tx, postgres bool) error {
	for _, table := range priceTablesV5 {
		stmt := "CREATE TABLE " + table.name + " (" + table.definition + ")"
		if postgres {
			stmt = strings.ReplaceAll(stmt, " INTEGER", " BIGINT")
		} else {
			stmt += " STRICT"
		}
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}

func upgradePriceSchemaV6(ctx context.Context, tx *sql.Tx, postgres bool) error {
	if _, err := tx.ExecContext(ctx, "ALTER TABLE sha_assistant_price_override ADD COLUMN applies_from TEXT NOT NULL DEFAULT '1970-01-01'"); err != nil {
		return err
	}
	stmt := `CREATE TABLE sha_assistant_price_snapshot (
 installation_id TEXT NOT NULL, day_ms INTEGER NOT NULL CHECK(day_ms % 86400000 = 0),
 payload TEXT NOT NULL, PRIMARY KEY(installation_id,day_ms))`
	if postgres {
		stmt = strings.ReplaceAll(stmt, " INTEGER", " BIGINT")
	} else {
		stmt += " STRICT"
	}
	if _, err := tx.ExecContext(ctx, stmt); err != nil {
		return err
	}
	return seedPriceSnapshot(ctx, tx)
}

func seedPriceSnapshot(ctx context.Context, tx *sql.Tx) error {
	// normalize the remainder so negative timestamps also floor to UTC midnight.
	_, err := tx.ExecContext(ctx, `INSERT INTO sha_assistant_price_snapshot (installation_id,day_ms,payload)
 SELECT installation_id, fetched_ms - ((fetched_ms % 86400000 + 86400000) % 86400000), payload
 FROM sha_assistant_price_catalog`)
	return err
}
