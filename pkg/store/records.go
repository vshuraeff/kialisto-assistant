package store

import (
	"encoding/json"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrRecordMissing  = &failure{"not_found", "record not found"}
	ErrRecordConflict = &failure{"conflict", "record version conflict"}
)

// record rows are pointers to Conversation, Rule, Skill, Quickstart or MCPServer.
type RecordRow interface {
	recordInfo() recordInfo
}

type recordInfo struct {
	org    int64
	scope  Label
	owner  LongKey
	meta   *RecordMeta
	charge string
}

// the 32 fixed bytes cover org, version and the two timestamps.
// enabled costs one byte. archive and usage labels do not change the charge.
const baseCharge = "32 + OCTET_LENGTH(id) + OCTET_LENGTH(scope) + OCTET_LENGTH(owner_sub)"
const chatCharge = baseCharge + " + OCTET_LENGTH(title) + OCTET_LENGTH(mode) + OCTET_LENGTH(entries)"

const chargeSelect = "created_at, " + baseCharge

func (r *Conversation) recordInfo() recordInfo {
	return recordInfo{r.OrgID, r.Scope, r.OwnerSub, &r.RecordMeta, "created_at, " + chatCharge + " AS size"}
}
func (r *Rule) recordInfo() recordInfo {
	return recordInfo{r.OrgID, r.Scope, r.OwnerSub, &r.RecordMeta, chargeSelect + " + OCTET_LENGTH(name) + OCTET_LENGTH(content) + 1 AS size"}
}
func (r *Skill) recordInfo() recordInfo {
	return recordInfo{r.OrgID, r.Scope, r.OwnerSub, &r.RecordMeta, chargeSelect + " + OCTET_LENGTH(name) + OCTET_LENGTH(description) + OCTET_LENGTH(content) + 1 AS size"}
}
func (r *Quickstart) recordInfo() recordInfo {
	return recordInfo{r.OrgID, r.Scope, r.OwnerSub, &r.RecordMeta, chargeSelect + " + OCTET_LENGTH(title) + OCTET_LENGTH(description) + OCTET_LENGTH(prompt) + OCTET_LENGTH(mode) AS size"}
}
func (r *MCPServer) recordInfo() recordInfo {
	return recordInfo{r.OrgID, r.Scope, r.OwnerSub, &r.RecordMeta, chargeSelect + " + OCTET_LENGTH(name) + OCTET_LENGTH(url) + OCTET_LENGTH(headers) + OCTET_LENGTH(approvals) + 1 AS size"}
}

func recordResult(result *gorm.DB, missing error) error {
	if result.Error != nil {
		return publicError(result.Error)
	}
	if result.RowsAffected != 1 {
		return missing
	}
	return nil
}

func (tx *Tx) visibleRecords(org int64, sub LongKey, row RecordRow) *gorm.DB {
	q := tx.db.Model(row).Where("org_id = ? AND (scope = 'org' OR (scope = 'user' AND owner_sub = ?))", org, sub)
	if _, chat := row.(*Conversation); chat {
		q = q.Where("archived_ms = 0")
	}
	return q
}

// pass an empty destination. lock the row in Write before a read-modify-write.
func (tx *Tx) GetRecord(org int64, sub LongKey, id ID, lock bool, dst RecordRow) error {
	q := tx.visibleRecords(org, sub, dst).Where("id = ?", id)
	if lock {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	return recordResult(q.Limit(1).Find(dst), ErrRecordMissing)
}

// visit sees one row at a time in dst. copy it before the next visit.
// keep the callback free of database calls while the cursor is open.
func (tx *Tx) ListRecords(org int64, sub LongKey, scope Label, dst RecordRow, visit func() error) error {
	q := tx.visibleRecords(org, sub, dst)
	if scope != "" {
		q = q.Where("scope = ?", scope)
	}
	if _, chat := dst.(*Conversation); chat {
		q = q.Omit("entries")
	}
	rows, err := q.Order("updated_at DESC, id").Rows()
	if err != nil {
		return publicError(err)
	}
	defer rows.Close()
	for rows.Next() {
		if err := tx.db.ScanRows(rows, dst); err != nil {
			return publicError(err)
		}
		if err := visit(); err != nil {
			return err
		}
	}
	return publicError(rows.Err())
}

func prepareRecord(row RecordRow) error {
	c, ok := row.(*Conversation)
	if !ok {
		return nil
	}
	if c.ArchivedMS != 0 {
		return ErrInvalid
	}
	// decode only the first entry, even for a long chat.
	var first [1]struct {
		UsageID string `json:"usageId"`
	}
	if err := json.Unmarshal([]byte(c.Entries), &first); err != nil {
		return ErrInvalid
	}
	c.UsageID = first[0].UsageID
	if c.UsageID == "" {
		c.UsageID = string(c.ID)
	}
	return nil
}

// for a create, take the owner or organization lock before checking limits.
// supply the id and timestamps and check Quota again before commit.
func (tx *Tx) InsertRecord(row RecordRow) error {
	if err := prepareRecord(row); err != nil {
		return err
	}
	r := row.recordInfo()
	if r.scope == "user" {
		if err := tx.LockOwner(r.org, r.owner); err != nil {
			return err
		}
	}
	r.meta.Version = 1
	if err := recordResult(tx.db.Create(row), ErrDatabase); err != nil {
		return err
	}
	return tx.chargeRecord(r.owner, row, 0, 1)
}

// scope and owner must match the stored identity in addition to caller visibility.
func (tx *Tx) currentRecord(sub LongKey, row RecordRow) *gorm.DB {
	r := row.recordInfo()
	return tx.visibleRecords(r.org, sub, row).
		Where("scope = ? AND owner_sub = ? AND id = ? AND version = ?", r.scope, r.owner, r.meta.ID, r.meta.Version)
}

// pass the verified caller separately. updates preserve the stored identity
// and creation time. the caller checks permissions for shared records.
func (tx *Tx) UpdateRecord(org int64, sub LongKey, row RecordRow) error {
	if err := prepareRecord(row); err != nil {
		return err
	}
	r := row.recordInfo()
	before, err := tx.lockRecord(org, sub, row)
	if err != nil {
		return err
	}
	q := tx.currentRecord(sub, row)
	r.meta.Version++
	result := q.Select("*").Omit("org_id", "id", "scope", "owner_sub", "created_at", "archived_ms").Updates(row)
	if err := recordResult(result, ErrRecordConflict); err != nil {
		return err
	}
	return tx.chargeRecord(sub, row, before, 0)
}

// use the same verified caller and lock order as UpdateRecord.
func (tx *Tx) DeleteRecord(org int64, sub LongKey, row RecordRow) error {
	before, err := tx.lockRecord(org, sub, row)
	if err != nil {
		return err
	}
	if err := recordResult(tx.currentRecord(sub, row).Delete(row), ErrRecordConflict); err != nil {
		return err
	}
	return tx.chargeRecord(sub, row, before, -1)
}
