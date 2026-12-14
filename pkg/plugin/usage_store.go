package plugin

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
	"time"
)

const (
	usageIdentity   = "org_id,owner_sub,conversation_id,provider_kind,instance_id,requested_model,reported_model,wire,purpose,status,partial"
	usageDimensions = usageIdentity + ",cost_source"
	usageMeasures   = "input_uncached,cache_read,cache_write,output,reasoning,cost_usd_micro"
	usageCoverage   = "n_input,n_read,n_write,n_output,n_reasoning,n_cost"
	ledgerColumns   = "request_id,started_ms,duration_ms," + usageDimensions + "," + usageMeasures + ",usage_json,reported_cost"
	hourColumns     = "hour_ms," + usageDimensions + ",requests," + usageMeasures + "," + usageCoverage
)

// Keep exact zero and positive reports apart even when a charge rounds to zero microdollars.
const ledgerCostSource = `CASE
 WHEN cost_usd_micro > 0 OR CAST(reported_cost AS NUMERIC) > 0 THEN 'reported-positive'
 WHEN cost_usd_micro = 0 THEN 'reported-zero'
 ELSE cost_source END`

var usageTables = []struct{ name, columns string }{
	{"sha_assistant_usage_ledger", ledgerColumns},
	{"sha_assistant_usage_hour", hourColumns},
	{"sha_assistant_usage_gap", "org_id,started_ms,ended_ms"},
}

func createUsage(ctx context.Context, tx *sql.Tx, postgres bool) error {
	const dimensions = `org_id INTEGER NOT NULL, owner_sub TEXT NOT NULL CHECK(owner_sub<>''), conversation_id TEXT NOT NULL,
 provider_kind TEXT NOT NULL, instance_id TEXT NOT NULL, requested_model TEXT NOT NULL, reported_model TEXT NOT NULL,
 wire TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL, partial INTEGER NOT NULL, cost_source TEXT NOT NULL,
 input_uncached INTEGER,cache_read INTEGER,cache_write INTEGER,output INTEGER,reasoning INTEGER,cost_usd_micro INTEGER,`
	for _, stmt := range []string{
		`CREATE TABLE sha_assistant_usage_ledger (request_id TEXT NOT NULL,started_ms INTEGER NOT NULL,duration_ms INTEGER NOT NULL,` + dimensions +
			`usage_json TEXT CHECK(octet_length(usage_json)<=16384),reported_cost TEXT,PRIMARY KEY(org_id,request_id)) STRICT`,
		"CREATE INDEX sha_assistant_usage_time ON sha_assistant_usage_ledger(org_id,started_ms,request_id)",
		"CREATE INDEX sha_assistant_usage_chat ON sha_assistant_usage_ledger(org_id,owner_sub,conversation_id,started_ms)",
		`CREATE TABLE sha_assistant_usage_hour (hour_ms INTEGER NOT NULL CHECK(hour_ms%3600000=0),` + dimensions +
			`requests INTEGER NOT NULL,n_input INTEGER NOT NULL,n_read INTEGER NOT NULL,n_write INTEGER NOT NULL,
 n_output INTEGER NOT NULL,n_reasoning INTEGER NOT NULL,n_cost INTEGER NOT NULL,PRIMARY KEY(hour_ms,` + usageDimensions + `)) STRICT`,
		"CREATE INDEX sha_assistant_usage_hour_chat ON sha_assistant_usage_hour(org_id,owner_sub,conversation_id,hour_ms)",
		"CREATE TABLE sha_assistant_usage_gap (org_id INTEGER NOT NULL,started_ms INTEGER NOT NULL,ended_ms INTEGER NOT NULL,PRIMARY KEY(org_id,started_ms)) STRICT",
	} {
		if postgres {
			stmt = strings.ReplaceAll(strings.TrimSuffix(stmt, " STRICT"), " INTEGER", " BIGINT")
		}
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}

// Select a bounded batch once. A late arrival with the same hour must not
// be deleted by a broader predicate than the one we aggregated.
func rollupUsage(ctx context.Context, db *sql.DB, postgres bool, org int64, cutoff time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	selectIDs := `SELECT request_id,provider_kind,
 CASE WHEN cost_source='none' AND provider_kind IN ('openai','anthropic') THEN coalesce(usage_json,'') ELSE '' END
 FROM sha_assistant_usage_ledger WHERE org_id=$1 AND started_ms<$2 ORDER BY started_ms,request_id LIMIT 256`
	if postgres {
		selectIDs += " FOR UPDATE SKIP LOCKED"
	}
	rows, err := tx.QueryContext(ctx, selectIDs, org, cutoff.UTC().Truncate(time.Hour).UnixMilli())
	if err != nil {
		return err
	}
	defer rows.Close()
	args := []any{org}
	var params []string
	legacy := make(map[string][]string)
	for rows.Next() {
		var a usageAttempt
		if err := rows.Scan(&a.id, &a.provider, &a.raw); err != nil {
			return err
		}
		if a.raw != "" {
			rate := a.rollupRate()
			legacy[rate] = append(legacy[rate], a.id)
		}
		args = append(args, a.id)
		params = append(params, "$"+strconv.Itoa(len(args)))
	}
	if err := rows.Err(); err != nil {
		return err
	}
	const pruneGaps = `DELETE FROM sha_assistant_usage_gap WHERE org_id=$1 AND ended_ms<$2 AND started_ms IN (
 SELECT started_ms FROM sha_assistant_usage_gap WHERE org_id=$1 AND ended_ms<$2 ORDER BY started_ms LIMIT 256)`
	cutoffMS := cutoff.UnixMilli()
	if _, err := tx.ExecContext(ctx, pruneGaps, org, cutoffMS); err != nil {
		return err
	}
	if err := purgeArchived(ctx, tx, postgres, ` WHERE org_id=$1 AND archived_ms>0 AND archived_ms<$2 AND id IN (
		SELECT id FROM sha_assistant_conversations WHERE org_id=$1 AND archived_ms>0 AND archived_ms<$2 ORDER BY archived_ms LIMIT 256)`, org, cutoffMS); err != nil {
		return err
	}
	if len(params) == 0 {
		return tx.Commit()
	}
	// recover each legacy grouping key before aggregation, once per distinct rate.
	for rate, ids := range legacy {
		bindings := []any{rate, org}
		var keys []string
		for _, id := range ids {
			bindings = append(bindings, id)
			keys = append(keys, "$"+strconv.Itoa(len(bindings)))
		}
		update := "UPDATE sha_assistant_usage_ledger SET cost_source=$1 WHERE org_id=$2 AND request_id IN (" + strings.Join(keys, ",") + ")"
		if _, err := tx.ExecContext(ctx, update, bindings...); err != nil {
			return err
		}
	}
	where := " WHERE org_id=$1 AND request_id IN (" + strings.Join(params, ",") + ")"
	const hour = "(started_ms/3600000)*3600000"
	measures := strings.Split(usageMeasures, ",")
	coverage := strings.Split(usageCoverage, ",")
	selectFields := "count(*)"
	updates := "requests=sha_assistant_usage_hour.requests+excluded.requests"
	for i, m := range measures {
		selectFields += ",sum(" + m + ")"
		n := coverage[i]
		updates += "," + m + "=CASE WHEN sha_assistant_usage_hour." + n + "+excluded." + n + ">0 THEN coalesce(sha_assistant_usage_hour." + m + ",0)+coalesce(excluded." + m + ",0) END"
	}
	for i, n := range coverage {
		selectFields += ",count(" + measures[i] + ")"
		updates += "," + n + "=sha_assistant_usage_hour." + n + "+excluded." + n
	}
	grouping := hour + "," + usageIdentity + "," + ledgerCostSource
	query := "INSERT INTO sha_assistant_usage_hour (" + hourColumns + ") SELECT " + grouping + "," + selectFields +
		" FROM sha_assistant_usage_ledger" + where + " GROUP BY " + grouping +
		" ON CONFLICT(hour_ms," + usageDimensions + ") DO UPDATE SET " + updates
	if _, err := tx.ExecContext(ctx, query, args...); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM sha_assistant_usage_ledger"+where, args...); err != nil {
		return err
	}
	return tx.Commit()
}
