package store

import (
	"context"
	"database/sql"
	"errors"
	"sync/atomic"

	"gorm.io/gorm"
)

// tx is valid only for the duration of the callback.
type Tx struct {
	db       *gorm.DB
	readOnly bool
}

// pass this context to downstream calls so they can detect nested transactions.
func (tx *Tx) Context() context.Context { return tx.db.Statement.Context }

type transactionKey struct{ store *Store }

func (s *Store) Read(ctx context.Context, fn func(*Tx) error) error {
	return s.transaction(ctx, true, fn)
}

func (s *Store) Write(ctx context.Context, fn func(*Tx) error) error {
	return s.transaction(ctx, false, fn)
}

func (s *Store) transaction(ctx context.Context, read bool, fn func(*Tx) error) (err error) {
	if err := ctx.Err(); err != nil {
		return err
	}
	defer func() {
		if cause := ctx.Err(); err != nil && cause != nil && !errors.Is(err, cause) {
			err = errors.Join(cause, err)
		}
		err = publicError(err)
	}()
	key := transactionKey{s}
	if active, _ := ctx.Value(key).(*atomic.Bool); active != nil && active.Load() {
		return ErrNested
	}
	var active atomic.Bool
	active.Store(true)
	defer active.Store(false)
	ctx = context.WithValue(ctx, key, &active)
	opts := sql.TxOptions{Isolation: sql.LevelReadCommitted}
	if read {
		opts = sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true}
	}
	if s.kind == Memory {
		if err := s.acquireMemory(ctx); err != nil {
			return err
		}
		defer s.releaseMemory()
		opts = sql.TxOptions{}
	}
	if !read {
		return s.db.WithContext(ctx).Transaction(func(db *gorm.DB) error {
			return fn(&Tx{db: db})
		}, &opts)
	}
	db := s.db.WithContext(ctx).Begin(&opts)
	if db.Error != nil {
		return db.Error
	}
	// sqlite has no read-only transactions. never commit a read callback.
	defer db.Rollback()
	return fn(&Tx{db: db, readOnly: true})
}
