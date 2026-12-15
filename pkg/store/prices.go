package store

import (
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (tx *Tx) PricesEnabled(org int64) (bool, error) {
	var settings PriceSettings
	err := tx.db.Where("org_id = ?", org).Take(&settings).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return true, nil
	}
	return settings.Enabled, publicError(err)
}

func (tx *Tx) PutPriceSettings(settings PriceSettings) error {
	return publicError(tx.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "org_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"enabled"}),
	}).Create(&settings).Error)
}

func (tx *Tx) PriceOverrides(org int64) ([]PriceOverride, error) {
	var rows []PriceOverride
	err := tx.db.Where("org_id = ?", org).Find(&rows).Error
	return rows, publicError(err)
}

func (tx *Tx) HasPriceOverride(org int64, provider Label, model LongKey) (bool, error) {
	var n int64
	err := tx.db.Model(&PriceOverride{}).Where("org_id = ? AND provider = ? AND model = ?", org, provider, model).Count(&n).Error
	return n != 0, publicError(err)
}

func (tx *Tx) PutPriceOverride(row PriceOverride) error {
	return publicError(tx.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "org_id"}, {Name: "provider"}, {Name: "model"}},
		DoUpdates: clause.AssignmentColumns([]string{"rates", "applies_from"}),
	}).Create(&row).Error)
}

func (tx *Tx) DeletePriceOverride(org int64, provider Label, model LongKey) error {
	return publicError(tx.db.Where("org_id = ? AND provider = ? AND model = ?", org, provider, model).Delete(&PriceOverride{}).Error)
}

func (tx *Tx) PriceCatalog(installation ID, withPayload bool) (PriceCatalog, bool, error) {
	var cat PriceCatalog
	db := tx.db.Where("installation_id = ?", installation)
	if !withPayload {
		db = db.Omit("payload")
	}
	err := db.Take(&cat).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return PriceCatalog{}, false, nil
	}
	return cat, err == nil, publicError(err)
}

// an empty payload denotes a not-modified response. a stale refresh must
// neither change the catalog nor create a snapshot of its own payload.
func (tx *Tx) PutPriceCatalog(cat PriceCatalog, previousMS int64) (bool, error) {
	// mysql reports a matched row even for a no-op conflict. establish the
	// initial version first so only the conditional update decides success.
	if previousMS == 0 && cat.Payload != "" {
		initial := PriceCatalog{InstallationID: cat.InstallationID}
		if err := tx.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&initial).Error; err != nil {
			return false, publicError(err)
		}
	}
	db := tx.db.Model(&PriceCatalog{}).
		Where("installation_id = ? AND fetched_ms = ?", cat.InstallationID, previousMS)
	if cat.Payload == "" {
		db = db.Omit("payload")
	}
	result := db.Select("fetched_ms", "expires_ms", "etag", "modified", "payload").Updates(&cat)
	return result.RowsAffected == 1, publicError(result.Error)
}

func priceDay(ms int64) int64 {
	return time.UnixMilli(ms).UTC().Truncate(24 * time.Hour).UnixMilli()
}

// pin the first catalog used on a utc day. a late request cannot backfill
// an earlier day from a later catalog.
func (tx *Tx) SnapshotPrices(installation ID, atMS int64) error {
	day := priceDay(atMS)
	var snapshot PriceSnapshot
	err := tx.db.Select("day_ms").Where("installation_id = ? AND day_ms = ?", installation, day).Take(&snapshot).Error
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return publicError(err)
	}
	var cat PriceCatalog
	err = tx.db.Select("payload").Where("installation_id = ? AND fetched_ms < ?", installation, day+86400000).Take(&cat).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return publicError(err)
	}
	snapshot = PriceSnapshot{InstallationID: installation, DayMS: day, Payload: cat.Payload}
	return publicError(tx.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&snapshot).Error)
}

func unpricedDays(db *gorm.DB, days map[int64]bool) error {
	rows, err := db.Where("cost_usd_micro IS NULL OR cost_usd_micro = 0").Rows()
	if err != nil {
		return publicError(err)
	}
	defer rows.Close()
	for rows.Next() {
		var ms int64
		if err := rows.Scan(&ms); err != nil {
			return publicError(err)
		}
		days[priceDay(ms)] = true
	}
	return publicError(rows.Err())
}

// visit only the snapshots needed for this report, in chronological order.
// a request before the first snapshot uses the earliest available price.
func (tx *Tx) PriceHistory(installation ID, q UsageFilter, visit func(PriceSnapshot) error) error {
	if !tx.readOnly {
		return ErrInvalid
	}
	days := make(map[int64]bool)
	if err := unpricedDays(tx.usageQuery(q, true).Distinct("started_ms"), days); err != nil {
		return err
	}
	if err := unpricedDays(tx.usageQuery(q, false).Distinct("hour_ms"), days); err != nil || len(days) == 0 {
		return err
	}
	var available []int64
	err := tx.db.Model(&PriceSnapshot{}).Where("installation_id = ?", installation).Order("day_ms").Pluck("day_ms", &available).Error
	if err != nil || len(available) == 0 {
		return publicError(err)
	}
	var selected []int64
	for day := range days {
		i, exact := slices.BinarySearch(available, day)
		if !exact && i > 0 {
			i--
		}
		selected = append(selected, available[i])
	}
	slices.Sort(selected)
	for batch := range slices.Chunk(slices.Compact(selected), usageBatch) {
		db := tx.db.Model(&PriceSnapshot{}).Where("installation_id = ? AND day_ms IN ?", installation, batch).Order("day_ms")
		if err := streamRows(db, visit); err != nil {
			return err
		}
	}
	return nil
}
