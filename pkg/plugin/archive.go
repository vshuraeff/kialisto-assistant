package plugin

import (
	"context"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func deleteConversation(tx *store.Tx, c recordCaller, chat *store.Conversation, input recordWrite) error {
	sub := store.LongKey(c.sub)
	if chat.Scope == store.Label(contract.ScopeOrg) {
		if !input.permanent {
			return &contract.Error{Code: contract.CodeInvalidRequest, Field: "permanent", Message: "Shared chats cannot be archived. Confirm permanent deletion with permanent=true."}
		}
		return tx.DeleteRecord(c.org, sub, chat)
	}
	if input.permanent {
		return &contract.Error{Code: contract.CodeInvalidRequest, Field: "permanent", Message: "Archive this chat before deleting it permanently."}
	}
	if input.digest == nil {
		return errStorage
	}
	d := *input.digest
	d.DeletedMS = time.Now().UnixMilli()
	return tx.Archive(c.org, sub, d, chat.Version)
}

func (a *App) changeArchive(ctx context.Context, c recordCaller, id string, ms int64, restore bool) error {
	return a.records.db.Write(ctx, func(tx *store.Tx) error {
		if restore {
			if ms < a.digestCutoff() {
				return errRecordMissing
			}
			return tx.Restore(c.org, store.LongKey(c.sub), store.ID(id), ms, time.Now().UnixMicro())
		}
		return tx.DeleteArchived(c.org, store.LongKey(c.sub), store.ID(id), ms)
	})
}
