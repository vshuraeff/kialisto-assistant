package plugin

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

func storageTables(version int) []string {
	names := []string{"sha_assistant_private_usage", "sha_assistant_installation"}
	for _, t := range allRecordTables() {
		names = append(names, t.sqlName())
	}
	if version >= 4 {
		for _, t := range usageTables {
			names = append(names, t.name)
		}
	}
	if version >= 5 {
		for _, t := range priceTablesV5 {
			names = append(names, t.name)
		}
	}
	if version >= 6 {
		names = append(names, priceSnapshotTableName)
	}
	if version >= 7 {
		for _, t := range billingTables {
			names = append(names, t.name)
		}
	}
	if version >= 8 {
		names = append(names, chatDigestTableName)
	}
	return names
}

func supportedStoredSchemaVersion(version int) bool {
	return version >= 3 && version <= recordsSchemaVersion
}

func existingSQLite(path string, readonly bool) (*sql.DB, error) {
	if !filepath.IsAbs(path) {
		return nil, os.ErrInvalid
	}
	u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw&_txlock=immediate"}
	if readonly {
		// An immutable snapshot avoids creating SQLite journal/SHM sidecars.
		for _, suffix := range []string{"-wal", "-journal"} {
			info, err := os.Stat(path + suffix)
			if !errors.Is(err, os.ErrNotExist) && (err != nil || info.Size() != 0) {
				return nil, errSchema
			}
		}
		u.RawQuery = "mode=ro&immutable=1"
	}
	return sql.Open("sqlite", u.String())
}

func sqliteInstallation(ctx context.Context, tx *sql.Tx, expected int) (string, error) {
	var id string
	var count, app, version int
	if err := tx.QueryRowContext(ctx, "SELECT count(*),min(id),(SELECT application_id FROM pragma_application_id),(SELECT user_version FROM pragma_user_version) FROM sha_assistant_installation").Scan(&count, &id, &app, &version); err != nil {
		return "", err
	}
	if count != 1 || uuid.Validate(id) != nil || app != recordsAppID || version != expected || !supportedStoredSchemaVersion(version) {
		return "", errSchema
	}
	return id, nil
}

// ImportStorage copies an offline v3 through v8 snapshot into an uninitialized PostgreSQL database.
func ImportStorage(ctx context.Context, path string) (string, error) {
	src, err := existingSQLite(path, true)
	if err != nil {
		return "", err
	}
	defer src.Close()
	snapshot, err := src.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer snapshot.Rollback()
	var version int
	if err := snapshot.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return "", err
	}
	id, err := sqliteInstallation(ctx, snapshot, version)
	if err != nil {
		return "", err
	}
	var integrity string
	if err = snapshot.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&integrity); err != nil || integrity != "ok" {
		return "", errSchema
	}
	p := operatorPostgres()
	db, err := p.connect()
	if err != nil {
		return "", err
	}
	defer db.Close()
	tx, err := p.schema(ctx, db, id)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	for _, t := range allRecordTables() {
		if version >= 9 && t.name == conversationTable.name {
			t.columns += ",archived_ms"
		}
		if err = copyStorage(ctx, snapshot, tx, t.sqlName(), "id,org_id,scope,owner_sub,version,created_at,updated_at,"+t.columns, true); err != nil {
			return "", err
		}
	}
	if err = copyStorage(ctx, snapshot, tx, "sha_assistant_private_usage", "org_id,owner_sub,conversations,bytes", false); err != nil {
		return "", err
	}
	if version >= 4 {
		for _, t := range usageTables {
			if err = copyStorage(ctx, snapshot, tx, t.name, t.columns, false); err != nil {
				return "", err
			}
		}
	}
	if version >= 5 {
		for _, t := range priceTablesV5 {
			columns := t.columns
			if version >= 6 && t.name == priceOverrideTableName {
				columns += ",applies_from"
			}
			if err = copyStorage(ctx, snapshot, tx, t.name, columns, false); err != nil {
				return "", err
			}
		}
	}
	if version == 5 {
		if err := seedPriceSnapshot(ctx, tx); err != nil {
			return "", err
		}
	}
	if version >= 6 {
		if err := copyStorage(ctx, snapshot, tx, priceSnapshotTableName, priceSnapshotColumns, false); err != nil {
			return "", err
		}
	}
	if version >= 7 {
		for _, t := range billingTables {
			if err = copyStorage(ctx, snapshot, tx, t.name, t.columns, false); err != nil {
				return "", err
			}
		}
	}
	if version >= 8 {
		columns := chatDigestColumns
		if version >= 9 {
			columns += ",usage_id"
		}
		if err := copyStorage(ctx, snapshot, tx, chatDigestTableName, columns, false); err != nil {
			return "", err
		}
	}
	store := recordStore{recordDriver: p, installation: id}
	rows, err := tx.QueryContext(ctx, "SELECT "+recordMetaColumns+","+serverTable.columns+" FROM sha_assistant_mcp_servers")
	if err != nil {
		return "", err
	}
	defer rows.Close()
	for rows.Next() {
		server, err := store.readServer(rows)
		if err != nil || server.credentialProblem != nil {
			return "", errHeaderValues
		}
	}
	if err = rows.Err(); err != nil {
		return "", err
	}
	return id, tx.Commit()
}

func copyStorage(ctx context.Context, src, dst *sql.Tx, table, columns string, enabledAsBool bool) error {
	rows, err := src.QueryContext(ctx, "SELECT "+columns+" FROM "+table)
	if err != nil {
		return err
	}
	defer rows.Close()
	names := strings.Split(columns, ",")
	values := make([]any, len(names))
	pointers := make([]any, len(names))
	params := make([]string, len(names))
	for i := range names {
		pointers[i] = &values[i]
		params[i] = "$" + strconv.Itoa(i+1)
	}
	insert := "INSERT INTO " + table + " (" + columns + ") VALUES (" + strings.Join(params, ",") + ")"
	var copied, actual int64
	for rows.Next() {
		if err := rows.Scan(pointers...); err != nil {
			return err
		}
		for i, name := range names {
			if enabledAsBool && name == "enabled" {
				v, ok := values[i].(int64)
				if !ok || v < 0 || v > 1 {
					return errSchema
				}
				values[i] = v == 1
			}
		}
		if _, err := dst.ExecContext(ctx, insert, values...); err != nil {
			return err
		}
		copied++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := dst.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&actual); err != nil || actual != copied {
		return errSchema
	}
	return nil
}

// CleanupStorage removes one installation's fixed schema, across all organizations.
// A nonempty SQLite path explicitly selects the local file.
func CleanupStorage(ctx context.Context, path, id string, version int) error {
	if uuid.Validate(id) != nil || !supportedStoredSchemaVersion(version) {
		return errSchema
	}
	var db *sql.DB
	var err error
	if path != "" {
		db, err = existingSQLite(path, false)
	} else {
		db, err = operatorPostgres().connect()
	}
	if err != nil {
		return err
	}
	defer db.Close()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var actual string
	if path != "" {
		actual, err = sqliteInstallation(ctx, tx, version)
	} else {
		if err = schemaLock(ctx, tx); err != nil {
			return err
		}
		var count, v int
		err = tx.QueryRowContext(ctx, "SELECT count(*),min(id),min(version) FROM sha_assistant_installation").Scan(&count, &actual, &v)
		if count != 1 || v != version {
			return errSchema
		}
	}
	if err != nil || actual != id {
		return errSchema
	}
	for _, name := range storageTables(version) {
		if _, err = tx.ExecContext(ctx, "DROP TABLE "+name); err != nil {
			return err
		}
	}
	if path != "" {
		if _, err = tx.ExecContext(ctx, "PRAGMA user_version=0; PRAGMA application_id=0"); err != nil {
			return err
		}
	}
	return tx.Commit()
}
