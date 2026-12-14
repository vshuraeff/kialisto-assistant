package store

import (
	"errors"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// append a step for each subsequent version. the installation row records
// only completed versions, including after an interrupted mysql DDL change.
var migrations = []func(*gorm.DB) error{createSchema}

func (s *Store) readInstallation(db *gorm.DB, resume bool) (Installation, error) {
	var rows []Installation
	if err := db.Limit(2).Find(&rows).Error; err != nil {
		return Installation{}, err
	}
	// mysql can stop after the last CREATE TABLE and before the first insert.
	// createSchema checks that all tables are empty before it resumes.
	if len(rows) == 0 && resume && s.kind == MySQL {
		return Installation{}, nil
	}
	if len(rows) != 1 {
		return Installation{}, ErrSchema
	}
	row := rows[0]
	if row.Version < 1 || row.Version > int64(len(migrations)) || uuid.Validate(string(row.ID)) != nil {
		return Installation{}, ErrSchema
	}
	if len(row.KeyCheck) != s.box.Overhead() {
		return Installation{}, ErrKey
	}
	if _, err := s.box.Open(nil, nil, row.KeyCheck, []byte(row.ID)); err != nil {
		return Installation{}, ErrKey
	}
	return row, nil
}

func (s *Store) probeInstallation(db *gorm.DB) error {
	// a direct lookup distinguishes a missing table from a failed metadata query.
	row, err := s.readInstallation(db, true)
	if err != nil && !missingTable(err) {
		return err
	}
	if row.Version != 0 {
		return nil
	}
	for _, model := range models() {
		if err := requireEmpty(db, model); err != nil && !missingTable(err) {
			return err
		}
	}
	return nil
}

func requireEmpty(db *gorm.DB, model any) error {
	var one []int
	if err := db.Model(model).Select("1").Limit(1).Find(&one).Error; err != nil {
		return err
	}
	if len(one) != 0 {
		return ErrSchema
	}
	return nil
}

func (s *Store) migrate(db *gorm.DB) error {
	var row Installation
	if db.Migrator().HasTable(&Installation{}) {
		var err error
		row, err = s.readInstallation(db, true)
		if err != nil {
			return err
		}
	}
	for row.Version < int64(len(migrations)) {
		if err := migrations[row.Version](db); err != nil {
			return err
		}
		if row.Version == 0 {
			row.ID = ID(uuid.NewString())
			row.Version = 1
			check, err := sealWithRandomNonce(s.box, nil, []byte(row.ID))
			if err != nil {
				return err
			}
			row.KeyCheck = check
			if err := db.Create(&row).Error; err != nil {
				return err
			}
		} else {
			result := db.Model(&Installation{}).Where("id = ? AND version = ?", row.ID, row.Version).Update("version", row.Version+1)
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected != 1 {
				return ErrSchema
			}
			row.Version++
		}
	}
	s.installation = string(row.ID)
	if s.kind == Memory {
		return nil
	}
	return checkAccess(db)
}

func createSchema(db *gorm.DB) error {
	// create installation last so a failed mysql DDL sequence can resume.
	for _, model := range models() {
		ddl := db
		if db.Name() == MySQL {
			ddl = db.Set("gorm:table_options", "ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin")
		}
		m := ddl.Migrator()
		if m.HasTable(model) {
			// never adopt populated tables if the installation marker was lost.
			if err := requireEmpty(db, model); err != nil {
				return err
			}
			stmt := &gorm.Statement{DB: db}
			if err := stmt.Parse(model); err != nil {
				return ErrSchema
			}
			for _, index := range stmt.Schema.ParseIndexes() {
				if !m.HasIndex(model, index.Name) {
					if err := m.CreateIndex(model, index.Name); err != nil {
						return err
					}
				}
			}
			continue
		}
		if err := m.CreateTable(model); err != nil {
			return err
		}
	}
	return nil
}

// use disposable keys outside real organizations. all inserts roll back.
func accessRows() []any {
	u := uuid.New()
	org := -int64(u.ID()) - 1
	id := ID(u.String())
	meta := RecordMeta{ID: id, Version: 1}
	record := Record{OrgID: org, Scope: "org", RecordMeta: meta}
	return []any{
		&PrivateUsage{OrgID: org},
		&Conversation{OrgID: org, Scope: "org", RecordMeta: meta},
		&Rule{Record: record},
		&Skill{OrgID: org, Scope: "org", RecordMeta: meta, Name: Label(id)},
		&Quickstart{Record: record},
		&MCPServer{Record: record},
		&ChatDigest{OrgID: org, OwnerSub: LongKey(id), ConversationID: id},
		&UsageLedger{OrgID: org, RequestID: id, OwnerSub: LongKey(id)},
		&UsageHour{OrgID: org, OwnerSub: LongKey(id), DimsKey: Label(id)},
		&UsageGap{OrgID: org},
		&PriceCatalog{InstallationID: id},
		&PriceSnapshot{InstallationID: id},
		&PriceOverride{OrgID: org},
		&PriceSettings{OrgID: org},
		&BillingSync{OrgID: org},
		&BillingCost{OrgID: org, DimsKey: Label(id)},
		&Installation{ID: id, Version: 1, KeyCheck: []byte{}},
	}
}

func checkAccess(db *gorm.DB) error {
	rollback := errors.New("end permission check")
	err := db.Transaction(func(tx *gorm.DB) error {
		for _, m := range accessRows() {
			if err := tx.Create(m).Error; err != nil {
				return err
			}
			stmt := &gorm.Statement{DB: tx}
			if err := stmt.Parse(m); err != nil {
				return ErrSchema
			}
			column := stmt.Schema.PrimaryFields[0].DBName
			if err := tx.Model(m).Select(stmt.Schema.DBNames).Where("1 = 0").Find(m).Error; err != nil {
				return err
			}
			if err := tx.Model(m).Where("1 = 0").UpdateColumn(column, clause.Column{Name: column}).Error; err != nil {
				return err
			}
			if err := tx.Where("1 = 0").Delete(m).Error; err != nil {
				return err
			}
		}
		return rollback
	})
	if err == rollback {
		return nil
	}
	return err
}
