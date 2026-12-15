package store

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"maps"
	"math"
	"slices"
	"strconv"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const usageBatch = 256

func dimensionKey(fields ...string) Label {
	// length prefixes keep adjacent fields distinct even with embedded separators.
	var data []byte
	for _, field := range fields {
		data = binary.BigEndian.AppendUint64(data, uint64(len(field)))
		data = append(data, field...)
	}
	sum := sha256.Sum256(data)
	return Label(hex.EncodeToString(sum[:]))
}

func usageSample(r UsageLedger) UsageHour {
	h := UsageHour{
		OrgID: r.OrgID, OwnerSub: r.OwnerSub, ConversationID: r.ConversationID,
		HourMS:          time.UnixMilli(r.StartedMS).UTC().Truncate(time.Hour).UnixMilli(),
		UsageDimensions: r.UsageDimensions, UsageMeasures: r.UsageMeasures, Requests: 1,
	}
	h.CostSource = UsageCostSource(r)
	for _, m := range h.measures() {
		if *m.value != nil {
			*m.count = 1
		}
	}
	return h
}

type measure struct {
	column, coverage string
	value            **int64
	count            *int64
}

func (h *UsageHour) measures() [6]measure {
	return [6]measure{
		{"input_uncached", "n_input", &h.InputUncached, &h.NInput},
		{"cache_read", "n_read", &h.CacheRead, &h.NRead},
		{"cache_write", "n_write", &h.CacheWrite, &h.NWrite},
		{"output", "n_output", &h.Output, &h.NOutput},
		{"reasoning", "n_reasoning", &h.Reasoning, &h.NReasoning},
		{"cost_usd_micro", "n_cost", &h.CostUSDMicro, &h.NCost},
	}
}

func (h *UsageHour) addSample(row UsageHour) {
	h.Requests++
	values := row.measures()
	for i, m := range h.measures() {
		v := *values[i].value
		if v == nil {
			continue
		}
		if *m.value == nil {
			*m.value = new(int64)
		}
		sum := *m.value
		if (*v > 0 && *sum > math.MaxInt64-*v) || (*v < 0 && *sum < math.MinInt64-*v) {
			// omit only this measure from the sum and its coverage.
			continue
		}
		*sum += *v
		*m.count++
	}
}

func (tx *Tx) mergeHour(h *UsageHour) error {
	var updates clause.Set
	current := func(name string) clause.Column {
		return clause.Column{Table: clause.CurrentTable, Name: name}
	}
	set := func(name string, value clause.Expr) {
		updates = append(updates, clause.Assignment{Column: clause.Column{Name: name}, Value: value})
	}
	for _, m := range h.measures() {
		if *m.value == nil {
			continue
		}
		delta := **m.value
		sum, count := current(m.column), current(m.coverage)
		var overflow clause.Expr
		if delta < 0 {
			overflow = gorm.Expr("? < ?", sum, math.MinInt64-delta)
		} else {
			overflow = gorm.Expr("? > ?", sum, math.MaxInt64-delta)
		}
		// mysql applies assignments left to right. both guards need the old sum.
		set(m.coverage, gorm.Expr("CASE WHEN ? THEN ? ELSE ? + ? END", overflow, count, count, *m.count))
		set(m.column, gorm.Expr("CASE WHEN ? THEN ? ELSE COALESCE(?, 0) + ? END", overflow, sum, sum, delta))
	}
	set("requests", gorm.Expr("? + ?", current("requests"), h.Requests))
	return publicError(tx.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "org_id"}, {Name: "hour_ms"}, {Name: "dims_key"}},
		DoUpdates: updates,
	}).Create(h).Error)
}

// roll up one batch in its own transaction. a busy error rolls back the
// entire batch, so the caller can retry once with a bounded context.
func (s *Store) RollupUsage(ctx context.Context, org, cutoffMS int64) (int, error) {
	var n int
	err := s.Write(ctx, func(tx *Tx) error {
		var err error
		n, err = tx.rollupUsage(org, cutoffMS)
		return err
	})
	if err != nil {
		return 0, err
	}
	return n, nil
}

func (tx *Tx) rollupUsage(org, cutoffMS int64) (int, error) {
	before := time.UnixMilli(cutoffMS).UTC().Truncate(time.Hour).UnixMilli()
	var batch []UsageLedger
	err := tx.db.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
		Omit("usage_json").Where("org_id = ? AND started_ms < ?", org, before).
		Order("started_ms, request_id").Limit(usageBatch).Find(&batch).Error
	if err != nil || len(batch) == 0 {
		return 0, publicError(err)
	}
	type key struct {
		hour int64
		dims Label
	}
	groups := make(map[key]*UsageHour)
	for _, row := range batch {
		h := usageSample(row)
		h.DimsKey = dimensionKey(string(h.OwnerSub), string(h.ConversationID), h.ProviderKind, h.InstanceID,
			h.RequestedModel, h.ReportedModel, h.Wire, h.Purpose, h.Status, strconv.FormatBool(h.Partial), h.CostSource)
		k := key{h.HourMS, h.DimsKey}
		if group := groups[k]; group != nil {
			group.addSample(h)
		} else {
			groups[k] = &h
		}
	}
	// concurrent workers must lock the hour rows in the same order.
	for _, k := range slices.SortedFunc(maps.Keys(groups), func(a, b key) int {
		return cmp.Or(cmp.Compare(a.hour, b.hour), cmp.Compare(a.dims, b.dims))
	}) {
		if err := tx.mergeHour(groups[k]); err != nil {
			return 0, err
		}
	}
	// full primary keys avoid a range scan over another worker's locked rows.
	for _, row := range batch {
		result := tx.db.Where("org_id = ? AND request_id = ?", org, row.RequestID).Delete(&UsageLedger{})
		if result.Error != nil {
			return 0, publicError(result.Error)
		}
		if result.RowsAffected != 1 {
			return 0, ErrBusy
		}
	}
	return len(batch), nil
}

func (tx *Tx) PruneUsageGaps(org, cutoffMS int64) error {
	expired := func() *gorm.DB {
		return tx.db.Model(&UsageGap{}).Where("org_id = ? AND ended_ms < ?", org, cutoffMS)
	}
	var starts []int64
	err := expired().Order("started_ms").Limit(usageBatch).Pluck("started_ms", &starts).Error
	if err != nil || len(starts) == 0 {
		return publicError(err)
	}
	return publicError(expired().Where("started_ms IN ?", starts).Delete(&UsageGap{}).Error)
}
