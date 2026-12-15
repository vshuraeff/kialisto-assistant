package store

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
)

func TestBillingClaimAndWindow(t *testing.T) {
	s, org := usageFixture(t)
	ctx := t.Context()
	job := BillingSync{OrgID: org, Provider: "anthropic", ScopeID: "a", Revision: 1, NextMS: 100}
	claim := func(now int64, job BillingSync, want bool, due int64) {
		t.Helper()
		checkUsage(t, s.Write(ctx, func(tx *Tx) error {
			next, ok, err := tx.ClaimBilling(job, now)
			if ok != want || next != due {
				t.Errorf("claim = %v due %d, want %v due %d", ok, next, want, due)
			}
			return err
		}))
	}
	read := func(scope, status string, checked, refreshed, total int64) {
		t.Helper()
		checkUsage(t, s.Read(ctx, func(tx *Tx) error {
			var sum int64
			state, err := tx.ReadBilling(org, job.Provider, scope, 0, 86400000, func(r BillingCost) error {
				if len(r.DimsKey) != 64 || r.OrgID != org || r.Provider != job.Provider {
					t.Error("wrong billing key")
				}
				sum += r.Amount
				return nil
			})
			if state.Status != status || state.CheckedMS != checked || state.RefreshedMS != refreshed || sum != total {
				t.Errorf("got %s %d %d %d, want %s %d %d %d", state.Status, state.CheckedMS, state.RefreshedMS, sum, status, checked, refreshed, total)
			}
			return err
		}))
	}
	read("a", "running", 0, 0, 0)
	claim(1, job, true, 100)
	job.CheckedMS, job.RefreshedMS, job.Status = 10, 9, "ready"
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		applied, err := tx.ReplaceBillingWindow(job, []BillingCost{
			{Model: "ab", KeyID: "c", Amount: 3}, {Model: "a", KeyID: "bc", Amount: 5}, {DayMS: 86400000, Amount: 9},
		})
		if !applied {
			t.Error("first window was not applied")
		}
		return err
	}))
	read("a", "ready", 10, 9, 8)
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		applied, err := tx.ReplaceBillingWindow(job, []BillingCost{{Amount: 12}})
		if !applied {
			t.Error("unchanged sync fields must still replace the matching window")
		}
		return err
	}))
	read("a", "ready", 10, 9, 12)
	read("b", "running", 0, 0, 0)
	next := job
	next.NextMS = 200
	claim(99, next, false, 100)
	next.ScopeID = "b"
	claim(99, next, false, 100)
	next.Revision = 2
	next.ScopeID = "a"
	claim(99, next, false, 100)
	claim(100, next, true, 200)
	read("a", "running", 10, 9, 12)
	checkUsage(t, s.Write(ctx, func(tx *Tx) error { return tx.FailBilling(next, "failed") }))
	read("a", "failed", 10, 9, 12)
	claim(201, job, false, 200)
	next.ScopeID, next.Revision, next.NextMS = "b", 3, 300
	claim(101, next, true, 300)
	read("b", "running", 0, 0, 0)
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		if err := tx.FailBilling(job, "failed"); err != nil {
			return err
		}
		applied, err := tx.ReplaceBillingWindow(job, nil)
		if applied {
			t.Error("stale claim applied")
		}
		return err
	}))
	read("b", "running", 0, 0, 0)
	next.Status, next.CheckedMS, next.RefreshedMS = "ready", 111, 0
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		applied, err := tx.ReplaceBillingWindow(next, []BillingCost{{Amount: 7}})
		if !applied {
			t.Error("new scope was not applied")
		}
		return err
	}))
	read("b", "ready", 111, 0, 7)
	next.CheckedMS = 112
	err := s.Write(ctx, func(tx *Tx) error {
		applied, err := tx.ReplaceBillingWindow(next, []BillingCost{{Amount: 1}, {Amount: 2}})
		if applied {
			t.Error("failed replacement reported success")
		}
		return err
	})
	if !errors.Is(err, ErrDuplicate) {
		t.Fatalf("duplicate: %s", Class(err))
	}
	read("b", "ready", 111, 0, 7)
}

func TestBillingConcurrentClaim(t *testing.T) {
	s, org := usageFixture(t)
	var wins atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 2 {
		wg.Go(func() {
			<-start
			err := s.Write(t.Context(), func(tx *Tx) error {
				_, ok, err := tx.ClaimBilling(BillingSync{OrgID: org, Provider: "provider", ScopeID: "a", Revision: 1, NextMS: 10}, 1)
				if ok {
					wins.Add(1)
				}
				return err
			})
			if err != nil {
				t.Error(err)
			}
		})
	}
	close(start)
	wg.Wait()
	if wins.Load() != 1 {
		t.Errorf("claims %d", wins.Load())
	}
}
