package store

import (
	"errors"
	"slices"
	"testing"
)

func TestMCPRecords(t *testing.T) {
	s := recordStore(t)
	mine := MCPServer{Record: testRecord("a", "me"), Enabled: true, Headers: "sealed", Approvals: "[]"}
	shared := MCPServer{Record: testRecord("b", ""), Enabled: true}
	shared.UpdatedUS++
	checkRecord(t, s.Write(t.Context(), func(tx *Tx) error {
		checkRecord(t, tx.LockOrganization(recordOrg))
		checkRecord(t, tx.LockOwner(recordOrg, "me"))
		for _, server := range []*MCPServer{&mine, &shared, {Record: testRecord("c", "other"), Enabled: true}, {Record: testRecord("d", "me")}} {
			checkRecord(t, tx.InsertRecord(server))
		}
		for _, r := range []Record{mine.Record, shared.Record} {
			n, err := tx.ServerCount(recordOrg, r.Scope, r.OwnerSub)
			checkRecord(t, err)
			if r.OwnerSub == "" && n != 1 || r.OwnerSub != "" && n != 2 {
				t.Fatal("scope count", n)
			}
		}
		return nil
	}))
	checkRecord(t, s.Write(t.Context(), func(tx *Tx) error {
		ids, err := tx.EnabledServerIDs(recordOrg, "me", 5)
		checkRecord(t, err)
		if !slices.Equal(ids, []ID{"b", "a"}) {
			t.Fatal("enabled order", ids)
		}
		ids, err = tx.EnabledServerIDs(recordOrg, "me", 1)
		checkRecord(t, err)
		if !slices.Equal(ids, []ID{"b"}) {
			t.Fatal("limit", ids)
		}
		got, err := tx.EnabledServer(recordOrg, "me", "a")
		checkRecord(t, err)
		if got != mine {
			t.Fatal("server mismatch")
		}
		var locked MCPServer
		checkRecord(t, tx.GetRecord(recordOrg, "me", "a", true, &locked))
		locked.Enabled = false
		locked.Headers = ""
		return tx.UpdateRecord(recordOrg, "me", &locked)
	}))
	checkRecord(t, s.Read(t.Context(), func(tx *Tx) error {
		for _, id := range []ID{"a", "c", "d"} {
			if _, err := tx.EnabledServer(recordOrg, "me", id); !errors.Is(err, ErrRecordMissing) {
				t.Fatal("unexpected server", id)
			}
		}
		var got MCPServer
		checkRecord(t, tx.GetRecord(recordOrg, "me", "a", false, &got))
		if got.Enabled || got.Headers != "" || got.Approvals != "[]" {
			t.Fatal("zero values or approvals lost")
		}
		return nil
	}))
}
