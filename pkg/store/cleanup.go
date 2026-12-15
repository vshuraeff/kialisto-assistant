package store

import (
	"context"

	"gorm.io/gorm"
	"gorm.io/gorm/migrator"
)

// Cleanup removes one offline SQL installation across all organizations.
// Stop all writers first. MySQL can commit individual drops before an error.
func Cleanup(ctx context.Context, c Config, id string) error {
	// Probe mode never creates or upgrades tables on the wrong target.
	s, err := openSQL(ctx, c, true)
	if err != nil {
		return err
	}
	defer s.Close()
	err = s.withSchemaLock(s.db.WithContext(ctx), func(db *gorm.DB) error {
		row, err := s.readInstallation(db, false)
		if err != nil {
			return err
		}
		if string(row.ID) != id || row.Version != int64(len(migrations)) {
			return ErrSchema
		}

		// The generic migrator keeps foreign key checks on and omits CASCADE.
		// Drop the installation marker last so MySQL can retry after a partial drop.
		m := migrator.Migrator{Config: migrator.Config{DB: db, Dialector: db.Dialector}}
		for _, model := range models() {
			if err := m.DropTable(model); err != nil {
				return err
			}
		}
		return nil
	})
	return publicError(err)
}
