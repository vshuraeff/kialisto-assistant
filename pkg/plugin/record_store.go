package plugin

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/config"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

var (
	errIdentity        = &contract.Error{Code: contract.CodeIdentityMissing, Message: "A verified Grafana user is required for personal records."}
	errPageIdentity    = &contract.Error{Code: contract.CodeIdentityChanged, Message: "Grafana is now signed in as another user, or in another organization, than this page. Sign in again as the user of this page, or load the page again."}
	errStorage         = &contract.Error{Code: contract.CodeStorageUnavailable, Message: "Record storage is unavailable. Ask your Grafana administrator to check the storage settings."}
	errNoConfig        = &contract.Error{Code: contract.CodeStorageUnavailable, Message: "Conversation storage is unavailable."}
	errKeyFetch        = &contract.Error{Code: contract.CodeIdentityMissing, Message: "Grafana signing keys could not be loaded. Ask an administrator to check identity_jwks_url."}
	errRecordMissing   = &contract.Error{Code: contract.CodeNotFound, Message: "Record not found."}
	errRecordForbidden = &contract.Error{Code: contract.CodeForbidden, Message: "Only an organization administrator can change shared records."}
	errRecordConflict  = &contract.Error{Code: contract.CodeVersionConflict, Message: "The record changed. Reload it before saving."}
)

type memoryNameKey struct{}

type recordStore struct {
	cfg          store.Config
	problem      storageProblem
	installation string
	db           *store.Store
	identity     identityVerifier
	mu           sync.Mutex
	retryOpen    time.Time
	closed       bool
}

func newRecordStore(ctx context.Context, settings backend.AppInstanceSettings) *recordStore {
	issuer := os.Getenv("GF_PLUGIN_IDENTITY_ISSUER")
	if issuer == "" {
		issuer, _ = config.GrafanaConfigFromContext(ctx).AppURL()
	}
	keysURL := os.Getenv("GF_PLUGIN_IDENTITY_JWKS_URL")
	if keysURL == "" {
		keysURL = strings.TrimRight(issuer, "/") + "/api/signing-keys/keys"
	}
	parsed, problem := parseStorageSettings(settings, readStorageEnvironment())
	s := &recordStore{identity: identityVerifier{issuer: issuer, keysURL: keysURL}, cfg: parsed.config(), problem: problem}
	if s.cfg.Kind == store.Memory {
		s.cfg.MemoryName, _ = ctx.Value(memoryNameKey{}).(string)
	}
	s.ensureOpen(ctx)
	return s
}

func (s *recordStore) ensureOpen(ctx context.Context) *contract.Error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errStorage
	}
	if s.db != nil {
		return nil
	}
	if s.problem != "" {
		return &contract.Error{Code: contract.CodeStorageUnavailable, Message: s.problem.message()}
	}
	if !trustedHTTPURL(s.identity.issuer) {
		warnRecordFailure("open", "issuer_configuration")
		return errNoConfig
	}
	if time.Now().Before(s.retryOpen) {
		return errStorage
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	db, err := store.Open(work, s.cfg)
	if err != nil {
		warnRecordFailure("open", store.Class(err))
		s.retryOpen = time.Now().Add(time.Second)
		return errStorage
	}
	s.db = db
	s.installation = db.InstallationID()
	return nil
}

func (s *recordStore) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	if s.db != nil && s.cfg.Kind != store.Memory {
		if err := s.db.Close(); err != nil {
			warnRecordFailure("close", store.Class(err))
		}
	}
}

func (s *recordStore) status(r *http.Request) contract.ComponentStatus {
	if problem := s.ensureOpen(r.Context()); problem != nil {
		return contract.ComponentStatus{Problem: problem}
	}
	if err := s.db.Read(r.Context(), func(*store.Tx) error { return nil }); err != nil {
		warnRecordFailure("status", store.Class(err))
		return contract.ComponentStatus{Problem: errStorage}
	}
	caller, err := s.identity.caller(r)
	if err != nil {
		return contract.ComponentStatus{Problem: recordError(err)}
	}
	if caller.sub == "" {
		return contract.ComponentStatus{Problem: caller.privateProblem()}
	}
	return contract.ComponentStatus{Ready: true}
}

func recordError(err error) *contract.Error {
	if known, ok := errors.AsType[*contract.Error](err); ok {
		return known
	}
	switch {
	case errors.Is(err, store.ErrRecordMissing):
		return errRecordMissing
	case errors.Is(err, store.ErrRecordConflict):
		return errRecordConflict
	case errors.Is(err, store.ErrFull):
		return &contract.Error{Code: contract.CodeStorageUnavailable, Message: "Record storage is full. Free space before saving more records."}
	}
	return errStorage
}

// the old maintenance command must fail closed until the cleanup unit replaces it.
func ImportStorage(context.Context, string) (string, error)     { return "", store.ErrInvalid }
func CleanupStorage(context.Context, string, string, int) error { return store.ErrInvalid }
