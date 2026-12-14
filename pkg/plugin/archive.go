package plugin

import (
	"context"
	"database/sql"
	"time"
)

const archivedWhere = " WHERE org_id=$1 AND owner_sub=$2 AND scope='user' AND id=$3 AND archived_ms=$4"

func (a *App) changeArchive(ctx context.Context, c recordCaller, id string, ms int64, restore bool) error {
	tx, err := a.records.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	args := []any{c.org, c.sub, id, ms}
	var found string
	err = tx.QueryRowContext(ctx, `DELETE FROM sha_assistant_chat_digest WHERE org_id=$1 AND owner_sub=$2
		AND conversation_id=$3 AND deleted_ms=$4 RETURNING conversation_id`, args...).Scan(&found)
	if err != nil {
		return c.lookupError(err)
	}
	if restore {
		if ms < a.digestCutoff() {
			return errRecordMissing
		}
		err = tx.QueryRowContext(ctx, `UPDATE sha_assistant_conversations SET archived_ms=0,version=version+1,updated_at=$5`+archivedWhere+" RETURNING id", append(args, time.Now().UnixMicro())...).Scan(&found)
		if err != nil {
			return c.lookupError(err)
		}
	} else {
		_, pg := a.records.recordDriver.(*postgresRecords)
		if err := purgeArchived(ctx, tx, pg, archivedWhere, args...); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// SQLite charges via triggers. PostgreSQL releases exactly the bytes of
// the records actually removed, including when a restore races cleanup.
func purgeArchived(ctx context.Context, tx *sql.Tx, postgres bool, where string, args ...any) error {
	query := "DELETE FROM sha_assistant_conversations" + where
	if postgres {
		query = "WITH removed AS (" + query + " RETURNING org_id,owner_sub," + conversationTable.chargeSQL() + ` AS size),
			totals AS (SELECT org_id,owner_sub,count(*) AS n,sum(size) AS size FROM removed GROUP BY org_id,owner_sub)
			UPDATE sha_assistant_private_usage u SET conversations=u.conversations-t.n,bytes=u.bytes-t.size
			FROM totals t WHERE u.org_id=t.org_id AND u.owner_sub=t.owner_sub`
	}
	_, err := tx.ExecContext(ctx, query, args...)
	return err
}
