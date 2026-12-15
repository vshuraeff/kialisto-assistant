package store

import (
	"maps"
	"slices"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// prepare the digest outside Write. supply the verified caller independently.
func (tx *Tx) Archive(org int64, sub LongKey, d ChatDigest, version int64) error {
	if d.OrgID != org || d.OwnerSub != sub {
		return ErrRecordMissing
	}
	if d.DeletedMS <= 0 {
		return ErrInvalid
	}
	live := tx.db.Model(&Conversation{}).Where("org_id = ? AND scope = 'user' AND owner_sub = ? AND id = ? AND archived_ms = 0 AND version = ?",
		org, sub, d.ConversationID, version).Session(&gorm.Session{})
	var c Conversation
	if err := recordResult(live.Clauses(clause.Locking{Strength: "UPDATE"}).Select("usage_id", "title").Find(&c), ErrRecordConflict); err != nil {
		return err
	}
	if err := recordResult(live.Updates(map[string]any{"archived_ms": d.DeletedMS, "version": gorm.Expr("version + 1")}), ErrRecordConflict); err != nil {
		return err
	}
	d.Title, d.UsageID = c.Title, c.UsageID
	return recordResult(tx.db.Create(&d), ErrDatabase)
}

func (tx *Tx) archived(org int64, owner LongKey, id ID, ms int64) *gorm.DB {
	return tx.db.Model(&Conversation{}).Where("org_id = ? AND owner_sub = ? AND scope = 'user' AND id = ? AND archived_ms = ? AND archived_ms > 0", org, owner, id, ms)
}

func (tx *Tx) ArchivedConversation(org int64, owner LongKey, id ID, ms int64) (Conversation, error) {
	var c Conversation
	err := recordResult(tx.archived(org, owner, id, ms).Find(&c), ErrRecordMissing)
	return c, err
}

func (tx *Tx) deleteDigest(org int64, owner LongKey, id ID, ms int64) error {
	q := tx.db.Where("org_id = ? AND owner_sub = ? AND conversation_id = ? AND deleted_ms = ?", org, owner, id, ms)
	return recordResult(q.Delete(&ChatDigest{}), ErrRecordMissing)
}

// the caller checks retention. lock the content before changing the digest.
func (tx *Tx) Restore(org int64, owner LongKey, id ID, ms, updatedUS int64) error {
	q := tx.archived(org, owner, id, ms).Clauses(clause.Locking{Strength: "UPDATE"})
	if err := recordResult(q.Select("id").Find(&Conversation{}), ErrRecordMissing); err != nil {
		return err
	}
	if err := tx.deleteDigest(org, owner, id, ms); err != nil {
		return err
	}
	return recordResult(tx.archived(org, owner, id, ms).Updates(map[string]any{
		"archived_ms": 0, "updated_at": updatedUS, "version": gorm.Expr("version + 1"),
	}), ErrRecordMissing)
}

// a digest can outlive the content removed by PurgeExpired.
func (tx *Tx) DeleteArchived(org int64, owner LongKey, id ID, ms int64) error {
	if _, err := tx.removeArchives(org, tx.archived(org, owner, id, ms), 0); err != nil {
		return err
	}
	return tx.deleteDigest(org, owner, id, ms)
}

// run in its own Write after rollup. lock records before owner counters,
// as for permanent deletion. keep digests for usage labels.
func (tx *Tx) PurgeExpired(org, cutoffMS int64) (int, error) {
	// a locking expiry scan on InnoDB can lock the secondary index before
	// the primary key, in reverse order to Restore. lock by primary key only.
	var candidates []ID
	err := tx.db.Model(&Conversation{}).Where("org_id = ? AND scope = 'user' AND archived_ms > 0 AND archived_ms < ?", org, cutoffMS).
		Order("archived_ms, id").Limit(256).Pluck("id", &candidates).Error
	if err != nil || len(candidates) == 0 {
		return 0, publicError(err)
	}
	q := tx.db.Model(&Conversation{}).Where("org_id = ? AND id IN ?", org, candidates).Order("id")
	return tx.removeArchives(org, q, cutoffMS)
}

func (tx *Tx) removeArchives(org int64, q *gorm.DB, cutoffMS int64) (int, error) {
	var rows []struct {
		ID         ID
		OwnerSub   LongKey
		ArchivedMS int64
		Size       int64
	}
	err := q.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id, owner_sub, archived_ms, " + chatCharge + " AS size").Find(&rows).Error
	if err != nil {
		return 0, publicError(err)
	}
	ids := make([]ID, 0, len(rows))
	totals := make(map[LongKey]PrivateUsage)
	for _, row := range rows {
		// a candidate may have been restored or archived again before the lock.
		if row.OwnerSub == "" || row.ArchivedMS <= 0 || (cutoffMS > 0 && row.ArchivedMS >= cutoffMS) {
			continue
		}
		ids = append(ids, row.ID)
		u := totals[row.OwnerSub]
		u.Conversations++
		u.Bytes += row.Size
		totals[row.OwnerSub] = u
	}
	if len(ids) == 0 {
		return 0, nil
	}
	result := tx.db.Where("org_id = ? AND id IN ?", org, ids).Delete(&Conversation{})
	if result.Error != nil {
		return 0, publicError(result.Error)
	}
	if result.RowsAffected != int64(len(ids)) {
		return 0, ErrRecordConflict
	}
	// concurrent batches must acquire the counter locks in the same order.
	for _, owner := range slices.Sorted(maps.Keys(totals)) {
		u := totals[owner]
		if err := tx.changeUsage(org, owner, -u.Conversations, -u.Bytes); err != nil {
			return 0, err
		}
	}
	return len(ids), nil
}

type DigestItem struct {
	ChatDigest
	HasContent bool `gorm:"-"`
}

// pass a zero cursor for the first page. request one extra item for lookahead.
func (tx *Tx) DigestPage(org int64, owner LongKey, cutoffMS, cursorMS int64, cursorID ID, limit int) ([]DigestItem, int64, error) {
	if limit <= 0 {
		return nil, 0, ErrInvalid
	}
	q := tx.db.Model(&ChatDigest{}).Where("org_id = ? AND owner_sub = ?", org, owner)
	var count int64
	if err := q.Session(&gorm.Session{}).Count(&count).Error; err != nil {
		return nil, 0, publicError(err)
	}
	if cursorMS != 0 {
		q = q.Where("(deleted_ms < ? OR (deleted_ms = ? AND conversation_id > ?))", cursorMS, cursorMS, cursorID)
	}
	var page []DigestItem
	if err := q.Order("deleted_ms DESC, conversation_id").Limit(limit).Find(&page).Error; err != nil {
		return nil, 0, publicError(err)
	}
	ids := make([]ID, 0, len(page))
	for _, d := range page {
		if d.DeletedMS >= cutoffMS {
			ids = append(ids, d.ConversationID)
		}
	}
	if len(ids) > 0 {
		var retained []Conversation
		err := tx.db.Select("id", "archived_ms").Where("org_id = ? AND scope = 'user' AND owner_sub = ? AND id IN ? AND archived_ms > 0", org, owner, ids).Find(&retained).Error
		if err != nil {
			return nil, 0, publicError(err)
		}
		times := make(map[ID]int64, len(retained))
		for _, c := range retained {
			times[c.ID] = c.ArchivedMS
		}
		for i, d := range page {
			page[i].HasContent = times[d.ConversationID] == d.DeletedMS
		}
	}
	return page, count, nil
}

type UsageLabel struct {
	ID        ID
	Title     string
	Digest    string
	DeletedMS int64
}

// newest digest wins each tie until a live private chat supplies the label.
func (tx *Tx) UsageLabels(org int64, owner LongKey, usageIDs []string) (map[string]UsageLabel, error) {
	labels := make(map[string]UsageLabel, len(usageIDs))
	if len(usageIDs) == 0 {
		return labels, nil
	}
	var deleted []ChatDigest
	err := tx.db.Select("usage_id", "title", "digest", "deleted_ms").
		Where("org_id = ? AND owner_sub = ? AND usage_id IN ?", org, owner, usageIDs).
		Order("deleted_ms, conversation_id").Find(&deleted).Error
	if err != nil {
		return nil, publicError(err)
	}
	for _, d := range deleted {
		labels[d.UsageID] = UsageLabel{Title: d.Title, Digest: d.Digest, DeletedMS: d.DeletedMS}
	}
	var live []Conversation
	err = tx.db.Select("usage_id", "id", "title").
		Where("org_id = ? AND owner_sub = ? AND scope = 'user' AND archived_ms = 0 AND usage_id IN ?", org, owner, usageIDs).
		Order("updated_at, id").Find(&live).Error
	if err != nil {
		return nil, publicError(err)
	}
	for _, c := range live {
		labels[c.UsageID] = UsageLabel{ID: c.ID, Title: c.Title}
	}
	return labels, nil
}
