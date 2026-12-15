package store

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestUsagePrices(t *testing.T) {
	s, org := usageFixture(t)
	checkUsage(t, s.Write(t.Context(), func(tx *Tx) error {
		enabled, err := tx.PricesEnabled(org)
		if err != nil {
			return err
		}
		if !enabled {
			t.Error("new organizations must default to enabled")
		}
		for _, v := range []bool{true, false} {
			if err := tx.PutPriceSettings(PriceSettings{OrgID: org, Enabled: v}); err != nil {
				return err
			}
			got, err := tx.PricesEnabled(org)
			if err != nil {
				return err
			}
			if got != v {
				t.Error("wrong price setting")
			}
		}
		r := PriceOverride{OrgID: org, Provider: "provider", Model: "model", Rates: "{}", AppliesFrom: "2026-01-01"}
		if err := tx.PutPriceOverride(r); err != nil {
			return err
		}
		r.Rates, r.AppliesFrom = "new", "2026-02-01"
		if err := tx.PutPriceOverride(r); err != nil {
			return err
		}
		all, err := tx.PriceOverrides(org)
		if err != nil {
			return err
		}
		if len(all) != 1 || all[0] != r {
			t.Error("override replacement failed")
		}
		for _, want := range []bool{true, false} {
			got, err := tx.HasPriceOverride(org, r.Provider, r.Model)
			if err != nil {
				return err
			}
			if got != want {
				t.Error("override presence")
			}
			if err := tx.DeletePriceOverride(org, r.Provider, r.Model); err != nil {
				return err
			}
		}
		return nil
	}))
}

func TestUsagePriceHistory(t *testing.T) {
	s, org := usageFixture(t)
	ctx := t.Context()
	id := ID(uuid.NewString())
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		checkUsage(t, s.Write(cleanup, func(tx *Tx) error {
			if err := tx.db.Where("installation_id = ?", id).Delete(&PriceSnapshot{}).Error; err != nil {
				return err
			}
			return tx.db.Where("installation_id = ?", id).Delete(&PriceCatalog{}).Error
		}))
	})
	const day = 86400000
	checkUsage(t, s.Write(ctx, func(tx *Tx) error {
		cat := PriceCatalog{InstallationID: id, FetchedMS: day + 1, ExpiresMS: day + 2, ETag: "v1", Modified: "old", Payload: "first"}
		changed, err := tx.PutPriceCatalog(cat, 0)
		if err != nil {
			return err
		}
		if !changed {
			t.Error("first write failed")
		}
		matched, err := tx.PutPriceCatalog(cat, cat.FetchedMS)
		if err != nil {
			return err
		}
		if !matched {
			t.Error("unchanged catalog with a matching fetch time was stale")
		}
		if err := tx.SnapshotPrices(id, day+1); err != nil {
			return err
		}
		for _, previous := range []int64{0, day} {
			stale := cat
			stale.Payload = "stale"
			changed, err := tx.PutPriceCatalog(stale, previous)
			if err != nil {
				return err
			}
			if changed {
				t.Error("stale write changed catalog")
			}
		}
		meta, found, err := tx.PriceCatalog(id, false)
		if err != nil {
			return err
		}
		if !found || meta.Payload != "" || meta.ETag != "v1" {
			t.Error("metadata read")
		}
		meta.FetchedMS++
		meta.ETag = ""
		if _, err := tx.PutPriceCatalog(meta, cat.FetchedMS); err != nil {
			return err
		}
		current, found, err := tx.PriceCatalog(id, true)
		if err != nil {
			return err
		}
		if !found || current.Payload != "first" || current.ETag != "" || current.FetchedMS != meta.FetchedMS {
			t.Error("not modified response lost catalog")
		}
		for _, d := range []int64{1, 3, 5, 6} {
			cat.FetchedMS = d*day + 3
			cat.Payload = "later"
			if _, err := tx.PutPriceCatalog(cat, meta.FetchedMS); err != nil {
				return err
			}
			meta = cat
			if err := tx.SnapshotPrices(id, cat.FetchedMS); err != nil {
				return err
			}
		}
		if err := tx.SnapshotPrices(id, 4*day); err != nil {
			return err
		}
		for _, d := range []int64{0, 4, 5, 6} {
			r := usageRequest(org, d*day+100)
			if d == 4 || d == 5 {
				cost := d - 4
				r.CostUSDMicro = &cost
			}
			if err := tx.InsertUsage(r); err != nil {
				return err
			}
		}
		return nil
	}))
	_, err := s.RollupUsage(ctx, org, day)
	checkUsage(t, err)
	checkUsage(t, s.Read(ctx, func(tx *Tx) error {
		var got []int64
		q := UsageFilter{OrgID: org, FromMS: 0, ToMS: 6 * day}
		err := tx.PriceHistory(id, q, func(r PriceSnapshot) error {
			got = append(got, r.DayMS)
			if r.DayMS == day && r.Payload != "first" {
				t.Error("first snapshot changed")
			}
			return nil
		})
		if !slices.Equal(got, []int64{day, 3 * day}) {
			t.Errorf("selected days %v", got)
		}
		return err
	}))
}
