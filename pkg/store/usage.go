package store

import (
	"cmp"
	"errors"
	"slices"
	"strconv"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (tx *Tx) InsertUsage(row UsageLedger) error {
	return publicError(tx.db.Create(&row).Error)
}

func (tx *Tx) PutUsageGap(gap UsageGap) error {
	return publicError(tx.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "org_id"}, {Name: "started_ms"}},
		DoUpdates: clause.AssignmentColumns([]string{"ended_ms"}),
	}).Create(&gap).Error)
}

func (tx *Tx) LatestUsageGap(org, afterMS int64) (UsageGap, bool, error) {
	var gap UsageGap
	err := tx.db.Where("org_id = ? AND ended_ms > ?", org, afterMS).
		Order("ended_ms DESC, started_ms DESC").Take(&gap).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return UsageGap{}, false, nil
	}
	return gap, err == nil, publicError(err)
}

// a positive decimal can round to zero microdollars. the wire parser bounds
// the exponent to [-100, 100], so conversion preserves the sign.
func UsageCostSource(row UsageLedger) string {
	if row.CostUSDMicro != nil && *row.CostUSDMicro > 0 {
		return "reported-positive"
	}
	if row.ReportedCost != nil {
		if amount, err := strconv.ParseFloat(*row.ReportedCost, 64); err == nil && amount > 0 {
			return "reported-positive"
		}
	}
	if row.CostUSDMicro != nil && *row.CostUSDMicro == 0 {
		return "reported-zero"
	}
	return row.CostSource
}

// an empty owner selects the organization. a non-nil list selects the
// lifetime totals for those chats instead of the half-open time window.
type UsageFilter struct {
	OrgID           int64
	OwnerSub        LongKey
	ConversationIDs []Label
	FromMS, ToMS    int64
}

func (tx *Tx) usageQuery(q UsageFilter, ledger bool) *gorm.DB {
	db := tx.db.Where("org_id = ?", q.OrgID)
	if q.OwnerSub != "" {
		db = db.Where("owner_sub = ?", q.OwnerSub)
	}
	if q.ConversationIDs != nil {
		db = db.Where("conversation_id IN ?", q.ConversationIDs)
	} else if ledger {
		db = db.Where("started_ms >= ? AND started_ms < ?", q.FromMS, q.ToMS)
	} else {
		db = db.Where("hour_ms >= ? AND hour_ms < ?", q.FromMS, q.ToMS)
	}
	if ledger {
		return db.Model(&UsageLedger{})
	}
	return db.Model(&UsageHour{})
}

// StartedMS is the exact request time for detail and the hour start for totals.
type UsageRow struct {
	UsageHour
	StartedMS int64
	UsageJSON *string
	Detail    bool
}

// run both streams in one read snapshot. the visitor must not issue another
// query on the transaction while the cursor is open.
func (tx *Tx) StreamUsage(q UsageFilter, visit func(UsageRow) error) error {
	if !tx.readOnly {
		return ErrInvalid
	}
	err := streamRows(tx.usageQuery(q, true), func(row UsageLedger) error {
		return visit(UsageRow{UsageHour: usageSample(row), StartedMS: row.StartedMS, UsageJSON: row.UsageJSON, Detail: true})
	})
	if err != nil {
		return err
	}
	return streamRows(tx.usageQuery(q, false), func(hour UsageHour) error {
		return visit(UsageRow{UsageHour: hour, StartedMS: hour.HourMS})
	})
}

func streamRows[T any](db *gorm.DB, visit func(T) error) error {
	rows, err := db.Rows()
	if err != nil {
		return publicError(err)
	}
	defer rows.Close()
	for rows.Next() {
		var row T
		if err := db.ScanRows(rows, &row); err != nil {
			return publicError(err)
		}
		if err := visit(row); err != nil {
			return publicError(err)
		}
	}
	return publicError(rows.Err())
}

func (tx *Tx) FirstUsage(org int64, owner LongKey, ids []Label) (map[Label]int64, error) {
	first := make(map[Label]int64)
	if len(ids) == 0 {
		return first, nil
	}
	q := UsageFilter{OrgID: org, OwnerSub: owner, ConversationIDs: ids}
	for _, ledger := range []bool{true, false} {
		db := tx.usageQuery(q, ledger).Group("conversation_id")
		if ledger {
			db = db.Select("conversation_id, MIN(started_ms) AS stamp")
		} else {
			db = db.Select("conversation_id, MIN(hour_ms) AS stamp")
		}
		var rows []struct {
			ConversationID Label
			Stamp          int64
		}
		if err := db.Find(&rows).Error; err != nil {
			return nil, publicError(err)
		}
		for _, r := range rows {
			if old, ok := first[r.ConversationID]; !ok || r.Stamp < old {
				first[r.ConversationID] = r.Stamp
			}
		}
	}
	return first, nil
}

type RecentModel struct {
	ProviderKind, RequestedModel, ReportedModel, CostSource string
	Stamp                                                   int64
	RequestID                                               ID
}

func (tx *Tx) RecentModels(org int64) ([]RecentModel, error) {
	const limit = 500
	var detail, hours []RecentModel
	err := tx.db.Model(&UsageLedger{}).Where("org_id = ?", org).
		Select("provider_kind, requested_model, reported_model, cost_source, started_ms AS stamp, request_id").
		Order("started_ms DESC, request_id DESC").Limit(limit).Find(&detail).Error
	if err != nil {
		return nil, publicError(err)
	}
	err = tx.db.Model(&UsageHour{}).Where("org_id = ?", org).
		Select("provider_kind, requested_model, reported_model, cost_source, hour_ms AS stamp").
		Order("hour_ms DESC, dims_key").Limit(limit).Find(&hours).Error
	if err != nil {
		return nil, publicError(err)
	}
	all := append(detail, hours...)
	slices.SortStableFunc(all, func(a, b RecentModel) int {
		return cmp.Or(cmp.Compare(b.Stamp, a.Stamp), cmp.Compare(b.RequestID, a.RequestID))
	})
	return all[:min(len(all), limit)], nil
}
