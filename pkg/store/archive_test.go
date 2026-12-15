package store

import (
	"errors"
	"fmt"
	"sync"
	"testing"
)

func archiveChat(tx *Tx, c Conversation, ms int64) error {
	if err := tx.InsertRecord(&c); err != nil {
		return err
	}
	return tx.Archive(c.OrgID, c.OwnerSub, ChatDigest{OrgID: c.OrgID, OwnerSub: c.OwnerSub, ConversationID: c.ID, DeletedMS: ms, Digest: "summary"}, c.Version)
}

func TestArchiveHistory(t *testing.T) {
	s := recordStore(t)
	ctx := t.Context()
	chat := testChat("a", "me")
	chat.Entries = `[{"usageId":"label"}]`
	checkRecord(t, s.Write(ctx, func(tx *Tx) error {
		checkRecord(t, archiveChat(tx, chat, 10))
		checkRecord(t, archiveChat(tx, testChat("b", "me"), 10))
		checkRecord(t, archiveChat(tx, testChat("c", "me"), 9))
		checkRecord(t, archiveChat(tx, testChat("d", "other"), 11))
		return nil
	}))
	before := recount(t, s, "me")
	if before.Conversations != 3 {
		t.Fatal("archive dropped charge")
	}
	checkRecord(t, s.Read(ctx, func(tx *Tx) error {
		if err := tx.GetRecord(recordOrg, "me", "a", false, &Conversation{}); !errors.Is(err, ErrRecordMissing) {
			t.Fatal("archive visible")
		}
		if _, err := tx.ArchivedConversation(recordOrg, "other", "a", 10); !errors.Is(err, ErrRecordMissing) {
			t.Fatal("wrong owner")
		}
		c, err := tx.ArchivedConversation(recordOrg, "me", "a", 10)
		checkRecord(t, err)
		if c.Entries != chat.Entries || c.Version != 2 || c.UpdatedUS != chat.UpdatedUS {
			t.Fatal("wrong archive")
		}
		page, total, err := tx.DigestPage(recordOrg, "me", 10, 0, "", 1)
		checkRecord(t, err)
		if total != 3 || len(page) != 1 || page[0].ConversationID != "a" || !page[0].HasContent || page[0].UsageID != "label" {
			t.Fatal("first page")
		}
		page, total, err = tx.DigestPage(recordOrg, "me", 10, 10, "a", 3)
		checkRecord(t, err)
		if total != 3 || len(page) != 2 || page[0].ConversationID != "b" || !page[0].HasContent || page[1].HasContent {
			t.Fatal("cursor or retention cutoff")
		}
		labels, err := tx.UsageLabels(recordOrg, "me", []string{"label", "b", "d"})
		checkRecord(t, err)
		if len(labels) != 2 || labels["label"].Digest != "summary" || labels["b"].DeletedMS != 10 {
			t.Fatal("digest labels")
		}
		return nil
	}))
	if err := s.Write(ctx, func(tx *Tx) error { return tx.Restore(recordOrg, "me", "a", 9, 18) }); !errors.Is(err, ErrRecordMissing) {
		t.Fatal("wrong archive version")
	}
	checkRecord(t, s.Write(ctx, func(tx *Tx) error { return tx.Restore(recordOrg, "me", "a", 10, 18) }))
	if recount(t, s, "me") != before {
		t.Fatal("restore changed quota")
	}
	checkRecord(t, s.Write(ctx, func(tx *Tx) error {
		var got Conversation
		checkRecord(t, tx.GetRecord(recordOrg, "me", "a", false, &got))
		if got.UpdatedUS != 18 || got.Version != 3 || got.ArchivedMS != 0 {
			t.Fatal("restore metadata")
		}
		chat.ID = "e"
		checkRecord(t, archiveChat(tx, chat, 20))
		labels, err := tx.UsageLabels(recordOrg, "me", []string{"label"})
		checkRecord(t, err)
		if labels["label"] != (UsageLabel{ID: "a", Title: chat.Title}) {
			t.Fatal("live label must win")
		}
		checkRecord(t, tx.DeleteArchived(recordOrg, "me", "b", 10))
		n, err := tx.PurgeExpired(recordOrg, 10)
		checkRecord(t, err)
		if n != 1 {
			t.Fatal("expired count", n)
		}
		page, total, err := tx.DigestPage(recordOrg, "me", 1, 0, "", 3)
		checkRecord(t, err)
		if total != 2 || len(page) != 2 || page[1].ConversationID != "c" || page[1].HasContent {
			t.Fatal("digest after purge")
		}
		return tx.DeleteArchived(recordOrg, "me", "c", 9)
	}))
	if recount(t, s, "me").Conversations != 2 {
		t.Fatal("incorrect release")
	}
}

func TestArchivePurgeLimit(t *testing.T) {
	s := recordStore(t)
	ctx := t.Context()
	checkRecord(t, s.Write(ctx, func(tx *Tx) error {
		for i := range 258 {
			owner := LongKey("one")
			if i%2 == 1 {
				owner = "two"
			}
			if err := archiveChat(tx, testChat(ID(fmt.Sprintf("id-%03d", i)), owner), int64(i+1)); err != nil {
				return err
			}
		}
		return nil
	}))
	for _, want := range []int{256, 1, 0} {
		checkRecord(t, s.Write(ctx, func(tx *Tx) error {
			n, err := tx.PurgeExpired(recordOrg, 258)
			checkRecord(t, err)
			if n != want {
				t.Fatalf("purge %d, want %d", n, want)
			}
			return nil
		}))
		one, two := recount(t, s, "one"), recount(t, s, "two")
		if two.Conversations != 1 || (one.Conversations == 1) != (want == 256) {
			t.Fatal("batch boundary or owner mismatch")
		}
	}
}

func TestArchiveRestoreRace(t *testing.T) {
	for _, pair := range []string{"restore-purge", "delete-purge", "delete-restore"} {
		t.Run(pair, func(t *testing.T) {
			s := recordStore(t)
			ctx := t.Context()
			for i := range 16 {
				id := ID(fmt.Sprint(i))
				checkRecord(t, s.Write(ctx, func(tx *Tx) error { return archiveChat(tx, testChat(id, "me"), 10) }))
				var removed int
				purge := func(tx *Tx) error {
					var err error
					removed, err = tx.PurgeExpired(recordOrg, 11)
					return err
				}
				restore := func(tx *Tx) error { return tx.Restore(recordOrg, "me", id, 10, 20) }
				drop := func(tx *Tx) error { return tx.DeleteArchived(recordOrg, "me", id, 10) }
				a, b := restore, purge
				if pair != "restore-purge" {
					a = drop
				}
				if pair == "delete-restore" {
					b = restore
				}

				var left, right error
				var group sync.WaitGroup
				start := make(chan struct{})
				group.Go(func() { <-start; left = s.Write(ctx, a) })
				group.Go(func() { <-start; right = s.Write(ctx, b) })
				close(start)
				group.Wait()

				var restored, retainedDigest bool
				switch pair {
				case "restore-purge":
					checkRecord(t, right)
					if removed == 1 && errors.Is(left, ErrRecordMissing) {
						retainedDigest = true
					} else if removed == 0 && left == nil {
						restored = true
					} else {
						t.Fatal("restore and purge", removed, Class(left))
					}
				case "delete-purge":
					checkRecord(t, left)
					checkRecord(t, right)
					if removed < 0 || removed > 1 {
						t.Fatal("invalid purge count", removed)
					}
				case "delete-restore":
					restored = right == nil && errors.Is(left, ErrRecordMissing)
					if !restored && !(left == nil && errors.Is(right, ErrRecordMissing)) {
						t.Fatal("expected one winner", Class(left), Class(right))
					}
				}
				got := recount(t, s, "me")
				if got.Bytes < 0 || (got.Conversations == 1) != restored {
					t.Fatal("wrong charge after race")
				}
				checkRecord(t, s.Write(ctx, func(tx *Tx) error {
					_, count, err := tx.DigestPage(recordOrg, "me", 1, 0, "", 1)
					checkRecord(t, err)
					if (count == 1) != retainedDigest {
						t.Fatal("wrong digest count", count)
					}
					if retainedDigest {
						return drop(tx)
					}
					if restored {
						var c Conversation
						checkRecord(t, tx.GetRecord(recordOrg, "me", id, true, &c))
						return tx.DeleteRecord(recordOrg, "me", &c)
					}
					return nil
				}))
				if recount(t, s, "me").Bytes != 0 {
					t.Fatal("residual charge")
				}
			}
		})
	}
}
