package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"gorm.io/gorm"
)

func TestTransactionErrors(t *testing.T) {
	s := mustOpen(t, testConfig(t))
	cause := &mysql.MySQLError{Number: 1142, Message: uuid.NewString()}
	for _, run := range []func(context.Context, func(*Tx) error) error{s.Read, s.Write} {
		err := run(t.Context(), func(*Tx) error { return gorm.ErrRecordNotFound })
		if !errors.Is(err, gorm.ErrRecordNotFound) || err.Error() != "storage is unavailable" {
			t.Fatal("foreign sentinel contract")
		}
		err = run(t.Context(), func(*Tx) error { return cause })
		if !errors.Is(err, cause) || err.Error() != ErrPermission.Error() || Class(err) != "permission" {
			t.Fatal("driver error escaped or lost its class")
		}
		for _, e := range []error{ErrDuplicate, ErrBusy, context.Canceled, context.DeadlineExceeded} {
			if err := run(t.Context(), func(*Tx) error { return e }); err != e {
				t.Fatal("known error changed")
			}
			wrapped := fmt.Errorf("private details: %w", e)
			if err := run(t.Context(), func(*Tx) error { return wrapped }); !errors.Is(err, e) || Class(err) != Class(e) || err.Error() != e.Error() {
				t.Fatal("wrapped error handling")
			}
		}
	}
}

type closeFailure struct {
	driver.Connector
	err error
}

func (c closeFailure) Close() error { return c.err }

func TestCloseErrors(t *testing.T) {
	cause := &pgconn.PgError{Code: "42501", Message: uuid.NewString()}
	s := &Store{kind: Postgres, pool: sql.OpenDB(closeFailure{err: cause})}
	if err := s.Close(); !errors.Is(err, cause) || err.Error() != ErrPermission.Error() {
		t.Fatal("close lost or exposed driver error")
	}
	cfg := Config{Kind: Memory, MemoryName: uuid.NewString()}
	memory := mustOpen(t, cfg)
	if err := memory.anchor.Close(); err != nil {
		t.Fatal("close anchor")
	}
	if err := DropMemory(cfg.MemoryName); !errors.Is(err, sql.ErrConnDone) || err.Error() != ErrDatabase.Error() {
		t.Fatal("drop lost or exposed connection error")
	}
}

func TestNestedTransactions(t *testing.T) {
	s := mustOpen(t, testConfig(t))
	other := Config{Kind: Memory, MemoryName: uuid.NewString()}
	t.Cleanup(func() { DropMemory(other.MemoryName) })
	second := mustOpen(t, other)
	calls := []func(context.Context, func(*Tx) error) error{s.Read, s.Write}
	for _, outer := range calls {
		var saved context.Context
		err := outer(t.Context(), func(tx *Tx) error {
			saved = tx.Context()
			ctx, cancel := context.WithTimeout(tx.Context(), 2*time.Second)
			defer cancel()
			for _, inner := range calls {
				if err := inner(ctx, func(*Tx) error { t.Fatal("entered nested transaction"); return nil }); err != ErrNested {
					t.Fatal("expected nested error", Class(err))
				}
			}
			return second.Read(ctx, func(*Tx) error { return nil })
		})
		if err != nil {
			t.Fatal("unrelated store rejected", Class(err))
		}
		if err := s.Read(saved, func(*Tx) error { return nil }); err != nil {
			t.Fatal("completed transaction still marked active", Class(err))
		}
	}
}

func TestProbeLookupFailure(t *testing.T) {
	c := Config{Kind: Memory, MemoryName: uuid.NewString()}
	s := mustOpen(t, c)
	if err := DropMemory(c.MemoryName); err != nil {
		t.Fatal("close fixture")
	}
	if s.probeInstallation(s.db) == nil {
		t.Fatal("probe accepted a failed lookup")
	}
	for _, tc := range []struct {
		err     error
		missing bool
	}{
		{&pgconn.PgError{Code: "42P01"}, true}, {&pgconn.PgError{Code: "42703"}, false}, {&pgconn.PgError{Code: "42501"}, false},
		{&mysql.MySQLError{Number: 1146}, true}, {&mysql.MySQLError{Number: 1054}, false}, {&mysql.MySQLError{Number: 1142}, false},
	} {
		if missingTable(tc.err) != tc.missing {
			t.Fatal("incorrect missing table classification")
		}
	}
}
