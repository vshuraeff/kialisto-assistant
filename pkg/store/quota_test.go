package store

import (
	"errors"
	"fmt"
	"sync"
	"testing"
)

// recompute from the stored payloads in Go, including archived chats.
func recount(t *testing.T, s *Store, owner LongKey) PrivateUsage {
	t.Helper()
	want := PrivateUsage{OrgID: recordOrg, OwnerSub: owner}
	add := func(id ID, n int) { want.Bytes += int64(32 + len(id) + len("user") + len(owner) + n) }
	checkRecord(t, s.Read(t.Context(), func(tx *Tx) error {
		var chats []Conversation
		var skills []Skill
		var rules []Rule
		var starts []Quickstart
		var servers []MCPServer
		for _, rows := range []any{&chats, &skills, &rules, &starts, &servers} {
			checkRecord(t, tx.db.Where("org_id = ? AND scope = 'user' AND owner_sub = ?", recordOrg, owner).Find(rows).Error)
		}
		want.Conversations = int64(len(chats))
		for _, c := range chats {
			add(c.ID, len(c.Title)+len(c.Mode)+len(c.Entries))
		}
		for _, r := range rules {
			add(r.ID, len(r.Name)+len(r.Content)+1)
		}
		for _, r := range skills {
			add(r.ID, len(r.Name)+len(r.Content)+len(r.Description)+1)
		}
		for _, r := range starts {
			add(r.ID, len(r.Title)+len(r.Description)+len(r.Prompt)+len(r.Mode))
		}
		for _, r := range servers {
			add(r.ID, len(r.Name)+len(r.URL)+len(r.Headers)+len(r.Approvals)+1)
		}
		got, err := tx.Quota(recordOrg, owner)
		checkRecord(t, err)
		if got != want {
			t.Fatalf("quota %d/%d, recount %d/%d", got.Conversations, got.Bytes, want.Conversations, want.Bytes)
		}
		return nil
	}))
	return want
}

func insertWithQuota(tx *Tx, row RecordRow) error {
	r := row.recordInfo()
	if err := tx.LockOwner(r.org, r.owner); err != nil {
		return err
	}
	u, err := tx.Quota(r.org, r.owner)
	if err != nil {
		return err
	}
	if u.Conversations < 0 || u.Bytes < 0 {
		return ErrDatabase
	}
	return tx.InsertRecord(row)
}

func TestQuotaConcurrent(t *testing.T) {
	s := recordStore(t)
	ctx := t.Context()
	const owner = "личный"
	contested := testChat("contested", "cycle")
	checkRecord(t, s.Write(ctx, func(tx *Tx) error { return insertWithQuota(tx, &contested) }))
	// race the same version before the 200 independent writes.
	var results [4]error
	ready := make(chan struct{})
	var group sync.WaitGroup
	for worker := range 4 {
		group.Go(func() {
			edit := contested
			edit.Title = fmt.Sprintf("worker %d", worker)
			<-ready
			results[worker] = s.Write(ctx, func(tx *Tx) error {
				return tx.UpdateRecord(recordOrg, "cycle", &edit)
			})
			for round := range 4 {
				id := ID(fmt.Sprintf("%d-%d", worker, round))
				r := testRecord(id, owner)
				chat := testChat(id, owner)
				rule := Rule{Record: r, Name: "rule", Content: "longer", Enabled: true}
				skill := Skill{OrgID: r.OrgID, Scope: r.Scope, OwnerSub: owner, RecordMeta: r.RecordMeta, Name: Label(id), Description: "説明"}
				start := Quickstart{Record: r, Title: "go", Prompt: "?", Mode: "ask"}
				server := MCPServer{Record: r, Name: "server", URL: "https://example.org", Approvals: "[]"}
				rows := []RecordRow{&chat, &rule, &skill, &start, &server}
				for step, op := range []func(*Tx, RecordRow) error{
					insertWithQuota,
					func(tx *Tx, row RecordRow) error { return tx.UpdateRecord(recordOrg, owner, row) },
					func(tx *Tx, row RecordRow) error { return tx.DeleteRecord(recordOrg, owner, row) },
				} {
					if step == 1 {
						chat.Entries = `[{"usageId":"chat"}]`
						rule.Enabled, rule.Content = false, ""
						skill.Content = "短"
						start.Prompt = "!"
						server.Headers = "sealed"
					}
					if step == 2 && round%2 == 1 {
						break
					}
					for _, row := range rows {
						if err := s.Write(ctx, func(tx *Tx) error { return op(tx, row) }); err != nil {
							t.Error("worker", worker, "round", round, "step", step, Class(err))
							return
						}
					}
				}
			}
		})
	}
	close(ready)
	group.Wait()
	var wins int
	for _, err := range results {
		if err == nil {
			wins++
		} else if !errors.Is(err, ErrRecordConflict) {
			t.Fatal("shared update", Class(err))
		}
	}
	if wins != 1 {
		t.Fatal("successful updates to one version", wins)
	}
	if got := recount(t, s, owner); got.Conversations != 8 || got.Bytes <= 0 {
		t.Fatal("missing writes")
	}
	// the last record of this owner releases the entire counter. the next
	// create must initialize it again, both after deletion and after purge.
	d := ChatDigest{OrgID: recordOrg, OwnerSub: "cycle", ConversationID: contested.ID, DeletedMS: 10}
	archive := func(tx *Tx) error {
		var current Conversation
		if err := tx.GetRecord(recordOrg, "cycle", contested.ID, true, &current); err != nil {
			return err
		}
		if err := tx.LockOwner(recordOrg, "cycle"); err != nil {
			return err
		}
		return tx.Archive(recordOrg, "cycle", d, current.Version)
	}
	before := recount(t, s, "cycle")
	checkRecord(t, s.Write(ctx, archive))
	checkRecord(t, s.Write(ctx, func(tx *Tx) error { return tx.Restore(recordOrg, "cycle", contested.ID, 10, 20) }))
	if recount(t, s, "cycle") != before {
		t.Fatal("restore changed the contested record's quota")
	}
	for _, remove := range []func(*Tx) error{
		func(tx *Tx) error { return tx.DeleteArchived(recordOrg, "cycle", contested.ID, 10) },
		func(tx *Tx) error { _, err := tx.PurgeExpired(recordOrg, 11); return err },
	} {
		checkRecord(t, s.Write(ctx, archive))
		checkRecord(t, s.Write(ctx, remove))
		if got := recount(t, s, "cycle"); got.Conversations != 0 || got.Bytes != 0 {
			t.Fatal("last record still charged")
		}
		checkRecord(t, s.Write(ctx, func(tx *Tx) error { return insertWithQuota(tx, &contested) }))
		if got := recount(t, s, "cycle"); got.Conversations != 1 || got.Bytes <= 0 {
			t.Fatal("recreated record missing charge")
		}
	}
}

func TestQuotaUnderflow(t *testing.T) {
	s := recordStore(t)
	c := testChat("a", "me")
	checkRecord(t, s.Write(t.Context(), func(tx *Tx) error { return tx.InsertRecord(&c) }))
	before := recount(t, s, "me")
	for _, delta := range []PrivateUsage{{Conversations: -2}, {Bytes: -before.Bytes - 1}} {
		err := s.Write(t.Context(), func(tx *Tx) error {
			return tx.changeUsage(recordOrg, "me", delta.Conversations, delta.Bytes)
		})
		if !errors.Is(err, ErrDatabase) || Class(err) != "database" {
			t.Error("counter underflow", Class(err))
		}
		if recount(t, s, "me") != before {
			t.Fatal("counter changed")
		}
	}
}

func TestQuotaRollback(t *testing.T) {
	s := recordStore(t)
	c := testChat("c", "me")
	limit := errors.New("caller refused write")
	err := s.Write(t.Context(), func(tx *Tx) error {
		checkRecord(t, tx.InsertRecord(&c))
		usage, err := tx.Quota(recordOrg, "me")
		checkRecord(t, err)
		if usage.Conversations != 1 || usage.Bytes <= 0 {
			t.Fatal("missing in-transaction charge")
		}
		return limit
	})
	if !errors.Is(err, limit) || recount(t, s, "me").Bytes != 0 {
		t.Fatal("quota rollback")
	}
}
