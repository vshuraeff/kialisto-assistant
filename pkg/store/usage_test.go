package store

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
)

func usageFixture(t *testing.T) (*Store, int64) {
	t.Helper()
	s := mustOpen(t, testConfig(t))
	org := int64(uuid.New().ID()) + 1000
	// the interrupted installation test needs an empty database even when
	// the suite runs in a different order or repeats on the same server.
	ctx := context.WithoutCancel(t.Context())
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		checkUsage(t, s.Write(cleanup, func(tx *Tx) error {
			for _, table := range []any{&UsageLedger{}, &UsageHour{}, &UsageGap{}, &PriceOverride{}, &PriceSettings{}, &BillingSync{}, &BillingCost{}, &PrivateUsage{}} {
				if err := tx.db.Where("org_id IN ?", []int64{org, org + 1}).Delete(table).Error; err != nil {
					return err
				}
			}
			return nil
		}))
	})
	return s, org
}

func checkUsage(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func usageRequest(org, ms int64) UsageLedger {
	return UsageLedger{OrgID: org, RequestID: ID(uuid.NewString()), StartedMS: ms, OwnerSub: "user:1", ConversationID: "one",
		UsageDimensions: UsageDimensions{ProviderKind: "openrouter", InstanceID: "openrouter", Wire: "completions", Purpose: "chat", Status: "ok", CostSource: "reported"}}
}

func TestUsageReportsRequireRead(t *testing.T) {
	s, org := usageFixture(t)
	q := UsageFilter{OrgID: org, ToMS: 3600000}
	checkUsage(t, s.Write(t.Context(), func(tx *Tx) error {
		if err := tx.StreamUsage(q, func(UsageRow) error { return nil }); err != ErrInvalid {
			t.Error("usage stream accepted a write transaction")
		}
		if err := tx.PriceHistory(ID(s.InstallationID()), q, func(PriceSnapshot) error { return nil }); err != ErrInvalid {
			t.Error("price history accepted a write transaction")
		}
		return nil
	}))
}

func TestUsageGaps(t *testing.T) {
	s, org := usageFixture(t)
	checkUsage(t, s.Write(t.Context(), func(tx *Tx) error {
		for i := int64(1); i <= 258; i++ {
			if err := tx.PutUsageGap(UsageGap{OrgID: org, StartedMS: i, EndedMS: 300}); err != nil {
				return err
			}
		}
		for _, gap := range []UsageGap{{org, 258, 500}, {org + 1, 1, 300}} {
			if err := tx.PutUsageGap(gap); err != nil {
				return err
			}
		}
		if err := tx.PruneUsageGaps(org, 400); err != nil {
			return err
		}
		var remaining int64
		if err := tx.db.Model(&UsageGap{}).Where("org_id = ?", org).Count(&remaining).Error; err != nil {
			return err
		}
		if remaining != 2 {
			t.Errorf("after bounded prune: %d", remaining)
		}
		return tx.PruneUsageGaps(org, 400)
	}))
	checkUsage(t, s.Read(t.Context(), func(tx *Tx) error {
		for _, tc := range []struct{ org, after, end int64 }{{org, 499, 500}, {org, 500, 0}, {org + 1, 0, 300}} {
			gap, found, err := tx.LatestUsageGap(tc.org, tc.after)
			if err != nil {
				return err
			}
			if found != (tc.end != 0) || gap.EndedMS != tc.end {
				t.Errorf("gap %v, found %v", gap, found)
			}
		}
		return nil
	}))
}

func TestUsageFiltersAndModels(t *testing.T) {
	s, org := usageFixture(t)
	ctx := t.Context()
	const hour = 3600000
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		r := usageRequest(org, hour+11)
		r.RequestedModel = "old"
		return tx.InsertUsage(r)
	}))
	_, err := s.RollupUsage(ctx, org, 2*hour)
	checkUsage(t, err)
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		var batch []UsageLedger
		for i := range 501 {
			row := usageRequest(org, int64(i+1))
			row.RequestedModel = fmt.Sprint(i)
			row.OwnerSub = "user:2"
			batch = append(batch, row)
		}
		if err := tx.db.CreateInBatches(&batch, 100).Error; err != nil {
			return err
		}
		r := usageRequest(org, 2*hour)
		r.RequestedModel = "latest"
		raw := "[]"
		r.UsageJSON = &raw
		return tx.InsertUsage(r)
	}))
	checkUsage(t, s.Read(ctx, func(tx *Tx) error {
		models, err := tx.RecentModels(org)
		if err != nil {
			return err
		}
		if len(models) != 500 || models[0].RequestedModel != "latest" || models[1].RequestedModel != "old" || models[499].RequestedModel != "3" {
			t.Error("wrong newest 500")
		}
		starts, err := tx.FirstUsage(org, "user:1", []Label{"one", "two"})
		if err != nil {
			return err
		}
		if len(starts) != 1 || starts["one"] != hour {
			t.Errorf("first usage %v", starts)
		}
		q := UsageFilter{OrgID: org, OwnerSub: "user:1", ConversationIDs: []Label{"one"}}
		var n int
		err = tx.StreamUsage(q, func(r UsageRow) error {
			n++
			if r.OwnerSub != q.OwnerSub || r.Detail && (r.UsageJSON == nil || *r.UsageJSON != "[]") {
				t.Error("wrong owner or missing evidence")
			}
			return nil
		})
		if err != nil {
			return err
		}
		if n != 2 {
			t.Errorf("chat lifetime count %d", n)
		}
		q.ConversationIDs = []Label{}
		return tx.StreamUsage(q, func(UsageRow) error { return errors.New("empty filter selected rows") })
	}))
	stop := errors.New("stop")
	err = s.Read(ctx, func(tx *Tx) error {
		return tx.StreamUsage(UsageFilter{OrgID: org, FromMS: 2 * hour, ToMS: 3 * hour}, func(UsageRow) error { return stop })
	})
	if !errors.Is(err, stop) {
		t.Fatal("lost callback error")
	}
}
