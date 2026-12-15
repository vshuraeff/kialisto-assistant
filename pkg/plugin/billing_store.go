package plugin

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/big"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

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
	claim := store.BillingSync{OrgID: org, Provider: store.Label(j.provider), ScopeID: j.scopeID, Revision: j.revision, NextMS: next.UnixMilli()}
	var due int64
	var claimed bool
	err = s.db.Write(ctx, func(tx *store.Tx) error {
		var err error
		due, claimed, err = tx.ClaimBilling(claim, now.UnixMilli())
		return err
	})
	if err != nil {
		return time.Time{}, err
	}
	if !claimed {
		return time.UnixMilli(due), nil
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
		err := s.db.Write(ctx, func(tx *store.Tx) error {
			return tx.FailBilling(claim, status)
		})
		return next, err
	}
	claim.CheckedMS = now.UnixMilli()
	claim.Status = "ready"
	if report.Legacy {
		claim.Status = "legacy"
	}
	if !report.Refreshed.IsZero() {
		claim.RefreshedMS = report.Refreshed.UnixMilli()
	}
	costs := make([]store.BillingCost, 0, len(report.Rows))
	for k, v := range report.Rows {
		costs = append(costs, store.BillingCost{
			DayMS: k.Day, Model: k.Model, KeyID: k.Key, WorkspaceID: k.Workspace, Tier: k.Tier,
			CostType: k.Kind, TokenType: k.Token, Amount: v.Amount, ListAmount: v.List,
		})
	}
	err = s.db.Write(ctx, func(tx *store.Tx) error {
		// a superseded claim leaves the window intact. this job still uses its scheduled deadline.
		_, err := tx.ReplaceBillingWindow(claim, costs)
		return err
	})
	return next, err
}
