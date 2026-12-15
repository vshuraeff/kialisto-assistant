package store

import (
	"os"
	"testing"

	"github.com/glebarez/sqlite"
	driver "github.com/go-sql-driver/mysql"
	_ "gorm.io/driver/mysql"
	_ "gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestMemoryDependencies(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	db, err := gorm.Open(sqlite.Open("file:deps?mode=memory&cache=shared&_pragma=temp_store(2)"), &gorm.Config{Logger: logger.Discard})
	if err != nil {
		t.Fatal("open memory database")
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal("get memory pool")
	}
	defer pool.Close()
	var n int
	if err := db.Raw("SELECT OCTET_LENGTH('ab')").Scan(&n).Error; err != nil || n != 2 {
		t.Fatal("missing OCTET_LENGTH")
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatal("expected an empty working directory")
	}
	_ = driver.Config{DialFunc: nil, TLS: nil}
}
