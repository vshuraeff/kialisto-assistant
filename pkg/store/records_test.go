package store

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"
)

const recordOrg = 3301

func recordStore(t *testing.T) *Store {
	t.Helper()
	s := mustOpen(t, testConfig(t))
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(t.Context()), 10*time.Second)
		defer cancel()
		err := s.Write(ctx, func(tx *Tx) error {
			for _, row := range []any{&Conversation{}, &Rule{}, &Skill{}, &Quickstart{}, &MCPServer{}, &PrivateUsage{}, &ChatDigest{}} {
				if err := tx.db.Where("org_id IN ?", []int64{recordOrg, recordOrg + 1}).Delete(row).Error; err != nil {
					return err
				}
			}
			return nil
		})
		checkRecord(t, err)
	})
	return s
}

func checkRecord(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal("record operation", Class(err))
	}
}

func testRecord(id ID, owner LongKey) Record {
	scope := Label("user")
	if owner == "" {
		scope = "org"
	}
	return Record{OrgID: recordOrg, Scope: scope, OwnerSub: owner, RecordMeta: RecordMeta{ID: id, CreatedUS: 7, UpdatedUS: 9}}
}

func testChat(id ID, owner LongKey) Conversation {
	r := testRecord(id, owner)
	return Conversation{OrgID: r.OrgID, Scope: r.Scope, OwnerSub: owner, RecordMeta: r.RecordMeta, Title: "чат", Mode: "ask", Entries: "[]"}
}

func TestRecordVisibility(t *testing.T) {
	s := recordStore(t)
	ctx := t.Context()
	mine, shared, other, foreign := testChat("b", "me"), testChat("a", ""), testChat("c", "other"), testChat("a", "me")
	foreign.OrgID++
	mine.Entries = `[{"usageId":"first"},{"usageId":"second"}]`
	checkRecord(t, s.Write(ctx, func(tx *Tx) error {
		for _, c := range []*Conversation{&mine, &shared, &other, &foreign} {
			checkRecord(t, tx.InsertRecord(c))
		}
		return nil
	}))
	checkRecord(t, s.Read(ctx, func(tx *Tx) error {
		var got Conversation
		checkRecord(t, tx.GetRecord(recordOrg, "me", "b", false, &got))
		if got != mine || got.UsageID != "first" || shared.UsageID != "a" {
			t.Fatal("wrong conversation or usage id")
		}
		if err := tx.GetRecord(recordOrg, "me", "c", false, &Conversation{}); !errors.Is(err, ErrRecordMissing) {
			t.Fatal("other owner visible")
		}
		for scope, want := range map[Label][]ID{"": {"a", "b"}, "org": {"a"}, "user": {"b"}} {
			var ids []ID
			var c Conversation
			checkRecord(t, tx.ListRecords(recordOrg, "me", scope, &c, func() error {
				if c.Entries != "" || c.OrgID != recordOrg {
					t.Fatal("unexpected conversation payload")
				}
				ids = append(ids, c.ID)
				return nil
			}))
			if !slices.Equal(ids, want) {
				t.Fatalf("scope %q got %v", scope, ids)
			}
		}
		return nil
	}))
	stale := mine
	mine.Entries = `[{"usageId":"new"}]`
	mine.CreatedUS = 0
	mine.UpdatedUS = 15
	checkRecord(t, s.Write(ctx, func(tx *Tx) error { return tx.UpdateRecord(recordOrg, "me", &mine) }))
	if mine.Version != 2 || mine.CreatedUS != 7 || mine.UsageID != "new" {
		t.Fatal("incorrect update result")
	}
	for _, write := range []func(*Tx) error{
		func(tx *Tx) error { return tx.UpdateRecord(recordOrg, "me", &stale) },
		func(tx *Tx) error { return tx.DeleteRecord(recordOrg, "me", &stale) },
	} {
		if err := s.Write(ctx, write); !errors.Is(err, ErrRecordConflict) || Class(err) != "conflict" {
			t.Fatal("expected stale conflict", Class(err))
		}
	}
	checkRecord(t, s.Read(ctx, func(tx *Tx) error {
		var got Conversation
		checkRecord(t, tx.GetRecord(recordOrg, "me", "b", false, &got))
		if got != mine {
			t.Fatal("stale write changed record")
		}
		return nil
	}))
}

func TestRecordWriteVisibility(t *testing.T) {
	s := recordStore(t)
	ctx := t.Context()
	foreign := testChat("foreign", "me")
	foreign.OrgID++
	for _, c := range []Conversation{testChat("private", "other"), foreign} {
		checkRecord(t, s.Write(ctx, func(tx *Tx) error { return tx.InsertRecord(&c) }))
		quota := func() PrivateUsage {
			var u PrivateUsage
			checkRecord(t, s.Read(ctx, func(tx *Tx) error {
				var err error
				u, err = tx.Quota(c.OrgID, c.OwnerSub)
				return err
			}))
			return u
		}
		before := quota()
		reject := func(name string, write func(*Tx) error) {
			t.Helper()
			err := s.Write(ctx, func(tx *Tx) error {
				if err := write(tx); err != nil {
					return err
				}
				// roll back an unexpected success so every check sees the same row.
				return errors.New("unexpected write")
			})
			if !errors.Is(err, ErrRecordMissing) && !errors.Is(err, ErrRecordConflict) {
				t.Error(c.ID, name, "expected missing or conflict", Class(err))
			}
			if quota() != before {
				t.Error(c.ID, name, "changed quota")
			}
		}
		edit := c
		edit.Title = "changed"
		reject("update", func(tx *Tx) error { return tx.UpdateRecord(recordOrg, "me", &edit) })
		reject("delete", func(tx *Tx) error { return tx.DeleteRecord(recordOrg, "me", &c) })
		d := ChatDigest{OrgID: c.OrgID, OwnerSub: c.OwnerSub, ConversationID: c.ID, DeletedMS: 10}
		reject("archive", func(tx *Tx) error { return tx.Archive(recordOrg, "me", d, c.Version) })
		checkRecord(t, s.Write(ctx, func(tx *Tx) error { return tx.Archive(c.OrgID, c.OwnerSub, d, c.Version) }))
		reject("restore", func(tx *Tx) error { return tx.Restore(recordOrg, "me", c.ID, 10, 20) })
		reject("delete archive", func(tx *Tx) error { return tx.DeleteArchived(recordOrg, "me", c.ID, 10) })
		checkRecord(t, s.Write(ctx, func(tx *Tx) error { return tx.Restore(c.OrgID, c.OwnerSub, c.ID, 10, 20) }))
	}
	// shared records remain visible to the caller. their scope cannot change.
	shared := testChat("shared", "")
	checkRecord(t, s.Write(ctx, func(tx *Tx) error { return tx.InsertRecord(&shared) }))
	checkRecord(t, s.Write(ctx, func(tx *Tx) error {
		private := shared
		private.Scope, private.OwnerSub = "user", "me"
		if err := tx.UpdateRecord(recordOrg, "me", &private); !errors.Is(err, ErrRecordConflict) {
			t.Fatal("changed shared scope", Class(err))
		}
		shared.Title = "edited"
		checkRecord(t, tx.UpdateRecord(recordOrg, "me", &shared))
		return tx.DeleteRecord(recordOrg, "me", &shared)
	}))
}

func TestRecordSkillDuplicate(t *testing.T) {
	s := recordStore(t)
	add := func(id ID, owner LongKey, name Label) error {
		return s.Write(t.Context(), func(tx *Tx) error {
			return tx.InsertRecord(&Skill{OrgID: recordOrg, Scope: "user", OwnerSub: owner, RecordMeta: RecordMeta{ID: id}, Name: name})
		})
	}
	checkRecord(t, add("a", "one", "run"))
	if err := add("b", "one", "run"); !errors.Is(err, ErrDuplicate) || Class(err) != "duplicate" {
		t.Fatal("expected duplicate", Class(err))
	}
	checkRecord(t, add("c", "two", "run"))
	checkRecord(t, add("d", "one", "Run"))
}
