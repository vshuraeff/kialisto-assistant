package store

import (
	"context"
	"errors"

	sqlite "github.com/glebarez/go-sqlite"
	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"
	"gorm.io/gorm"

	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

type failure struct{ class, message string }

func (e *failure) Error() string { return e.message }

var (
	ErrInvalid      = &failure{"invalid", "invalid storage configuration or value"}
	ErrDenied       = &failure{"denied", "storage destination is not allowed"}
	ErrKey          = &failure{"key", "a matching 32-byte storage key is required"}
	ErrSchema       = &failure{"schema", "invalid storage schema"}
	ErrMySQLVersion = &failure{"mysql_version", "MySQL 8.0.17 or later is required. MariaDB is not supported"}
	ErrPacket       = &failure{"packet", "MySQL max_allowed_packet must be at least 32 MiB"}
	ErrBusy         = &failure{"busy", "storage is busy"}
	ErrNested       = &failure{"nested", "nested storage transaction"}
	ErrFull         = &failure{"full", "storage is full"}
	ErrPermission   = &failure{"permission", "insufficient storage permissions"}
	ErrDatabase     = &failure{"database", "storage is unavailable"}
	ErrDuplicate    = gorm.ErrDuplicatedKey
)

type operationError struct{ cause error }

func (e *operationError) Error() string {
	for _, known := range []error{context.Canceled, context.DeadlineExceeded, ErrDuplicate} {
		if errors.Is(e.cause, known) {
			return known.Error()
		}
	}
	return openFailure(e.cause).message
}
func (e *operationError) Unwrap() error { return e.cause }

func publicError(err error) error {
	switch err {
	case nil, context.Canceled, context.DeadlineExceeded, ErrDuplicate:
		return err
	}
	switch err.(type) {
	case *failure, *operationError:
		return err
	}
	return &operationError{cause: err}
}

func missingTable(err error) bool {
	if e, ok := errors.AsType[*pgconn.PgError](err); ok {
		return e.Code == "42P01"
	}
	e, ok := errors.AsType[*mysql.MySQLError](err)
	return ok && e.Number == 1146
}

// Class returns a fixed diagnostic label. never log the underlying error.
func Class(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	case errors.Is(err, ErrDuplicate):
		return "duplicate"
	}
	return openFailure(err).class
}

func openFailure(err error) *failure {
	if e, ok := errors.AsType[*failure](err); ok {
		return e
	}
	if errors.Is(err, netpolicy.ErrDestinationDenied) {
		return ErrDenied
	}
	if e, ok := errors.AsType[*mysql.MySQLError](err); ok {
		switch e.Number {
		case 1044, 1045, 1142, 1143:
			return ErrPermission
		case 1205, 1213:
			return ErrBusy
		case 1114:
			return ErrFull
		case 1146, 1054:
			return ErrSchema
		}
	}
	if e, ok := errors.AsType[*pgconn.PgError](err); ok {
		switch e.Code {
		case "42501", "28P01", "28000":
			return ErrPermission
		case "55P03", "40P01", "40001":
			return ErrBusy
		case "53100":
			return ErrFull
		case "42P01", "42703":
			return ErrSchema
		}
	}
	if e, ok := errors.AsType[*sqlite.Error](err); ok {
		switch e.Code() & 0xff {
		case 5, 6:
			return ErrBusy
		case 8, 23:
			return ErrPermission
		case 13:
			return ErrFull
		case 11, 26:
			return ErrSchema
		}
	}
	return ErrDatabase
}
