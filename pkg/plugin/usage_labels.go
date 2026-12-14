package plugin

import (
	"context"
	"strconv"
	"strings"
)

type usageRecord struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// A page has one owner. Only the personal view gets a live record link.
func (s *recordStore) labelUsage(ctx context.Context, c recordCaller, q usageQuery, groups []*usageGroup) error {
	byID := make(map[string]*usageGroup, len(groups))
	args := []any{c.org, c.sub}
	var params []string
	for _, g := range groups {
		byID[g.Conversation] = g
		args = append(args, g.Conversation)
		params = append(params, "$"+strconv.Itoa(len(args)))
	}
	ids := " IN (" + strings.Join(params, ",") + ")"
	if q.admin {
		args[1] = groups[0].owner
	}
	label := "json_extract(entries,'$[0].usageId')"
	if _, pg := s.recordDriver.(*postgresRecords); pg {
		label = "entries::json->0->>'usageId'"
	}
	live := " FROM sha_assistant_conversations WHERE org_id=$1 AND owner_sub=$2 AND scope='user' AND archived_ms=0"
	query := "SELECT " + usageLabel + ",title,digest,deleted_ms FROM sha_assistant_chat_digest WHERE org_id=$1 AND owner_sub=$2 AND " + usageLabel + ids +
		" AND " + usageLabel + " NOT IN (SELECT coalesce(" + label + ",id)" + live + ") ORDER BY deleted_ms,conversation_id"
	deleted, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer deleted.Close()
	for deleted.Next() {
		var id string
		var d digestLabel
		if err := deleted.Scan(&id, &d.Title, &d.Digest, &d.DeletedMS); err != nil {
			return err
		}
		byID[id].Deleted = &d
	}
	if err := deleted.Err(); err != nil {
		return err
	}
	query = "SELECT id,title,label FROM (SELECT id,title,updated_at,coalesce(" + label + ",id) AS label" + live + ") AS mine WHERE label" + ids + " ORDER BY updated_at,id"
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var record usageRecord
		if err := rows.Scan(&record.ID, &record.Title, &id); err != nil {
			return err
		}
		if q.admin {
			byID[id].Title = strings.TrimSpace(record.Title)
		} else {
			byID[id].Record = &record
		}
	}
	if err := rows.Err(); err != nil || !q.admin {
		return err
	}

	// Only chats without a title need the first request date for their fallback label.
	args = args[:2]
	for _, g := range groups {
		if g.Title == "" && g.Deleted == nil {
			args = append(args, g.Conversation)
		}
	}
	if len(args) == 2 {
		return nil
	}
	ids = " IN (" + strings.Join(params[:len(args)-2], ",") + ")"
	filter := " WHERE org_id=$1 AND owner_sub=$2 AND conversation_id" + ids
	rows, err = s.db.QueryContext(ctx, "SELECT conversation_id,min(stamp) FROM (SELECT conversation_id,started_ms AS stamp FROM sha_assistant_usage_ledger"+filter+" UNION ALL SELECT conversation_id,hour_ms AS stamp FROM sha_assistant_usage_hour"+filter+") AS history GROUP BY conversation_id", args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var ms int64
		if err := rows.Scan(&id, &ms); err != nil {
			return err
		}
		byID[id].Start = &ms
	}
	return rows.Err()
}
