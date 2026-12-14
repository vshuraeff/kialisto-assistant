package plugin

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"modernc.org/sqlite"
)

var recordWarnings = struct {
	sync.Mutex
	next map[string]time.Time
}{next: make(map[string]time.Time)}

// both dimensions are fixed classes supplied by this package; no request or error text is logged.
func warnRecordFailure(operation, class string) {
	key := operation + "/" + class
	recordWarnings.Lock()
	now := time.Now()
	if now.Before(recordWarnings.next[key]) {
		recordWarnings.Unlock()
		return
	}
	recordWarnings.next[key] = now.Add(time.Minute)
	recordWarnings.Unlock()
	backend.Logger.Warn("Assistant record operation failed", "operation", operation, "class", class)
}

func storageFailureClass(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission):
		return "permission"
	case errors.Is(err, errSchema):
		return "schema"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	}
	var dbErr *sqlite.Error
	if errors.As(err, &dbErr) {
		switch dbErr.Code() & 0xff {
		case 5, 6:
			return "busy"
		case 8, 23:
			return "permission"
		case 13:
			return "full"
		case 11, 26:
			return "schema"
		default:
			return "database"
		}
	}
	return "file"
}
