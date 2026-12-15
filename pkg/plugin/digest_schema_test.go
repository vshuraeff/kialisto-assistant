package plugin

import (
	"testing"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func TestDigestCatalogOpensStorage(t *testing.T) {
	f := newRecordFixture(t)
	s := &recordStore{cfg: f.app.records.cfg, identity: identityVerifier{issuer: f.issuer}}
	defer s.close()
	app := &App{records: s, providers: f.app.providers}
	app.digestCatalog(f.ctx, 1)
	if s.db == nil || s.installation != f.app.records.installation {
		t.Fatal("catalog lookup did not open the configured store")
	}
}

func TestRollupKeepsDigests(t *testing.T) {
	f := newRecordFixture(t)
	const org = int64(2147483648)
	const cutoffMS = int64(1766100239123)
	digests := []store.ChatDigest{
		{OrgID: org, OwnerSub: "user:1", ConversationID: "digest-retention", DeletedMS: cutoffMS - 1, Title: "First", Provider: "openai", Model: "model", UsageID: "digest-retention"},
		{OrgID: org, OwnerSub: "user:2", ConversationID: "digest-retention", DeletedMS: cutoffMS, Title: "Second", Digest: "Done", Provider: "openai", Model: "model", UsageID: "digest-retention"},
		{OrgID: org + 1, OwnerSub: "user:1", ConversationID: "digest-retention", DeletedMS: cutoffMS - 1, Title: "Third", Digest: "Done", Provider: "openai", Model: "model", UsageID: "digest-retention"},
	}
	db := fixtureDB(t, f.app)
	checkStore(t, db.Create(&digests).Error)
	checkStore(t, rollupUsage(t.Context(), f.app.records.db, org, time.UnixMilli(cutoffMS)))
	checkStore(t, f.app.records.db.Read(t.Context(), func(tx *store.Tx) error {
		for _, want := range digests {
			items, count, err := tx.DigestPage(want.OrgID, want.OwnerSub, cutoffMS, 0, "", 1)
			if err != nil {
				return err
			}
			if count != 1 || len(items) != 1 || items[0].ChatDigest != want {
				t.Errorf("rollup changed the digest for org %d and owner %s", want.OrgID, want.OwnerSub)
			}
		}
		return nil
	}))
}
