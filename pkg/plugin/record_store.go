package plugin

import (
	"context"
	"crypto/cipher"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"

	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/config"
	"github.com/jackc/pgx/v5/pgconn"
	"modernc.org/sqlite"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

var (
	errIdentity        = &contract.Error{Code: contract.CodeIdentityMissing, Message: "A verified Grafana user is required for personal records."}
	errPageIdentity    = &contract.Error{Code: contract.CodeIdentityChanged, Message: "Grafana is now signed in as another user, or in another organization, than this page. Sign in again as the user of this page, or load the page again."}
	errStorage         = &contract.Error{Code: contract.CodeStorageUnavailable, Message: "Record storage is unavailable. Check the database path, permissions and schema."}
	errNoConfig        = &contract.Error{Code: contract.CodeStorageUnavailable, Message: "Conversation storage is unavailable."}
	errKeyFetch        = &contract.Error{Code: contract.CodeIdentityMissing, Message: "Grafana signing keys could not be loaded. Ask an administrator to check identity_jwks_url."}
	errSchema          = errors.New("unrecognized record schema")
	errRecordMissing   = &contract.Error{Code: contract.CodeNotFound, Message: "Record not found."}
	errRecordForbidden = &contract.Error{Code: contract.CodeForbidden, Message: "Only an organization administrator can change shared records."}
	errRecordConflict  = &contract.Error{Code: contract.CodeVersionConflict, Message: "The record changed. Reload it before saving."}
)

// A driver opens and migrates one database and supplies the key for its MCP headers.
// The record and MCP handlers share the same SQL, visibility rules and transactions.
type recordDriver interface {
	open(context.Context) (*sql.DB, error)
	headerCipher(create bool) (cipher.AEAD, error)
}

type sqliteRecords struct{ path string }

type recordStore struct {
	recordDriver
	installation string
	db           *sql.DB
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
	path := os.Getenv("GF_PLUGIN_DATABASE_PATH")
	if path == "" {
		path = "/var/lib/grafana/kialisto/records.db"
	}
	store := &recordStore{identity: identityVerifier{issuer: issuer, keysURL: keysURL}, recordDriver: storageDriver(settings, path)}
	store.ensureOpen(ctx)
	return store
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
	if !trustedHTTPURL(s.identity.issuer) {
		warnRecordFailure("open", "issuer_configuration")
		return errNoConfig
	}
	if time.Now().Before(s.retryOpen) {
		return errStorage
	}
	db, err := s.open(context.WithoutCancel(ctx))
	if err == nil {
		work, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		err = db.QueryRowContext(work, "SELECT id FROM sha_assistant_installation").Scan(&s.installation)
		cancel()
		if err != nil {
			db.Close()
		}
	}
	if err != nil {
		warnRecordFailure("open", storageFailureClass(err))
		s.retryOpen = time.Now().Add(time.Second)
		return errStorage
	}
	s.db = db
	return nil
}

func (s *recordStore) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	if s.db != nil {
		s.db.Close()
	}
}

func (s *recordStore) status(r *http.Request) contract.ComponentStatus {
	if problem := s.ensureOpen(r.Context()); problem != nil {
		return contract.ComponentStatus{Problem: problem}
	}
	if err := s.db.PingContext(r.Context()); err != nil {
		warnRecordFailure("status", storageFailureClass(err))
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

func (s sqliteRecords) open(ctx context.Context) (*sql.DB, error) {
	path := s.path
	if !filepath.IsAbs(path) {
		return nil, os.ErrInvalid
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	d, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !d.IsDir() || d.Mode().Perm()&0007 != 0 {
		return nil, os.ErrPermission
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0007 != 0 {
		return nil, os.ErrPermission
	}

	u := url.URL{Scheme: "file", Path: path}
	q := url.Values{"_txlock": {"immediate"}, "_pragma": {"busy_timeout(3000)"}}
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	// The v3 upgrade copies every conversation. Bound lock contention separately
	// so a large, healthy store can take longer than the busy timeout to migrate.
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	retryUntil := time.Now().Add(3 * time.Second)
	for {
		if err = migrateRecords(ctx, db); err == nil {
			var mode string
			err = db.QueryRowContext(ctx, "PRAGMA journal_mode=WAL").Scan(&mode)
			if err == nil && mode != "wal" {
				err = errStorage
			}
		}
		if err == nil {
			return db, nil
		}
		// a competing opener can make sqlite skip its busy handler during the transition to wal.
		var sqliteErr *sqlite.Error
		if !errors.As(err, &sqliteErr) || sqliteErr.Code()&0xff != 5 || time.Now().After(retryUntil) {
			break
		}
		select {
		case <-ctx.Done():
			db.Close()
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
	db.Close()
	return nil, err
}

const (
	recordsAppID         = 0x53484149
	recordsSchemaVersion = 9
)

type recordTable struct {
	name       string
	columns    string
	definition string
}

var conversationTable = recordTable{"conversations", "title,mode,entries", "title TEXT NOT NULL, mode TEXT NOT NULL, entries TEXT NOT NULL"}

var recordTables = []recordTable{
	conversationTable,
	{"rules", "name,content,enabled", "name TEXT NOT NULL, content TEXT NOT NULL, enabled INTEGER NOT NULL"},
	{"skills", "name,description,content,enabled", "name TEXT NOT NULL, description TEXT NOT NULL, content TEXT NOT NULL, enabled INTEGER NOT NULL"},
	{"quickstarts", "title,description,prompt,mode", "title TEXT NOT NULL, description TEXT NOT NULL, prompt TEXT NOT NULL, mode TEXT NOT NULL"},
}

var serverTable = recordTable{"mcp_servers", "name,url,enabled,headers,approvals", "name TEXT NOT NULL, url TEXT NOT NULL, enabled INTEGER NOT NULL, headers TEXT NOT NULL, approvals TEXT NOT NULL"}

func (t recordTable) sqlName() string { return "sha_assistant_" + t.name }

func (t recordTable) create(ctx context.Context, tx *sql.Tx, postgres bool) error {
	create := "CREATE TABLE " + t.sqlName() + ` (
		id TEXT NOT NULL, org_id INTEGER NOT NULL, scope TEXT NOT NULL, owner_sub TEXT NOT NULL,
		version INTEGER NOT NULL CHECK (version >= 1), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ` +
		t.definition + `, PRIMARY KEY(org_id,id), CHECK ((scope='user' AND owner_sub <> '') OR (scope='org' AND owner_sub=''))
		) STRICT`
	if postgres {
		create = strings.NewReplacer("enabled INTEGER", "enabled BOOLEAN", " INTEGER", " BIGINT", ") STRICT", ")").Replace(create)
	}
	if _, err := tx.ExecContext(ctx, create); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "CREATE INDEX "+t.sqlName()+"_visible ON "+t.sqlName()+
		"(org_id,scope,owner_sub,updated_at DESC,id)"); err != nil {
		return err
	}
	return nil
}

// the driver starts an immediate transaction, serializing schema checks and migrations across instances.
func migrateRecords(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var version, appID int
	if err := tx.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if err := tx.QueryRowContext(ctx, "PRAGMA application_id").Scan(&appID); err != nil {
		return err
	}

	var installation string
	switch version {
	case 0:
		var objects int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_schema").Scan(&objects); err != nil {
			return err
		}
		if objects != 0 || appID != 0 {
			return errSchema
		}
		installation = uuid.NewString()
	case 1, 2, 3, 4, 5, 6, 7, 8, recordsSchemaVersion:
		if appID != recordsAppID {
			return errSchema
		}
		table := "installation"
		if version >= 3 {
			table = "sha_assistant_installation"
		}
		var count int
		if err := tx.QueryRowContext(ctx, "SELECT count(*),min(id) FROM "+table).Scan(&count, &installation); err != nil {
			return err
		}
		if count != 1 || uuid.Validate(installation) != nil {
			return errSchema
		}
		if version == recordsSchemaVersion {
			return tx.Commit()
		}
		if version >= 3 {
			return finishSQLiteMigration(ctx, tx, version)
		}
	default:
		return errSchema
	}

	if _, err := tx.ExecContext(ctx, "CREATE TABLE sha_assistant_installation (id TEXT PRIMARY KEY NOT NULL) STRICT"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO sha_assistant_installation VALUES (?)", installation); err != nil {
		return err
	}
	if version == 0 {
		if _, err := tx.ExecContext(ctx, `CREATE TABLE sha_assistant_private_usage (
			org_id INTEGER NOT NULL, owner_sub TEXT NOT NULL, conversations INTEGER NOT NULL,
			bytes INTEGER NOT NULL, PRIMARY KEY(org_id,owner_sub)) STRICT`); err != nil {
			return err
		}
	} else {
		if _, err := tx.ExecContext(ctx, "DROP TABLE installation; ALTER TABLE private_usage RENAME TO sha_assistant_private_usage"); err != nil {
			return err
		}
	}

	// Rebuild the primary key to include the organization. Copy before enabling
	// the new triggers so that the existing quota is charged exactly once.
	for _, table := range allRecordTables() {
		if err := table.create(ctx, tx, false); err != nil {
			return err
		}
		if version == 2 || (version == 1 && table.name != serverTable.name) {
			columns := "id,org_id,scope,owner_sub,version,created_at,updated_at," + table.columns
			if _, err := tx.ExecContext(ctx, "INSERT INTO "+table.sqlName()+" ("+columns+") SELECT "+columns+" FROM "+table.name); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "DROP TABLE "+table.name); err != nil {
				return err
			}
		}
		if err := table.createUsageTriggers(ctx, tx); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, "CREATE UNIQUE INDEX sha_assistant_skill_command ON sha_assistant_skills (org_id,scope,owner_sub,name)"); err != nil {
		return err
	}
	return finishSQLiteMigration(ctx, tx, version)
}

func finishSQLiteMigration(ctx context.Context, tx *sql.Tx, version int) error {
	if err := migrateAccountingSchema(ctx, tx, version, false); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA application_id=%d; PRAGMA user_version=%d", recordsAppID, recordsSchemaVersion)); err != nil {
		return err
	}
	return tx.Commit()
}

func migrateAccountingSchema(ctx context.Context, tx *sql.Tx, version int, postgres bool) error {
	if version < 4 {
		if err := createUsage(ctx, tx, postgres); err != nil {
			return err
		}
	}
	if version < 5 {
		if err := createPriceSchemaV5(ctx, tx, postgres); err != nil {
			return err
		}
	}
	if version < 6 {
		if err := upgradePriceSchemaV6(ctx, tx, postgres); err != nil {
			return err
		}
	}
	if version < 7 {
		if err := createBillingSchema(ctx, tx, postgres); err != nil {
			return err
		}
	}
	if version < 8 {
		if err := createDigestSchema(ctx, tx, postgres); err != nil {
			return err
		}
	}
	return createArchiveSchema(ctx, tx, postgres)
}

func recordError(err error) *contract.Error {
	var known *contract.Error
	if errors.As(err, &known) {
		return known
	}
	var sqliteErr *sqlite.Error
	var pgErr *pgconn.PgError
	sqliteUnique := errors.As(err, &sqliteErr) && sqliteErr.Code() == 2067 // sqlite_constraint_unique (skill_command)
	postgresUnique := errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "sha_assistant_skill_command"
	if sqliteUnique || postgresUnique {
		return &contract.Error{Code: contract.CodeAlreadyExists, Field: "name", Message: "A skill with this name already exists in this scope."}
	}
	return errStorage
}
