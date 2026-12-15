package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"github.com/glebarez/sqlite"
)

// instances share their installation across settings changes until process exit.
var memoryStores = struct {
	sync.Mutex
	stores map[string]*Store
}{stores: make(map[string]*Store)}

func memoryName(name string) string {
	if name == "" {
		return "kialisto"
	}
	return name
}

func openMemory(ctx context.Context, name string) (*Store, error) {
	name = memoryName(name)
	memoryStores.Lock()
	defer memoryStores.Unlock()
	if s := memoryStores.stores[name]; s != nil {
		return s, nil
	}

	var key [32]byte
	rand.Read(key[:])
	box, err := newCipher(key[:])
	if err != nil {
		return nil, ErrKey
	}
	// encode the name so it cannot supply a URI option. 16384 pages of 4096 bytes.
	dsn := "file:" + hex.EncodeToString([]byte(name)) + "?mode=memory&cache=shared&_pragma=temp_store(2)&_pragma=busy_timeout(3000)&_pragma=max_page_count(16384)"
	pool, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, ErrDatabase
	}
	// keep one connection pinned. database/sql can discard the sole working
	// connection when it rolls back a cancelled transaction.
	pool.SetMaxOpenConns(2)
	pool.SetMaxIdleConns(1)
	anchor, err := pool.Conn(ctx)
	if err != nil {
		pool.Close()
		return nil, publicError(err)
	}
	s := &Store{pool: pool, anchor: anchor, memorySlot: make(chan struct{}, 1), kind: Memory, box: box}
	if err := s.initialize(ctx, sqlite.Dialector{Conn: pool}, false); err != nil {
		anchor.Close()
		pool.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, openFailure(err)
	}
	memoryStores.stores[name] = s
	return s, nil
}

var memoryHoldLimit = 30 * time.Second

// guard against a nested call that lost its marker. each new holder gets
// its full interval, even when the caller has already waited longer.
func (s *Store) acquireMemory(ctx context.Context) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		wait := memoryHoldLimit
		if since := s.heldSince.Load(); since != nil {
			wait -= time.Since(*since)
			if wait <= 0 {
				if s.heldSince.Load() != since {
					continue
				}
				return ErrBusy
			}
		}
		select {
		case s.memorySlot <- struct{}{}:
			now := time.Now()
			s.heldSince.Store(&now)
			return nil
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
	}
}

func (s *Store) releaseMemory() {
	s.heldSince.Store(nil)
	<-s.memorySlot
}

// drop a named test fixture after the last active transaction.
func DropMemory(name string) error {
	name = memoryName(name)
	memoryStores.Lock()
	s := memoryStores.stores[name]
	memoryStores.Unlock()
	if s == nil {
		return nil
	}
	// the holder can use the registry before it releases the slot.
	s.memorySlot <- struct{}{}
	defer s.releaseMemory()
	memoryStores.Lock()
	defer memoryStores.Unlock()
	if memoryStores.stores[name] == s {
		delete(memoryStores.stores, name)
		return publicError(errors.Join(s.anchor.Close(), s.pool.Close()))
	}
	return nil
}
