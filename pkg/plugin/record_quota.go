package plugin

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const (
	maxPrivateConversations = 2000
	maxPrivateBytes         = 256 << 20
)

// reserve a separate pool for storage, allowing two writes from a caller's different tabs.
var processRecordWrites = chatAdmission{processLimit: 4, userLimit: 2}

func (t recordTable) createUsageTriggers(ctx context.Context, tx *sql.Tx) error {
	count := 0
	if t.name == "conversations" {
		count = 1
	}
	// charge UTF-8 column bytes and the four 64-bit metadata values on every private row.
	rowBytes := func(prefix string) string {
		sum := "32"
		for _, column := range strings.Split("id,scope,owner_sub,"+t.columns, ",") {
			sum += "+octet_length(" + prefix + "." + column + ")"
		}
		return "(" + sum + ")"
	}
	newBytes, oldBytes := rowBytes("NEW"), rowBytes("OLD")
	_, err := tx.ExecContext(ctx, fmt.Sprintf(`
		CREATE TRIGGER %[1]s_usage_insert AFTER INSERT ON %[1]s WHEN NEW.scope='user' BEGIN
			INSERT INTO sha_assistant_private_usage VALUES(NEW.org_id,NEW.owner_sub,%[2]d,%[3]s)
			ON CONFLICT(org_id,owner_sub) DO UPDATE SET
				conversations=conversations+excluded.conversations, bytes=bytes+excluded.bytes;
		END;
		CREATE TRIGGER %[1]s_usage_update AFTER UPDATE ON %[1]s WHEN NEW.scope='user' BEGIN
			UPDATE sha_assistant_private_usage SET bytes=bytes+%[3]s-%[4]s WHERE org_id=NEW.org_id AND owner_sub=NEW.owner_sub;
		END;
		CREATE TRIGGER %[1]s_usage_delete AFTER DELETE ON %[1]s WHEN OLD.scope='user' BEGIN
			UPDATE sha_assistant_private_usage SET bytes=bytes-%[4]s, conversations=conversations-%[2]d
				WHERE org_id=OLD.org_id AND owner_sub=OLD.owner_sub;
			DELETE FROM sha_assistant_private_usage WHERE org_id=OLD.org_id AND owner_sub=OLD.owner_sub AND bytes=0;
		END;`, t.sqlName(), count, newBytes, oldBytes))
	return err
}

func checkPrivateQuota(ctx context.Context, tx *sql.Tx, c recordCaller) error {
	var count, size int64
	if err := tx.QueryRowContext(ctx, "SELECT conversations,bytes FROM sha_assistant_private_usage WHERE org_id=$1 AND owner_sub=$2", c.org, c.sub).Scan(&count, &size); err != nil {
		return err
	}
	if count > maxPrivateConversations || size > maxPrivateBytes {
		return &contract.Error{Code: contract.CodePayloadTooLarge, Message: "Private storage exceeds 2000 conversations or 256 MiB. Permanently delete archived chats or remove other private records, then try again."}
	}
	return nil
}
