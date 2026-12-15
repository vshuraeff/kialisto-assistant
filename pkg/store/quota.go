package store

import (
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// lock an existing record before LockOwner. only creates take LockOwner or
// LockOrganization first, before the quota or server count check.
func (tx *Tx) LockOwner(org int64, owner LongKey) error {
	return publicError(tx.db.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "org_id"}, {Name: "owner_sub"}},
		DoUpdates: clause.Assignments(map[string]any{
			"bytes": clause.Column{Table: clause.CurrentTable, Name: "bytes"},
		}),
	}).Create(&PrivateUsage{OrgID: org, OwnerSub: owner}).Error)
}

// the empty subject serializes shared creates. exclude it from private totals.
func (tx *Tx) LockOrganization(org int64) error {
	return tx.LockOwner(org, "")
}

// record mutations return ErrDatabase if a charge would make either counter
// negative. return that error from Write to roll back the entire mutation.
func (tx *Tx) Quota(org int64, owner LongKey) (PrivateUsage, error) {
	u := PrivateUsage{OrgID: org, OwnerSub: owner}
	err := tx.db.Where("org_id = ? AND owner_sub = ?", org, owner).Limit(1).Find(&u).Error
	return u, publicError(err)
}

func (tx *Tx) lockRecord(org int64, sub LongKey, row RecordRow) (int64, error) {
	r := row.recordInfo()
	if r.org != org {
		return 0, ErrRecordMissing
	}
	var stored struct {
		CreatedUS int64 `gorm:"column:created_at"`
		Size      int64
	}
	q := tx.currentRecord(sub, row).Clauses(clause.Locking{Strength: "UPDATE"}).Select(r.charge)
	if err := recordResult(q.Find(&stored), ErrRecordConflict); err != nil {
		return 0, err
	}
	r.meta.CreatedUS = stored.CreatedUS
	if r.scope == "user" {
		return stored.Size, tx.LockOwner(r.org, r.owner)
	}
	return stored.Size, nil
}

func (tx *Tx) chargeRecord(sub LongKey, row RecordRow, before, count int64) error {
	r := row.recordInfo()
	if r.scope == "org" {
		return nil
	}
	var after int64
	if count >= 0 {
		var stored struct{ Size int64 }
		if err := recordResult(tx.currentRecord(sub, row).Select(r.charge).Find(&stored), ErrDatabase); err != nil {
			return err
		}
		after = stored.Size
	}
	if _, chat := row.(*Conversation); !chat {
		count = 0
	}
	return tx.changeUsage(r.org, r.owner, count, after-before)
}

func (tx *Tx) changeUsage(org int64, owner LongKey, count, bytes int64) error {
	// mysql reports zero changed rows for a same-size edit.
	if bytes == 0 && count == 0 {
		return nil
	}
	change := tx.db.Model(&PrivateUsage{}).Where("org_id = ? AND owner_sub = ? AND conversations >= ? AND bytes >= ?", org, owner, -count, -bytes).
		Updates(map[string]any{"conversations": gorm.Expr("conversations + ?", count), "bytes": gorm.Expr("bytes + ?", bytes)})
	if err := recordResult(change, ErrDatabase); err != nil {
		return err
	}
	if bytes < 0 {
		return publicError(tx.db.Where("org_id = ? AND owner_sub = ? AND bytes = 0 AND conversations = 0", org, owner).Delete(&PrivateUsage{}).Error)
	}
	return nil
}
