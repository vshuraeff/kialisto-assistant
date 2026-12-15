package store

// take the owner or organization lock before counting for a new server.
func (tx *Tx) ServerCount(org int64, scope Label, owner LongKey) (int64, error) {
	var count int64
	err := tx.db.Model(&MCPServer{}).Where("org_id = ? AND scope = ? AND owner_sub = ?", org, scope, owner).Count(&count).Error
	return count, publicError(err)
}

func (tx *Tx) EnabledServer(org int64, sub LongKey, id ID) (MCPServer, error) {
	var row MCPServer
	q := tx.visibleRecords(org, sub, &row).Where("enabled AND id = ?", id)
	err := recordResult(q.Limit(1).Find(&row), ErrRecordMissing)
	return row, err
}

func (tx *Tx) EnabledServerIDs(org int64, sub LongKey, limit int) ([]ID, error) {
	if limit <= 0 {
		return nil, ErrInvalid
	}
	var ids []ID
	err := tx.visibleRecords(org, sub, &MCPServer{}).Where("enabled").Order("updated_at DESC, id").Limit(limit).Pluck("id", &ids).Error
	return ids, publicError(err)
}
