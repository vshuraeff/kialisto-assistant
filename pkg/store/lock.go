package store

import (
	"context"
	"time"

	"gorm.io/gorm"
)

func (s *Store) withSchemaLock(db *gorm.DB, fn func(*gorm.DB) error) error {
	switch s.kind {
	case MySQL:
		return db.Connection(func(conn *gorm.DB) (err error) {
			// mysql locks belong to the connection. hash the database name to fit the 64-byte limit.
			conn = conn.Session(&gorm.Session{NewDB: true})
			var locked int
			// cold DDL can take over ten seconds. the caller's context can stop the wait earlier.
			if err = conn.Raw("SELECT GET_LOCK(SHA2(CONCAT('kialisto:', DATABASE()), 256), ?)", 45).Scan(&locked).Error; err != nil {
				return err
			}
			if locked != 1 {
				return ErrBusy
			}
			defer func() {
				ctx, cancel := context.WithTimeout(context.WithoutCancel(conn.Statement.Context), 5*time.Second)
				defer cancel()
				var released int
				if conn.WithContext(ctx).Raw("SELECT RELEASE_LOCK(SHA2(CONCAT('kialisto:', DATABASE()), 256))").Scan(&released).Error != nil || released != 1 {
					if err == nil {
						err = ErrBusy
					}
				}
			}()
			return fn(conn)
		})
	case Postgres:
		return db.Transaction(func(tx *gorm.DB) error {
			if err := tx.Exec("SELECT pg_advisory_xact_lock(?)", 1397244233).Error; err != nil {
				return err
			}
			return fn(tx)
		})
	default:
		// the registry mutex already serializes memory creation.
		return db.Transaction(fn)
	}
}
