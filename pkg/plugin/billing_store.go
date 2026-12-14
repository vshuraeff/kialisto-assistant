package plugin

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"math/big"
	"strings"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

var billingTables = []struct{ name, columns, definition string }{
	{"sha_assistant_billing_sync", "org_id,provider,scope_id,revision,next_ms,checked_ms,refreshed_ms,status", `org_id INTEGER NOT NULL,provider TEXT NOT NULL,scope_id TEXT NOT NULL,revision INTEGER NOT NULL,
 next_ms INTEGER NOT NULL,checked_ms INTEGER NOT NULL,refreshed_ms INTEGER NOT NULL,status TEXT NOT NULL,PRIMARY KEY(org_id,provider)`},
	{"sha_assistant_billing_cost", "org_id,provider,day_ms,model,key_id,workspace_id,tier,cost_type,token_type,amount,list_amount", `org_id INTEGER NOT NULL,provider TEXT NOT NULL,day_ms INTEGER NOT NULL,model TEXT NOT NULL,key_id TEXT NOT NULL,
 workspace_id TEXT NOT NULL,tier TEXT NOT NULL,cost_type TEXT NOT NULL,token_type TEXT NOT NULL,amount INTEGER NOT NULL,list_amount INTEGER NOT NULL,
 PRIMARY KEY(org_id,provider,day_ms,model,key_id,workspace_id,tier,cost_type,token_type)`},
}

func createBillingSchema(ctx context.Context, tx *sql.Tx, postgres bool) error {
	for _, t := range billingTables {
		stmt := "CREATE TABLE " + t.name + " (" + t.definition + ")"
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

type billingJob struct {
	provider, scopeID string
	scope             billingScope
	source            billingSource
	revision          int64
	once              sync.Once
	cancel            context.CancelFunc
	done              chan struct{}
}

func newBillingJob(settings backend.AppInstanceSettings) *billingJob {
	var cfg struct {
		Scope billingScope `json:"anthropicBilling"`
	}
	key := settings.DecryptedSecureJSONData["anthropicAdminKey"]
	if key == "" || json.Unmarshal(settings.JSONData, &cfg) != nil || !cfg.Scope.valid() {
		return nil
	}
	scope, err := json.Marshal(cfg.Scope)
	if err != nil {
		return nil
	}
	return &billingJob{provider: "anthropic", source: anthropicAdmin(key), scope: cfg.Scope, scopeID: fmt.Sprintf("%x", sha256.Sum256(append(scope, key...))), revision: settings.Updated.UnixMilli(), done: make(chan struct{})}
}

// grafana supplies the organization on the request, not in app settings
func (j *billingJob) start(parent context.Context, store *recordStore, org int64) {
	if j == nil || org <= 0 {
		return
	}
	j.once.Do(func() {
		ctx, cancel := context.WithCancel(context.WithoutCancel(parent))
		j.cancel = cancel
		go func() {
			defer close(j.done)
			defer func() {
				if recover() != nil {
					warnRecordFailure("billing", "internal")
				}
			}()
			for {
				work, finish := context.WithTimeout(ctx, 3*time.Minute)
				next, err := j.syncCosts(work, store, org, time.Now().UTC())
				finish()
				if err != nil {
					next = time.Now().Add(10 * time.Minute)
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(max(time.Minute, time.Until(next))):
				}
			}
		}()
	})
}
func (j *billingJob) close() {
	if j == nil {
		return
	}
	j.once.Do(func() { close(j.done) })
	if j.cancel != nil {
		j.cancel()
	}
	<-j.done
}

func (j *billingJob) syncCosts(ctx context.Context, s *recordStore, org int64, now time.Time) (time.Time, error) {
	if s.ensureOpen(ctx) != nil {
		return time.Time{}, errStorage
	}
	jitter, err := rand.Int(rand.Reader, big.NewInt(int64(10*time.Minute)))
	if err != nil {
		return time.Time{}, err
	}
	next := now.Add(6*time.Hour + time.Duration(jitter.Int64()))
	// use the same short organization lock as shared writes, never across network I/O
	claim, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return time.Time{}, err
	}
	defer claim.Rollback()
	if _, pg := s.recordDriver.(*postgresRecords); pg {
		if err := lockOwner(ctx, claim, recordCaller{org: org}, contract.ScopeOrg); err != nil {
			return time.Time{}, err
		}
	}
	var claimed int64
	err = claim.QueryRowContext(ctx, `INSERT INTO sha_assistant_billing_sync AS old VALUES($1,$2,$3,$4,$5,0,0,'running')
 ON CONFLICT(org_id,provider) DO UPDATE SET revision=excluded.revision,next_ms=excluded.next_ms,status='running',scope_id=excluded.scope_id,
 checked_ms=CASE WHEN old.scope_id=excluded.scope_id THEN old.checked_ms ELSE 0 END,
 refreshed_ms=CASE WHEN old.scope_id=excluded.scope_id THEN old.refreshed_ms ELSE 0 END
 WHERE old.revision<=excluded.revision AND (old.next_ms<=$6 OR old.scope_id<>excluded.scope_id AND old.revision<excluded.revision)
 RETURNING next_ms`, org, j.provider, j.scopeID, j.revision, next.UnixMilli(), now.UnixMilli()).Scan(&claimed)
	if err == sql.ErrNoRows {
		var due int64
		err = claim.QueryRowContext(ctx, "SELECT next_ms FROM sha_assistant_billing_sync WHERE org_id=$1 AND provider=$2", org, j.provider).Scan(&due)
		return time.UnixMilli(due), err
	}
	if err != nil {
		return time.Time{}, err
	}
	if err := claim.Commit(); err != nil {
		return time.Time{}, err
	}
	end := now.UTC().Truncate(24 * time.Hour)
	start := end.AddDate(0, 0, -35)
	if floor := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC); start.Before(floor) {
		start = floor
	}
	report, fetchErr := j.source.costs(ctx, j.scope, start, end)
	if fetchErr != nil {
		status := "failed"
		if fetchErr == errWorkspaceOnly {
			status = "workspaces"
		}
		_, err = s.db.ExecContext(ctx, "UPDATE sha_assistant_billing_sync SET status=$1 WHERE org_id=$2 AND provider=$3 AND next_ms=$4 AND scope_id=$5", status, org, j.provider, claimed, j.scopeID)
		return next, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return next, err
	}
	defer tx.Rollback()
	status := "ready"
	if report.Legacy {
		status = "legacy"
	}
	var refreshed int64
	if !report.Refreshed.IsZero() {
		refreshed = report.Refreshed.UnixMilli()
	}
	result, err := tx.ExecContext(ctx, `UPDATE sha_assistant_billing_sync SET checked_ms=$1,refreshed_ms=$2,status=$3
 WHERE org_id=$4 AND provider=$5 AND next_ms=$6 AND scope_id=$7`, now.UnixMilli(), refreshed, status, org, j.provider, claimed, j.scopeID)
	if err != nil {
		return next, err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return next, err
	}
	// keep only the current selection's rolling window. never expose an incomplete page set.
	if _, err = tx.ExecContext(ctx, "DELETE FROM sha_assistant_billing_cost WHERE org_id=$1 AND provider=$2", org, j.provider); err != nil {
		return next, err
	}
	insert, err := tx.PrepareContext(ctx, "INSERT INTO sha_assistant_billing_cost VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)")
	if err != nil {
		return next, err
	}
	defer insert.Close()
	for k, v := range report.Rows {
		if _, err = insert.ExecContext(ctx, org, j.provider, k.Day, k.Model, k.Key, k.Workspace, k.Tier, k.Kind, k.Token, v.Amount, v.List); err != nil {
			return next, err
		}
	}
	return next, tx.Commit()
}
