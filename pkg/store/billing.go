package store

import (
	"errors"
	"slices"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// claim in a short write transaction before the network request. the
// returned time is the current deadline, including when another worker won.
func (tx *Tx) ClaimBilling(next BillingSync, nowMS int64) (int64, bool, error) {
	// the empty owner is the organization lock, including for the first claim.
	err := tx.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "org_id"}, {Name: "owner_sub"}},
		DoUpdates: clause.AssignmentColumns([]string{"owner_sub"}),
	}).Create(&PrivateUsage{OrgID: next.OrgID}).Error
	if err != nil {
		return 0, false, publicError(err)
	}
	var old BillingSync
	err = tx.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("org_id = ? AND provider = ?", next.OrgID, next.Provider).Take(&old).Error
	next.CheckedMS, next.RefreshedMS, next.Status = 0, 0, "running"
	if errors.Is(err, gorm.ErrRecordNotFound) {
		err = tx.db.Create(&next).Error
		return next.NextMS, err == nil, publicError(err)
	}
	if err != nil {
		return 0, false, publicError(err)
	}
	newScope := old.ScopeID != next.ScopeID && old.Revision < next.Revision
	if old.Revision > next.Revision || (old.NextMS > nowMS && !newScope) {
		return old.NextMS, false, nil
	}
	if old.ScopeID == next.ScopeID {
		next.CheckedMS, next.RefreshedMS = old.CheckedMS, old.RefreshedMS
	}
	err = tx.db.Model(&old).Select("scope_id", "revision", "next_ms", "checked_ms", "refreshed_ms", "status").Updates(&next).Error
	return next.NextMS, err == nil, publicError(err)
}

func (tx *Tx) billingClaim(claim BillingSync) *gorm.DB {
	return tx.db.Model(&BillingSync{}).Where("org_id = ? AND provider = ? AND next_ms = ? AND scope_id = ?",
		claim.OrgID, claim.Provider, claim.NextMS, claim.ScopeID)
}

// a failed fetch leaves the last complete window available.
func (tx *Tx) FailBilling(claim BillingSync, status string) error {
	return publicError(tx.billingClaim(claim).Update("status", status).Error)
}

// publish the completion times and the full window together. a superseded
// claim changes neither. the caller supplies one total per day and dimension.
func (tx *Tx) ReplaceBillingWindow(done BillingSync, costs []BillingCost) (bool, error) {
	result := tx.billingClaim(done).Select("checked_ms", "refreshed_ms", "status").Updates(&done)
	if result.Error != nil || result.RowsAffected != 1 {
		return false, publicError(result.Error)
	}
	err := tx.db.Where("org_id = ? AND provider = ?", done.OrgID, done.Provider).Delete(&BillingCost{}).Error
	if err != nil {
		return false, publicError(err)
	}
	for batch := range slices.Chunk(costs, 256) {
		rows := slices.Clone(batch)
		for i := range rows {
			r := &rows[i]
			r.OrgID, r.Provider = done.OrgID, done.Provider
			r.DimsKey = dimensionKey(r.Model, r.KeyID, r.WorkspaceID, r.Tier, r.CostType, r.TokenType)
		}
		if err := tx.db.CreateInBatches(&rows, len(rows)).Error; err != nil {
			return false, publicError(err)
		}
	}
	return true, nil
}

// read the sync state and costs in the same snapshot. a new scope cannot
// see the previous scope's window before its first successful refresh.
func (tx *Tx) ReadBilling(org int64, provider Label, scope string, fromMS, toMS int64, visit func(BillingCost) error) (BillingSync, error) {
	var sync BillingSync
	err := tx.db.Where("org_id = ? AND provider = ? AND scope_id = ?", org, provider, scope).Take(&sync).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return BillingSync{OrgID: org, Provider: provider, ScopeID: scope, Status: "running"}, nil
	}
	if err != nil || sync.CheckedMS == 0 {
		return sync, publicError(err)
	}
	db := tx.db.Model(&BillingCost{}).Where("org_id = ? AND provider = ? AND day_ms >= ? AND day_ms < ?", org, provider, fromMS, toMS)
	return sync, streamRows(db, visit)
}
