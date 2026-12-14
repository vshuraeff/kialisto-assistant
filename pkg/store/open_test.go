package store

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/vshuraeff/kialisto-assistant/internal/storetest"
)

func testConfig(t *testing.T) Config {
	t.Helper()
	target := storetest.Target(t)
	if target.Kind == Memory {
		name := uuid.NewString()
		t.Cleanup(func() {
			if err := DropMemory(name); err != nil {
				t.Error("close memory fixture")
			}
		})
		return Config{Kind: Memory, MemoryName: name}
	}
	address := net.JoinHostPort(target.Host, strconv.Itoa(int(target.Port)))
	return Config{Kind: target.Kind, Host: target.Host, Port: target.Port, Database: target.Name, User: target.User, Password: target.Password,
		TLS: "off", Plaintext: address, AllowedHosts: &address, Key: bytes.Repeat([]byte{42}, 32)}
}

func mustOpen(t *testing.T, c Config) *Store {
	t.Helper()
	s, err := Open(t.Context(), c)
	if err != nil {
		t.Fatalf("open %s: %s", c.Kind, Class(err))
	}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error("close store")
		}
	})
	return s
}

func TestStore(t *testing.T) {
	c := testConfig(t)
	if c.Kind == Postgres {
		setPostgresEnvironment(t)
	}
	ctx := t.Context()
	t.Log("backend", c.Kind)
	if err := Probe(ctx, c); err != nil {
		t.Fatal("probe", Class(err))
	}
	// two replicas may see an uninitialized database at the same time.
	var group sync.WaitGroup
	var stores [2]*Store
	for i := range stores {
		group.Go(func() {
			s, err := Open(ctx, c)
			if err != nil {
				t.Error("concurrent open", Class(err))
				return
			}
			stores[i] = s
			t.Cleanup(func() { s.Close() })
		})
	}
	group.Wait()
	if t.Failed() {
		return
	}
	s := stores[0]
	if c.Kind == MySQL {
		checkMySQLSession(t, s)
	}
	if s.InstallationID() != stores[1].InstallationID() {
		t.Fatal("two installations")
	}
	if len(models()) != 17 {
		t.Fatal("model count")
	}
	for _, m := range models() {
		stmt := &gorm.Statement{DB: s.db}
		if stmt.Parse(m) != nil || !strings.HasPrefix(stmt.Table, "kialisto_") || !s.db.Migrator().HasTable(m) {
			t.Fatalf("missing table for %T", m)
		}
		for _, index := range stmt.Schema.ParseIndexes() {
			if len(index.Name) > 63 || !strings.HasPrefix(index.Name, "kialisto_") || !s.db.Migrator().HasIndex(m, index.Name) {
				t.Fatalf("missing index %s", index.Name)
			}
		}
	}
	if uuid.Validate(s.InstallationID()) != nil {
		t.Fatal("invalid installation ID")
	}
	sealed, err := s.SealHeader("id", "origin", "Name", []byte("fixture"))
	if err != nil {
		t.Fatal("seal")
	}
	again := mustOpen(t, c)
	if again.InstallationID() != s.InstallationID() {
		t.Fatal("installation changed")
	}
	if got, err := again.OpenHeader("id", "origin", "name", sealed); err != nil || string(got) != "fixture" {
		t.Fatal("read header")
	}
	if _, err := again.OpenHeader("id", "other", "name", sealed); !errors.Is(err, ErrKey) {
		t.Fatal("ignored header binding")
	}
	if c.Kind != Memory {
		c.Key = make([]byte, 32)
		rand.Read(c.Key)
		if err := Probe(ctx, c); Class(err) != "key" {
			t.Fatal("probe accepted a different key", Class(err))
		}
		if _, err := Open(ctx, c); Class(err) != "key" {
			t.Fatal("open accepted a different key", Class(err))
		}
	}
}

func TestConversationLimit(t *testing.T) {
	s := mustOpen(t, testConfig(t))
	ctx := t.Context()
	row := Conversation{OrgID: 1, Scope: "user", OwnerSub: "user:1", RecordMeta: RecordMeta{ID: ID(uuid.NewString()), Version: 1, CreatedUS: 123, UpdatedUS: 456}, Entries: strings.Repeat("x", 16<<20)}
	if err := s.Write(ctx, func(tx *Tx) error { return tx.db.Create(&row).Error }); err != nil {
		t.Fatal("write 16 MiB", Class(err))
	}
	t.Cleanup(func() {
		if err := s.Write(context.WithoutCancel(ctx), func(tx *Tx) error { return tx.db.Delete(&row).Error }); err != nil {
			t.Error("delete fixture", Class(err))
		}
	})
	var got Conversation
	if err := s.Read(ctx, func(tx *Tx) error { return tx.db.Where("org_id = ? AND id = ?", row.OrgID, row.ID).Take(&got).Error }); err != nil || got.Entries != row.Entries || got.CreatedUS != 123 || got.UpdatedUS != 456 {
		t.Fatal("16 MiB round trip", Class(err))
	}
}

func TestSkillKeys(t *testing.T) {
	s := mustOpen(t, testConfig(t))
	skill := Skill{OrgID: 1, Scope: "user", OwnerSub: LongKey(uuid.NewString()), RecordMeta: RecordMeta{Version: 1}}
	create := func(tx *Tx, name Label) error {
		skill.ID = ID(uuid.NewString())
		skill.Name = name
		return tx.db.Create(&skill).Error
	}
	if err := s.Write(t.Context(), func(tx *Tx) error {
		for _, name := range []Label{"one", "One", "one "} {
			if err := create(tx, name); err != nil {
				t.Error("distinct names collided", Class(err))
				return ErrDatabase
			}
		}
		return create(tx, "one")
	}); !errors.Is(err, ErrDuplicate) {
		t.Fatal("expected a duplicate only for an exact match", Class(err))
	}
	if err := s.Write(t.Context(), func(tx *Tx) error {
		return create(tx, Label(strings.Repeat("é", 33)))
	}); !errors.Is(err, ErrInvalid) {
		t.Fatal("expected byte limit before write", Class(err))
	}
}

func TestTransactionRollback(t *testing.T) {
	s := mustOpen(t, testConfig(t))
	id := ID(uuid.NewString())
	r := Rule{Record: Record{OrgID: 1, Scope: "org", RecordMeta: RecordMeta{ID: id, Version: 1}}}
	abort := errors.New("abort")
	if err := s.Write(t.Context(), func(tx *Tx) error {
		if err := tx.db.Create(&r).Error; err != nil {
			return err
		}
		return abort
	}); !errors.Is(err, abort) {
		t.Fatal("write result", Class(err))
	}
	err := s.Read(t.Context(), func(tx *Tx) error { return tx.db.Create(&r).Error })
	if s.kind != Memory && err == nil {
		t.Fatal("read accepted a write")
	}
	var n int64
	if err := s.Read(t.Context(), func(tx *Tx) error { return tx.db.Model(&Rule{}).Where("id = ?", id).Count(&n).Error }); err != nil || n != 0 {
		t.Fatal("changes escaped the transaction")
	}
}

func TestInvalidInstallation(t *testing.T) {
	c := testConfig(t)
	s := mustOpen(t, c)
	ctx := t.Context()
	if err := s.Write(ctx, func(tx *Tx) error {
		if err := tx.db.Model(&Installation{}).Where("id = ?", s.installation).Update("version", 9).Error; err != nil {
			return err
		}
		if _, err := s.readInstallation(tx.db, false); Class(err) != "schema" {
			t.Fatal("accepted version 9")
		}
		if err := tx.db.Where("id = ?", s.installation).Delete(&Installation{}).Error; err != nil {
			return err
		}
		if _, err := s.readInstallation(tx.db, false); Class(err) != "schema" {
			t.Fatal("accepted an empty installation")
		}
		if s.kind == MySQL {
			if err := s.probeInstallation(tx.db); err != nil {
				t.Fatal("probe refused an interrupted installation", Class(err))
			}
			if row, err := s.readInstallation(tx.db, true); err != nil || row.Version != 0 {
				t.Fatal("did not recognize interrupted creation")
			}
			if err := createSchema(tx.db); err != nil {
				t.Fatal("could not resume empty schema", Class(err))
			}
			if err := tx.db.Create(&PrivateUsage{OrgID: 1, OwnerSub: LongKey(uuid.NewString())}).Error; err != nil {
				return err
			}
			if err := createSchema(tx.db); err != ErrSchema {
				t.Fatal("adopted an existing database without a marker")
			}
			if err := s.probeInstallation(tx.db); err != ErrSchema {
				t.Fatal("probe accepted orphan data")
			}
		}
		return ErrSchema
	}); err != ErrSchema {
		t.Fatal("version check", Class(err))
	}
}

func TestConfig(t *testing.T) {
	c := Config{Kind: Postgres, Host: "db.example.org", Port: 5432, Database: "app", User: "test", Password: uuid.NewString()}
	conn, err := c.connection()
	if err != nil || conn.tls == nil || conn.tls.ServerName != c.Host || conn.tls.InsecureSkipVerify {
		t.Fatal("expected verified TLS")
	}
	if _, err := Open(t.Context(), c); Class(err) != "key" {
		t.Fatal("opened without a key")
	}
	c.CA = "invalid"
	if _, err := c.connection(); err != ErrInvalid {
		t.Fatal("accepted invalid CA")
	}
	c.CA = ""
	c.TLS = "off"
	c.Plaintext = "db.example.org:5433"
	if _, err := c.connection(); err != ErrDenied {
		t.Fatal("accepted plaintext on wrong port")
	}
	c.Plaintext = "other:123, db.example.org:5432"
	if conn, err := c.connection(); err != nil || conn.tls != nil {
		t.Fatal("expected explicit plaintext")
	}
	c.AllowedHosts = new(string)
	if _, err := c.connection(); err != ErrDenied {
		t.Fatal("ignored operator policy")
	}
	for _, kind := range []string{"", "sqlite", MySQL, Postgres} {
		if s, err := Open(t.Context(), Config{Kind: kind}); s != nil || err == nil {
			t.Fatal("fell back to memory")
		}
	}
}

func TestMySQLRequirements(t *testing.T) {
	for _, tc := range []struct {
		version string
		packet  int64
		want    string
	}{
		{"8.0.17", 32 << 20, ""}, {"8.4.0-commercial", 64 << 20, ""}, {"8.0.16", 64 << 20, "mysql_version"},
		{"10.11.1-MariaDB", 64 << 20, "mysql_version"}, {"invalid", 64 << 20, "mysql_version"}, {"8.0.45", 32<<20 - 1, "packet"},
	} {
		if got := Class(mysqlRequirements(tc.version, tc.packet)); got != tc.want {
			t.Errorf("version %s got %q", tc.version, got)
		}
	}
}

func TestInsertAccess(t *testing.T) {
	s := mustOpen(t, testConfig(t))
	seen := map[string]bool{}
	denied := false
	if err := s.db.Callback().Create().Before("gorm:create").Register("test:insert", func(db *gorm.DB) {
		seen[db.Statement.Table] = true
		if denied {
			db.AddError(ErrPermission)
		}
	}); err != nil {
		t.Fatal("callback setup")
	}
	if err := checkAccess(s.db); err != nil {
		t.Fatal("insert probe", Class(err))
	}
	for _, model := range models() {
		stmt := &gorm.Statement{DB: s.db}
		if stmt.Parse(model) != nil || !seen[stmt.Table] {
			t.Fatalf("no insert check for %T", model)
		}
	}
	if _, err := s.readInstallation(s.db, false); err != nil {
		t.Fatal("insert committed")
	}
	denied = true
	if err := checkAccess(s.db); err != ErrPermission {
		t.Fatal("ignored insert denial", Class(err))
	}
}

func TestIndexLength(t *testing.T) {
	s := mustOpen(t, testConfig(t))
	prefix := "kialisto_" + strings.Repeat("a", 54)
	first := s.db.NamingStrategy.IndexName(prefix, "one")
	second := s.db.NamingStrategy.IndexName(prefix, "two")
	if len(first) > 63 || len(second) > 63 || first == second || !strings.HasPrefix(first, "kialisto_") {
		t.Fatal("long index names collide or exceed the limit")
	}
}

func checkMySQLSession(t *testing.T, s *Store) {
	t.Helper()
	var modes string
	if err := s.db.Model(&Installation{}).Select("@@SESSION.sql_mode").Scan(&modes).Error; err != nil {
		t.Fatal("session mode", Class(err))
	}
	for _, mode := range []string{"STRICT_ALL_TABLES", "NO_ENGINE_SUBSTITUTION", "ONLY_FULL_GROUP_BY", "ERROR_FOR_DIVISION_BY_ZERO"} {
		if !strings.Contains(","+modes+",", ","+mode+",") {
			t.Fatalf("missing mode %s", mode)
		}
	}
	var count int64
	if err := s.db.Table("information_schema.tables").Where("table_schema = DATABASE() AND table_name LIKE ? AND row_format = ? AND create_options LIKE ?", "kialisto%", "Dynamic", "%row_format=DYNAMIC%").Count(&count).Error; err != nil || count != int64(len(models())) {
		t.Fatal("missing explicit dynamic row format", count, Class(err))
	}
}
