package store

import (
	"database/sql/driver"
	"strconv"

	"gorm.io/gorm"
	"gorm.io/gorm/schema"
)

// impose the same byte limits on indexed strings on every backend.
type ID string
type Label string
type LongKey string

const (
	idSize      = 36
	labelSize   = 64
	longKeySize = 512
)

func keyValue(s string, limit int) (driver.Value, error) {
	if len(s) > limit {
		return nil, ErrInvalid
	}
	return s, nil
}

func keyType(db *gorm.DB, limit int) string {
	if db.Name() == "mysql" {
		return "varchar(" + strconv.Itoa(limit) + ")"
	}
	return "text"
}

func (v ID) Value() (driver.Value, error)      { return keyValue(string(v), idSize) }
func (v Label) Value() (driver.Value, error)   { return keyValue(string(v), labelSize) }
func (v LongKey) Value() (driver.Value, error) { return keyValue(string(v), longKeySize) }

func (ID) GormDBDataType(db *gorm.DB, _ *schema.Field) string      { return keyType(db, idSize) }
func (Label) GormDBDataType(db *gorm.DB, _ *schema.Field) string   { return keyType(db, labelSize) }
func (LongKey) GormDBDataType(db *gorm.DB, _ *schema.Field) string { return keyType(db, longKeySize) }
