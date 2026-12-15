package store

import (
	"context"
	"errors"
	"math"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestUsageRollupRollback(t *testing.T) {
	s, org := usageFixture(t)
	ctx := t.Context()
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		for i := range 2 {
			if err := tx.InsertUsage(usageRequest(org, int64(i))); err != nil {
				return err
			}
		}
		return nil
	}))
	deletes := 0
	checkUsage(t, s.db.Callback().Delete().After("gorm:delete").Register("test:rollup-delete", func(db *gorm.DB) {
		if _, ok := db.Statement.Dest.(*UsageLedger); !ok {
			return
		}
		deletes++
		if db.RowsAffected != 1 {
			t.Errorf("delete affected %d rows", db.RowsAffected)
		}
		if deletes == 1 {
			db.AddError(ErrBusy)
		}
	}))
	t.Cleanup(func() { checkUsage(t, s.db.Callback().Delete().Remove("test:rollup-delete")) })
	n, err := s.RollupUsage(ctx, org, 3600000)
	if n != 0 || Class(err) != "busy" {
		t.Fatalf("failed rollup returned %d, %s", n, Class(err))
	}
	checkUsage(t, s.Read(ctx, func(tx *Tx) error {
		return tx.StreamUsage(UsageFilter{OrgID: org, ToMS: 3600000}, func(row UsageRow) error {
			if !row.Detail {
				return errors.New("hour survived failed delete")
			}
			return nil
		})
	}))
	n, err = s.RollupUsage(ctx, org, 3600000)
	checkUsage(t, err)
	if n != 2 || deletes != 3 {
		t.Errorf("retry rolled %d requests with %d total deletes", n, deletes)
	}
}

func TestUsageRollup(t *testing.T) {
	s, org := usageFixture(t)
	ctx := t.Context()
	cutoff := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC).UnixMilli()
	add := func(tenant, ms int64, known bool) {
		t.Helper()
		r := usageRequest(tenant, ms)
		cost, input := int64(10000), int64(7)
		r.CostUSDMicro = &cost
		if known {
			r.InputUncached = &input
		}
		checkUsage(t, s.Write(ctx, func(tx *Tx) error { return tx.InsertUsage(r) }))
	}
	run := func(want int) {
		t.Helper()
		n, err := s.RollupUsage(ctx, org, cutoff+60000)
		checkUsage(t, err)
		if n != want {
			t.Errorf("rolled %d, want %d", n, want)
		}
	}
	add(org, cutoff, true)
	add(org+1, cutoff-60000, true)
	add(org, cutoff-60000, false)
	run(1)
	run(0)
	add(org, cutoff-1000, true)
	run(1)
	checkUsage(t, s.Read(ctx, func(tx *Tx) error {
		var raw int64
		if err := tx.db.Model(&UsageLedger{}).Where("org_id IN ?", []int64{org, org + 1}).Count(&raw).Error; err != nil {
			return err
		}
		if raw != 2 {
			t.Errorf("remaining requests %d", raw)
		}
		var requests, known int64
		q := UsageFilter{OrgID: org, OwnerSub: "user:1", FromMS: cutoff - 3600000, ToMS: cutoff + 3600000}
		err := tx.StreamUsage(q, func(r UsageRow) error {
			requests += r.Requests
			known += r.NInput
			if !r.Detail && (r.Requests != 2 || r.NInput != 1 || r.InputUncached == nil || *r.InputUncached != 7 ||
				r.CostUSDMicro == nil || *r.CostUSDMicro != 20000 || r.HourMS != q.FromMS || r.Output != nil || r.NOutput != 0 || len(r.DimsKey) != 64) {
				t.Error("incorrect nullable hour totals")
			}
			return nil
		})
		if requests != 3 || known != 2 {
			t.Errorf("requests %d, known %d", requests, known)
		}
		return err
	}))
}

func TestUsageOverflow(t *testing.T) {
	for _, split := range []bool{false, true} {
		t.Run(map[bool]string{false: "batch", true: "existing-hour"}[split], func(t *testing.T) {
			s, org := usageFixture(t)
			ctx := t.Context()
			for i, cost := range []int64{math.MaxInt64 - 1, 2, 1} {
				r := usageRequest(org, int64(i))
				output := int64(1)
				r.CostUSDMicro, r.Output = &cost, &output
				checkUsage(t, s.Write(ctx, func(tx *Tx) error { return tx.InsertUsage(r) }))
				if split || i == 2 {
					_, err := s.RollupUsage(ctx, org, 3600000)
					checkUsage(t, err)
				}
			}
			var h UsageHour
			checkUsage(t, s.db.Where("org_id = ?", org).Take(&h).Error)
			if h.Requests != 3 || h.NCost != 2 || h.CostUSDMicro == nil || *h.CostUSDMicro != math.MaxInt64 ||
				h.NOutput != 3 || h.Output == nil || *h.Output != 3 {
				t.Fatal("only the overflowing measure should lose coverage")
			}
		})
	}
}

func TestUsageReportedCost(t *testing.T) {
	s, org := usageFixture(t)
	ctx := t.Context()
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		for _, tc := range []struct {
			cost           string
			micro, in, out int64
		}{{"0e-8", 0, 19, 7}, {"0.00000001", 0, 11, 3}, {"0.01", 10000, 23, 5}} {
			r := usageRequest(org, 3600000)
			r.ReportedCost = &tc.cost
			r.CostUSDMicro = &tc.micro
			r.InputUncached = &tc.in
			r.Output = &tc.out
			if err := tx.InsertUsage(r); err != nil {
				return err
			}
		}
		return nil
	}))
	for _, want := range []int{3, 2} {
		checkUsage(t, s.Read(ctx, func(tx *Tx) error {
			var n int
			var counts [4]int64
			err := tx.StreamUsage(UsageFilter{OrgID: org, ToMS: 7200000}, func(r UsageRow) error {
				n++
				i := 0
				if r.CostSource == "reported-zero" {
					i = 1
				} else if r.CostSource != "reported-positive" {
					t.Error("unexpected cost class")
				}
				counts[i] += *r.InputUncached
				counts[i+2] += *r.Output
				return nil
			})
			if n != want || counts != [4]int64{34, 19, 8, 7} {
				t.Errorf("rows %d, counts %v", n, counts)
			}
			return err
		}))
		if want == 3 {
			_, err := s.RollupUsage(ctx, org, 7200000)
			checkUsage(t, err)
		}
	}
}

// pause workers after the ledger query has locked its batch. memory has
// only one transaction slot, so its second worker waits outside the store.
func holdUsageClaims(t *testing.T, s *Store, ctx context.Context) (chan struct{}, chan struct{}) {
	t.Helper()
	claimed, release := make(chan struct{}, 2), make(chan struct{})
	checkUsage(t, s.db.Callback().Query().After("gorm:query").Register("test:claimed", func(db *gorm.DB) {
		if _, ok := db.Statement.Dest.(*[]UsageLedger); !ok {
			return
		}
		claimed <- struct{}{}
		select {
		case <-release:
		case <-ctx.Done():
			db.AddError(ctx.Err())
		}
	}))
	t.Cleanup(func() { checkUsage(t, s.db.Callback().Query().Remove("test:claimed")) })
	return claimed, release
}

func TestUsageConcurrentRollups(t *testing.T) {
	s, org := usageFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	var rows []UsageLedger
	for i := range 512 {
		r := usageRequest(org, int64(i))
		r.CostSource = "none"
		r.Partial = i%2 == 0
		read, reasoning, write := int64(0), int64(2), int64(3)
		r.CacheRead, r.Reasoning = &read, &reasoning
		if i < 256 {
			r.CacheWrite = &write
		}
		rows = append(rows, r)
	}
	checkUsage(t, s.Write(ctx, func(tx *Tx) error { return tx.db.CreateInBatches(&rows, 100).Error }))
	claimed, release := holdUsageClaims(t, s, ctx)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			n, err := s.RollupUsage(ctx, org, 3600000)
			if err != nil || n != 256 {
				t.Errorf("claimed %d: %v", n, err)
			}
		})
	}
	for range 2 {
		select {
		case <-claimed:
		case <-ctx.Done():
			t.Error("workers did not reach claim barrier")
		}
		if s.kind == Memory {
			break
		}
	}
	close(release)
	wg.Wait()
	if t.Failed() {
		return
	}
	checkUsage(t, s.Read(ctx, func(tx *Tx) error {
		groups := map[bool]bool{}
		err := tx.StreamUsage(UsageFilter{OrgID: org, ToMS: 3600000}, func(r UsageRow) error {
			if groups[r.Partial] || r.Detail || r.Requests != 256 || r.NRead != 256 || r.CacheRead == nil || *r.CacheRead != 0 ||
				r.NWrite != 128 || r.CacheWrite == nil || *r.CacheWrite != 384 || r.NReasoning != 256 || r.Reasoning == nil || *r.Reasoning != 512 || r.CostSource != "none" {
				return errors.New("wrong concurrent totals")
			}
			groups[r.Partial] = true
			return nil
		})
		if len(groups) != 2 {
			t.Errorf("got %d groups", len(groups))
		}
		return err
	}))
}

func TestUsageConcurrentInsert(t *testing.T) {
	s, org := usageFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	insert := func(ms int64) error {
		return s.Write(ctx, func(tx *Tx) error { return tx.InsertUsage(usageRequest(org, ms)) })
	}
	checkUsage(t, insert(1))
	claimed, release := holdUsageClaims(t, s, ctx)
	var wg sync.WaitGroup
	wg.Go(func() {
		n, err := s.RollupUsage(ctx, org, 3600000)
		if n != 1 || err != nil {
			t.Errorf("claimed %d: %v", n, err)
		}
	})
	select {
	case <-claimed:
	case <-ctx.Done():
		t.Error("rollup did not claim a batch")
	}
	// sql can commit the late insert before the rollup deletes its batch.
	if s.kind == Memory {
		close(release)
	}
	err := insert(2)
	if s.kind != Memory {
		close(release)
	}
	wg.Wait()
	checkUsage(t, err)
	var detail, rolled int64
	checkUsage(t, s.Read(ctx, func(tx *Tx) error {
		return tx.StreamUsage(UsageFilter{OrgID: org, ToMS: 3600000}, func(r UsageRow) error {
			if r.Detail {
				detail += r.Requests
				if r.StartedMS != 2 {
					return errors.New("wrong request remained")
				}
			} else {
				rolled += r.Requests
			}
			return nil
		})
	}))
	if detail != 1 || rolled != 1 {
		t.Errorf("detail %d, rolled %d", detail, rolled)
	}
}
