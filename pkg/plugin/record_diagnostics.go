package plugin

import (
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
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
