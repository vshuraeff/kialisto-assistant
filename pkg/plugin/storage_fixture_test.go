package plugin

import (
	"context"
	"database/sql"
	"encoding/hex"
	"net"
	"strconv"
	"testing"

	"github.com/glebarez/sqlite"
	driver "github.com/go-sql-driver/mysql"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"gorm.io/gorm/schema"

	"github.com/vshuraeff/kialisto-assistant/internal/storetest"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func checkStore(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal("test storage:", store.Class(err))
	}
}

func memoryContext(t *testing.T, ctx context.Context) context.Context {
	t.Helper()
	name := uuid.NewString()
	t.Cleanup(func() { checkStore(t, store.DropMemory(name)) })
	return context.WithValue(ctx, memoryNameKey{}, name)
}

func fixtureContext(t *testing.T) context.Context {
	t.Helper()
	target := storetest.Target(t)
	if target.Kind == store.Memory {
		t.Setenv("GF_PLUGIN_STORAGE", "")
		return memoryContext(t, t.Context())
	}
	a := contract.StorageAddress{Kind: target.Kind, Host: target.Host, Port: target.Port, User: target.User, Database: target.Name, TLS: "off"}
	t.Setenv("GF_PLUGIN_STORAGE", string(jsonBytes(t, a)))
	t.Setenv("GF_PLUGIN_STORAGE_PASSWORD", target.Password)
	t.Setenv("GF_PLUGIN_STORAGE_KEY", fixtureStorageKey(32, 42))
	t.Setenv("GF_PLUGIN_STORAGE_PLAINTEXT", net.JoinHostPort(target.Host, strconv.Itoa(int(target.Port))))
	return t.Context()
}

// only test setup and assertions that have no store operation use this connection.
func fixtureDB(t *testing.T, app *App) *gorm.DB {
	t.Helper()
	cfg := app.records.cfg
	target := storetest.Target(t)
	var dialect gorm.Dialector
	if cfg.Kind == store.Memory {
		if cfg.MemoryName == "" {
			t.Fatal("unnamed fixture")
		}
		dialect = sqlite.Open("file:" + hex.EncodeToString([]byte(cfg.MemoryName)) + "?mode=memory&cache=shared&_pragma=temp_store(2)")
	} else {
		if target.Kind != cfg.Kind || target.Host != cfg.Host || target.Port != cfg.Port || target.Name != cfg.Database || target.User != cfg.User {
			t.Fatal("unexpected fixture target")
		}
		var pool *sql.DB
		switch target.Kind {
		case store.Postgres:
			pg, err := pgx.ParseConfig("host=localhost port=5432 dbname=postgres user=postgres password=unused sslmode=disable sslcertmode=disable")
			checkStore(t, err)
			pg.Host, pg.Port, pg.User, pg.Password, pg.Database = target.Host, target.Port, target.User, target.Password, target.Name
			pg.Fallbacks = nil
			pg.RuntimeParams = map[string]string{"search_path": "public"}
			pool = stdlib.OpenDB(*pg)
			dialect = postgres.New(postgres.Config{Conn: pool, WithoutReturning: true})
		case store.MySQL:
			c := driver.NewConfig()
			c.User, c.Passwd, c.DBName = target.User, target.Password, target.Name
			c.Net, c.Addr = "tcp", net.JoinHostPort(target.Host, strconv.Itoa(int(target.Port)))
			c.Logger = &driver.NopLogger{}
			connector, err := driver.NewConnector(c)
			checkStore(t, err)
			pool = sql.OpenDB(connector)
			dialect = mysql.New(mysql.Config{Conn: pool, SkipInitializeWithVersion: true})
		default:
			t.Fatal("unknown fixture")
		}
		t.Cleanup(func() { checkStore(t, pool.Close()) })
	}
	db, err := gorm.Open(dialect, &gorm.Config{Logger: logger.Discard, SkipDefaultTransaction: true, NamingStrategy: schema.NamingStrategy{TablePrefix: "kialisto_", SingularTable: true}})
	checkStore(t, err)
	if cfg.Kind == store.Memory {
		pool, err := db.DB()
		checkStore(t, err)
		t.Cleanup(func() { checkStore(t, pool.Close()) })
	}
	return db
}

func resetFixture(t *testing.T, app *App) {
	t.Helper()
	if app.records.cfg.Kind == store.Memory {
		return
	}
	db := fixtureDB(t, app).Session(&gorm.Session{AllowGlobalUpdate: true})
	clearRows := func() {
		checkStore(t, db.Transaction(func(tx *gorm.DB) error {
			for _, row := range []any{
				&store.PrivateUsage{}, &store.Conversation{}, &store.Rule{}, &store.Skill{}, &store.Quickstart{}, &store.MCPServer{}, &store.ChatDigest{},
				&store.UsageLedger{}, &store.UsageHour{}, &store.UsageGap{}, &store.PriceCatalog{}, &store.PriceSnapshot{}, &store.PriceOverride{}, &store.PriceSettings{}, &store.BillingSync{}, &store.BillingCost{},
			} {
				if err := tx.Delete(row).Error; err != nil {
					return err
				}
			}
			return nil
		}))
	}
	clearRows()
	t.Cleanup(clearRows)
}
