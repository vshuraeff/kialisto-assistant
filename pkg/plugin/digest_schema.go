package plugin

import (
	"context"
	"database/sql"
	"strings"
)

const (
	chatDigestTableName = "sha_assistant_chat_digest"
	chatDigestColumns   = "org_id,owner_sub,conversation_id,deleted_ms,title,digest,provider,model"
)

func createDigestSchema(ctx context.Context, tx *sql.Tx, postgres bool) error {
	stmt := `CREATE TABLE sha_assistant_chat_digest (
 org_id INTEGER NOT NULL, owner_sub TEXT NOT NULL, conversation_id TEXT NOT NULL,
 deleted_ms INTEGER NOT NULL, title TEXT NOT NULL, digest TEXT NOT NULL,
 provider TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(org_id,owner_sub,conversation_id)
) STRICT`
	if postgres {
		stmt = strings.ReplaceAll(strings.TrimSuffix(stmt, " STRICT"), " INTEGER", " BIGINT")
	}
	if _, err := tx.ExecContext(ctx, stmt); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `CREATE INDEX sha_assistant_chat_digest_history
 ON sha_assistant_chat_digest(org_id,owner_sub,deleted_ms DESC,conversation_id)`)
	return err
}

// Version 8 digests only had a usage label and no retained record. For new
// archives conversation_id identifies the record even if two chats share a label.
func createArchiveSchema(ctx context.Context, tx *sql.Tx, postgres bool) error {
	kind := "INTEGER"
	if postgres {
		kind = "BIGINT"
	}
	for _, stmt := range []string{
		"ALTER TABLE sha_assistant_conversations ADD COLUMN archived_ms " + kind + " NOT NULL DEFAULT 0",
		"CREATE INDEX sha_assistant_archive_expiry ON sha_assistant_conversations(org_id,archived_ms) WHERE archived_ms>0",
		"ALTER TABLE sha_assistant_chat_digest ADD COLUMN usage_id TEXT NOT NULL DEFAULT ''",
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}
