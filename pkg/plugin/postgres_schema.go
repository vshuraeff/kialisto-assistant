package plugin

import (
	"context"
	"database/sql"
	"net/http"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func allRecordTables() []recordTable { return slices.Concat(recordTables, []recordTable{serverTable}) }

func schemaLock(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(1397244233,3)")
	return err
}

// Return an open transaction so a probe can roll back and an import can
// publish the schema and the full snapshot in a single commit.
func (p *postgresRecords) schema(ctx context.Context, db *sql.DB, sourceID string) (*sql.Tx, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, err
	}
	if err = p.prepareSchema(ctx, tx, sourceID); err != nil {
		tx.Rollback()
		return nil, err
	}
	return tx, nil
}

func (p *postgresRecords) prepareSchema(ctx context.Context, tx *sql.Tx, id string) error {
	if err := schemaLock(ctx, tx); err != nil {
		return err
	}
	var exists bool
	if err := tx.QueryRowContext(ctx, "SELECT to_regclass('public.sha_assistant_installation') IS NOT NULL").Scan(&exists); err != nil {
		return err
	}
	if exists {
		if id != "" {
			return errSchema
		}
		var version int
		var check []byte
		if err := tx.QueryRowContext(ctx, "SELECT id,version,key_check FROM sha_assistant_installation").Scan(&id, &version, &check); err != nil {
			return err
		}
		if !supportedStoredSchemaVersion(version) || uuid.Validate(id) != nil || len(check) != p.box.Overhead() {
			return errSchema
		}
		if _, err := p.box.Open(nil, nil, check, []byte(id)); err != nil {
			return errHeaderKeyFile
		}
		if version < recordsSchemaVersion {
			if err := migrateAccountingSchema(ctx, tx, version, true); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "UPDATE sha_assistant_installation SET version=$1", recordsSchemaVersion); err != nil {
				return err
			}
		}
		for _, name := range storageTables(recordsSchemaVersion) {
			var allowed bool
			if err := tx.QueryRowContext(ctx, "SELECT has_table_privilege($1::text,'SELECT') AND has_table_privilege($1::text,'INSERT') AND has_table_privilege($1::text,'UPDATE') AND has_table_privilege($1::text,'DELETE')", name).Scan(&allowed); err != nil || !allowed {
				return errSchema
			}
		}
		return nil
	}
	if id == "" {
		id = uuid.NewString()
	}
	if _, err := tx.ExecContext(ctx, `CREATE TABLE sha_assistant_installation (
 id TEXT PRIMARY KEY,version INTEGER NOT NULL,key_check BYTEA NOT NULL);
 CREATE UNIQUE INDEX sha_assistant_single_installation ON sha_assistant_installation ((true));
 CREATE TABLE sha_assistant_private_usage (
 org_id BIGINT NOT NULL,owner_sub TEXT NOT NULL,conversations BIGINT NOT NULL,bytes BIGINT NOT NULL,PRIMARY KEY(org_id,owner_sub))`); err != nil {
		return err
	}
	check, err := sealWithRandomNonce(p.box, nil, []byte(id))
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO sha_assistant_installation VALUES ($1,$2,$3)", id, recordsSchemaVersion, check); err != nil {
		return err
	}
	for _, t := range allRecordTables() {
		if err := t.create(ctx, tx, true); err != nil {
			return err
		}
	}
	if err := migrateAccountingSchema(ctx, tx, 0, true); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "CREATE UNIQUE INDEX sha_assistant_skill_command ON sha_assistant_skills (org_id,scope,owner_sub,name)")
	return err
}

// Private writes lock the owner's quota row. Shared inserts serialize the
// server count check per organization. Updates and deletes lock the record.
func lockOwner(ctx context.Context, tx *sql.Tx, c recordCaller, scope contract.Scope) error {
	if scope == contract.ScopeOrg {
		_, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", c.org)
		return err
	}
	// a concurrent last delete can remove the row while this statement waits
	var one int
	return tx.QueryRowContext(ctx, `INSERT INTO sha_assistant_private_usage VALUES ($1,$2,0,0)
		ON CONFLICT (org_id,owner_sub) DO UPDATE SET bytes=sha_assistant_private_usage.bytes
		RETURNING 1`, c.org, c.sub).Scan(&one)
}

func (t recordTable) chargeSQL() string {
	// Match SQLite's one-byte 0/1 and UTF-8 octet lengths.
	sum := "32"
	for _, col := range strings.Split("id,scope,owner_sub,"+t.columns, ",") {
		if col == "enabled" {
			sum += "+1"
		} else {
			sum += "+octet_length(" + col + ")"
		}
	}
	return sum
}

func (t recordTable) charge(ctx context.Context, tx *sql.Tx, c recordCaller, id string) (int64, error) {
	var size int64
	err := tx.QueryRowContext(ctx, "SELECT "+t.chargeSQL()+" FROM "+t.sqlName()+" WHERE org_id=$1 AND owner_sub=$2 AND scope='user' AND id=$3", c.org, c.sub, id).Scan(&size)
	return size, err
}

func (t recordTable) adjustUsage(ctx context.Context, tx *sql.Tx, c recordCaller, id, method string, before int64) error {
	var after, count int64
	if method != http.MethodDelete {
		var err error
		after, err = t.charge(ctx, tx, c, id)
		if err != nil {
			return err
		}
	}
	if t.name == "conversations" {
		if method == http.MethodPost {
			count = 1
		} else if method == http.MethodDelete {
			count = -1
		}
	}
	_, err := tx.ExecContext(ctx, "UPDATE sha_assistant_private_usage SET conversations=conversations+$3, bytes=bytes+$4 WHERE org_id=$1 AND owner_sub=$2", c.org, c.sub, count, after-before)
	if err == nil && method == http.MethodDelete {
		_, err = tx.ExecContext(ctx, "DELETE FROM sha_assistant_private_usage WHERE org_id=$1 AND owner_sub=$2 AND bytes=0", c.org, c.sub)
	}
	return err
}
