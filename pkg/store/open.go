package store

import (
	"context"
	"crypto/cipher"
	"database/sql"
	"sync/atomic"
	"time"

	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"gorm.io/gorm/schema"
)

type Store struct {
	db           *gorm.DB
	pool         *sql.DB
	anchor       *sql.Conn
	memorySlot   chan struct{}
	heldSince    atomic.Pointer[time.Time]
	kind         string
	box          cipher.AEAD
	installation string
}

func (s *Store) InstallationID() string { return s.installation }

func (s *Store) Close() error {
	if s.kind == Memory {
		return nil
	}
	return publicError(s.pool.Close())
}

func Open(ctx context.Context, c Config) (*Store, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.Kind == Memory {
		return openMemory(ctx, c.MemoryName)
	}
	return openSQL(ctx, c, false)
}

// Probe checks connectivity and any existing installation without creating tables.
func Probe(ctx context.Context, c Config) error {
	if c.Kind == Memory {
		return ctx.Err()
	}
	s, err := openSQL(ctx, c, true)
	if err != nil {
		return err
	}
	return s.Close()
}

func openSQL(ctx context.Context, c Config, probe bool) (*Store, error) {
	if c.Kind != Postgres && c.Kind != MySQL {
		return nil, ErrInvalid
	}
	conn, err := c.connection()
	if err != nil {
		return nil, err
	}
	box, err := newCipher(c.Key)
	if err != nil {
		return nil, err
	}
	var pool *sql.DB
	var dialect gorm.Dialector
	if c.Kind == Postgres {
		pool, err = postgresPool(c, conn)
		dialect = postgres.New(postgres.Config{Conn: pool, WithoutReturning: true})
	} else {
		pool, err = mysqlPool(c, conn)
		dialect = mysql.New(mysql.Config{Conn: pool, SkipInitializeWithVersion: true})
	}
	if err != nil {
		return nil, err
	}
	pool.SetMaxOpenConns(4)
	s := &Store{pool: pool, kind: c.Kind, box: box}
	if err = s.initialize(ctx, dialect, probe); err != nil {
		pool.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, openFailure(err)
	}
	return s, nil
}

func (s *Store) initialize(ctx context.Context, dialect gorm.Dialector, probe bool) error {
	if err := s.pool.PingContext(ctx); err != nil {
		return err
	}
	db, err := gorm.Open(dialect, &gorm.Config{
		Logger:                                   logger.Discard,
		TranslateError:                           true,
		SkipDefaultTransaction:                   true,
		DisableForeignKeyConstraintWhenMigrating: true,
		DisableAutomaticPing:                     true,
		NamingStrategy:                           names{schema.NamingStrategy{TablePrefix: "kialisto_", SingularTable: true}},
	})
	if err != nil {
		return err
	}
	s.db = db
	db = db.WithContext(ctx)
	if s.kind == MySQL {
		if err := mysqlPreflight(db); err != nil {
			return err
		}
	}
	if probe {
		return s.probeInstallation(db)
	}
	return s.withSchemaLock(db, s.migrate)
}
