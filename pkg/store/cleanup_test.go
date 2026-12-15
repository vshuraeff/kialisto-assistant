package store

import (
	"bytes"
	"slices"
	"testing"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

type foreignRow struct {
	ID int64 `gorm:"primaryKey;autoIncrement:false"`
}

func (foreignRow) TableName() string { return "kialisto_unrelated" }

func TestCleanup(t *testing.T) {
	c := testConfig(t)
	ctx := t.Context()
	if c.Kind == Memory {
		if Cleanup(ctx, c, uuid.NewString()) != ErrInvalid {
			t.Fatal("accepted memory")
		}
		return
	}
	s := mustOpen(t, c)
	id := s.InstallationID()
	db := s.db.WithContext(ctx)
	m := db.Migrator()
	if m.CreateTable(&foreignRow{}) != nil {
		t.Fatal("create unrelated table")
	}
	defer m.DropTable(&foreignRow{})
	if err := db.Create(&foreignRow{ID: 42}).Error; err != nil {
		t.Fatal("create unrelated row", Class(err))
	}
	tables := func() []string {
		t.Helper()
		names, err := m.GetTables()
		if err != nil {
			t.Fatal("list tables", Class(err))
		}
		slices.Sort(names)
		return names
	}
	before := tables()
	refused := func(err error, class string) {
		t.Helper()
		if Class(err) != class || !slices.Equal(before, tables()) {
			t.Fatal("cleanup refusal", Class(err))
		}
	}
	refused(Cleanup(ctx, c, uuid.NewString()), "schema")
	wrong := c
	wrong.Key = bytes.Repeat([]byte{43}, 32)
	refused(Cleanup(ctx, wrong, id), "key")
	version := func(v int64) {
		t.Helper()
		result := db.Model(&Installation{}).Where("id = ?", id).Update("version", v)
		if result.Error != nil || result.RowsAffected != 1 {
			t.Fatal("set version")
		}
	}
	version(int64(len(migrations)) + 1)
	refused(Cleanup(ctx, c, id), "schema")
	version(int64(len(migrations)))

	if err := Cleanup(ctx, c, id); err != nil {
		t.Fatal("cleanup", Class(err))
	}
	after := tables()
	if len(before)-len(after) != 17 {
		t.Fatal("unexpected number of dropped tables")
	}
	for _, model := range models() {
		stmt := &gorm.Statement{DB: db}
		if stmt.Parse(model) != nil || !slices.Contains(before, stmt.Table) || slices.Contains(after, stmt.Table) {
			t.Fatalf("unexpected table state for %T", model)
		}
	}
	before = after
	refused(Cleanup(ctx, c, id), "schema")
	if db.First(&foreignRow{}, 42).Error != nil {
		t.Fatal("unrelated row missing")
	}
}
