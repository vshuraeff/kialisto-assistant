package store

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
)

func TestMemoryLifecycle(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	cfg := Config{Kind: Memory, MemoryName: uuid.NewString() + "?mode=rwc"}
	t.Cleanup(func() { DropMemory(cfg.MemoryName) })
	p := mustOpen(t, cfg)
	other := Config{Kind: Memory, MemoryName: uuid.NewString()}
	t.Cleanup(func() { DropMemory(other.MemoryName) })
	if mustOpen(t, other).InstallationID() == p.InstallationID() {
		t.Fatal("different names shared a database")
	}
	if err := p.Close(); err != nil {
		t.Fatal("close")
	}
	cfg.Key = []byte("ignored")
	if mustOpen(t, cfg) != p {
		t.Fatal("reopen lost the memory store")
	}
	if err := DropMemory(cfg.MemoryName); err != nil {
		t.Fatal("release")
	}
	q := mustOpen(t, cfg)
	if p.InstallationID() == q.InstallationID() {
		t.Fatal("drop retained previous data")
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) > 0 {
		t.Fatal("memory fixture created files")
	}
	if err := q.Write(t.Context(), func(tx *Tx) error {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		return q.Read(ctx, func(*Tx) error { t.Fatal("entered nested transaction"); return nil })
	}); !errors.Is(err, context.Canceled) {
		t.Fatal("lost cancellation")
	}
}

func TestMemorySurvivesCancellation(t *testing.T) {
	cfg := Config{Kind: Memory, MemoryName: uuid.NewString()}
	t.Cleanup(func() { DropMemory(cfg.MemoryName) })
	s := mustOpen(t, cfg)
	row := PriceSettings{OrgID: 1, Enabled: true}
	if err := s.Write(t.Context(), func(tx *Tx) error { return tx.db.Create(&row).Error }); err != nil {
		t.Fatal("setup", Class(err))
	}
	idle := s.pool.Stats().InUse
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	err := s.Write(ctx, func(tx *Tx) error {
		if err := tx.db.Delete(&row).Error; err != nil {
			return err
		}
		cancel()
		// let database/sql finish the asynchronous rollback before the callback returns.
		deadline := time.Now().Add(3 * time.Second)
		for s.pool.Stats().InUse > idle {
			if time.Now().After(deadline) {
				t.Fatal("rollback did not release the working connection")
			}
			time.Sleep(time.Millisecond)
		}
		// let gorm attempt commit after database/sql has already rolled back.
		return nil
	})
	if !errors.Is(err, context.Canceled) || !errors.Is(err, sql.ErrTxDone) || Class(err) != "cancelled" {
		t.Fatal("lost cancellation or commit error", Class(err))
	}
	again := mustOpen(t, cfg)
	err = again.Read(t.Context(), func(tx *Tx) error {
		installation, err := again.readInstallation(tx.db, false)
		if err != nil || string(installation.ID) != s.InstallationID() {
			return ErrSchema
		}
		var got PriceSettings
		if err := tx.db.Take(&got, row.OrgID).Error; err != nil || got != row {
			return ErrDatabase
		}
		return nil
	})
	if err != nil {
		t.Fatal("cancelled write lost committed data", Class(err))
	}
}

func TestMemoryUnmarkedWait(t *testing.T) {
	previous := memoryHoldLimit
	memoryHoldLimit = 50 * time.Millisecond
	defer func() { memoryHoldLimit = previous }()
	synctest.Test(t, func(t *testing.T) {
		cfg := Config{Kind: Memory, MemoryName: uuid.NewString()}
		defer DropMemory(cfg.MemoryName)
		s := mustOpen(t, cfg)
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		start := time.Now()
		err := s.Read(ctx, func(*Tx) error {
			inner := func(*Tx) error { t.Fatal("entered nested callback"); return nil }
			short, stop := context.WithTimeout(ctx, memoryHoldLimit/2)
			defer stop()
			if err := s.Write(short, inner); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("lost caller deadline", Class(err))
			}
			return s.Write(ctx, inner)
		})
		if err != ErrBusy || time.Since(start) != memoryHoldLimit {
			t.Fatal("wrong holder timeout", Class(err))
		}
	})
}

func TestMemoryQueue(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cfg := Config{Kind: Memory, MemoryName: uuid.NewString()}
		defer DropMemory(cfg.MemoryName)
		s := mustOpen(t, cfg)
		const count = 40
		results := make(chan error, count)
		start := time.Now()
		for range count {
			go func() {
				results <- s.Write(t.Context(), func(*Tx) error {
					time.Sleep(time.Second)
					return nil
				})
			}()
		}
		for range count {
			if err := <-results; err != nil {
				t.Error("queued transaction failed", Class(err))
			}
		}
		if time.Since(start) != count*time.Second {
			t.Fatal("transactions did not run serially")
		}
	})
}

func TestDropMemoryWaits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cfg := Config{Kind: Memory, MemoryName: uuid.NewString()}
		defer DropMemory(cfg.MemoryName)
		s := mustOpen(t, cfg)
		dropped := make(chan error, 1)
		err := s.Read(t.Context(), func(tx *Tx) error {
			go func() { dropped <- DropMemory(cfg.MemoryName) }()
			synctest.Wait()
			time.Sleep(time.Minute)
			select {
			case <-dropped:
				t.Fatal("drop returned before the transaction ended")
			default:
			}
			_, err := s.readInstallation(tx.db, false)
			return err
		})
		if err != nil || <-dropped != nil {
			t.Fatal("drop or active transaction failed")
		}
		if mustOpen(t, cfg).InstallationID() == s.InstallationID() {
			t.Fatal("drop retained the installation")
		}
	})
}

func TestMemoryFull(t *testing.T) {
	name := uuid.NewString()
	t.Cleanup(func() { DropMemory(name) })
	s := mustOpen(t, Config{Kind: Memory, MemoryName: name})
	// use a smaller page cap to exercise the same full-database error.
	for pragma, want := range map[string]int{"PRAGMA temp_store": 2, "PRAGMA max_page_count": 16384, "PRAGMA page_size": 4096} {
		var got int
		if err := s.db.Raw(pragma).Scan(&got).Error; err != nil || got != want {
			t.Fatalf("%s got %d", pragma, got)
		}
	}
	if err := s.db.Exec("PRAGMA max_page_count = 256").Error; err != nil {
		t.Fatal("reduce page limit")
	}
	r := Rule{Record: Record{OrgID: 1, Scope: "org", RecordMeta: RecordMeta{ID: ID(uuid.NewString()), Version: 1}}, Content: strings.Repeat("x", 2<<20)}
	if err := s.Write(t.Context(), func(tx *Tx) error { return tx.db.Create(&r).Error }); Class(err) != "full" {
		t.Fatal("expected full", Class(err))
	}
}
