package plugin

import (
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

const (
	maxPrivateConversations       = 2000
	maxPrivateBytes               = 256 << 20
	maxMemoryPrivateConversations = 200
	maxMemoryPrivateBytes         = 16 << 20
)

// reserve a separate pool for storage, allowing two writes from a caller's different tabs.
var processRecordWrites = chatAdmission{processLimit: 4, userLimit: 2}

func (s *recordStore) checkPrivateQuota(tx *store.Tx, c recordCaller) error {
	usage, err := tx.Quota(c.org, store.LongKey(c.sub))
	if err != nil {
		return err
	}
	if s.cfg.Kind == store.Memory {
		if usage.Conversations > maxMemoryPrivateConversations || usage.Bytes > maxMemoryPrivateBytes {
			return &contract.Error{Code: contract.CodePayloadTooLarge, Message: "Private storage exceeds 200 conversations or 16 MiB. Permanently delete archived chats or remove other private records, then try again."}
		}
	} else if usage.Conversations > maxPrivateConversations || usage.Bytes > maxPrivateBytes {
		return &contract.Error{Code: contract.CodePayloadTooLarge, Message: "Private storage exceeds 2000 conversations or 256 MiB. Permanently delete archived chats or remove other private records, then try again."}
	}
	return nil
}
