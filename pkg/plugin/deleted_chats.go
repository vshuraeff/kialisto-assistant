package plugin

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

type digestLabel struct {
	Title     string `json:"title"`
	Digest    string `json:"digest"`
	DeletedMS int64  `json:"deletedMs"`
}

const usageLabel = "coalesce(nullif(usage_id,''),conversation_id)"

type deletedChat struct {
	usageID    string
	HasContent bool `json:"hasContent"`
	digestLabel
	Conversation string   `json:"conversationId"`
	Provider     string   `json:"provider"`
	Model        string   `json:"model"`
	Total        usageSum `json:"total"`
}

type deletedPage struct {
	Count int                        `json:"count"`
	Items contract.List[deletedChat] `json:"items"`
	Next  string                     `json:"nextCursor,omitempty"`
}

var errDigestPage = &contract.Error{Code: contract.CodeInvalidRequest, Message: "Reload archived chats and try again."}

// never hold a write lock while waiting for a model. the archive rechecks the
// same owner and version before the digest can become visible.
func (a *App) prepareDigest(r *http.Request, c recordCaller, id string, version int64) *deletedChat {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	d := &deletedChat{usageID: id}
	var raw []byte
	if err := a.records.db.QueryRowContext(ctx, `SELECT title,entries FROM sha_assistant_conversations
		WHERE org_id=$1 AND scope='user' AND owner_sub=$2 AND id=$3 AND version=$4 AND archived_ms=0`, c.org, c.sub, id, version).Scan(&d.Title, &raw); err != nil {
		return nil
	}
	var entries []contract.ConversationEntry
	if json.Unmarshal(raw, &entries) == nil && len(entries) > 0 {
		if entries[0].UsageID != "" {
			d.usageID = entries[0].UsageID
		}
		for i := len(entries) - 1; i >= 0; i-- {
			if e := entries[i]; e.Message.Role == contract.RoleAssistant && e.Model != "" {
				d.Provider, d.Model = e.Provider, e.Model
				break
			}
		}
		d.Digest = a.chatDigest(ctx, r, d.usageID, entries)
	}
	return d
}

func (d *deletedChat) save(ctx context.Context, tx *sql.Tx, c recordCaller, id string) error {
	ms := time.Now().UnixMilli()
	if _, err := tx.ExecContext(ctx, `UPDATE sha_assistant_conversations SET archived_ms=$4,version=version+1
		WHERE org_id=$1 AND owner_sub=$2 AND id=$3`, c.org, c.sub, id, ms); err != nil {
		return err
	}
	// v8 used the digest key as the usage label, which must survive the move.
	if _, err := tx.ExecContext(ctx, `UPDATE sha_assistant_chat_digest SET conversation_id=$4,usage_id=$3
		WHERE org_id=$1 AND owner_sub=$2 AND conversation_id=$3 AND usage_id=''`, c.org, c.sub, id, uuid.NewString()); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO sha_assistant_chat_digest
		(org_id,owner_sub,conversation_id,deleted_ms,title,digest,provider,model,usage_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		c.org, c.sub, id, ms, d.Title, d.Digest, d.Provider, d.Model, d.usageID)
	return err
}

func (a *App) digestCutoff() int64 {
	return time.Now().UTC().AddDate(0, 0, -a.usage.retention).UnixMilli()
}

func (a *App) deletedChats(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	s := a.records
	c, err := s.identity.caller(r)
	if err != nil {
		writeError(w, recordError(err))
		return
	}
	if c.sub == "" {
		writeError(w, c.privateProblem())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	if problem := s.ensureOpen(ctx); problem != nil {
		writeError(w, problem)
		return
	}
	q := r.URL.Query()
	if id := r.PathValue("id"); id != "" {
		ms, err := strconv.ParseInt(q.Get("deletedMs"), 10, 64)
		if err != nil || ms <= 0 || len(q) != 1 || len(q["deletedMs"]) != 1 || uuid.Validate(id) != nil {
			writeError(w, errDigestPage)
			return
		}
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			if ms < a.digestCutoff() {
				writeError(w, errRecordMissing)
				return
			}
			row := s.db.QueryRowContext(ctx, "SELECT "+recordMetaColumns+","+conversationTable.columns+" FROM sha_assistant_conversations"+archivedWhere, c.org, c.sub, id, ms)
			value, err := s.scan(conversationTable, row, false)
			if err != nil {
				writeError(w, recordError(c.lookupError(err)))
			} else if r.Method == http.MethodGet {
				writeJSON(w, http.StatusOK, value)
			}
			return
		}
		if err := a.changeArchive(ctx, c, id, ms, r.Method == http.MethodPost); err != nil {
			writeError(w, recordError(err))
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
		return
	}
	if len(q) > 0 && (len(q) != 1 || len(q["cursor"]) != 1) {
		writeError(w, errDigestPage)
		return
	}
	page, err := a.deletedPage(ctx, c, q.Get("cursor"))
	if err != nil {
		writeError(w, recordError(err))
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (a *App) deletedPage(ctx context.Context, c recordCaller, cursor string) (*deletedPage, error) {
	const size = 25
	args := []any{c.org, c.sub, a.digestCutoff()}
	query := `SELECT conversation_id,deleted_ms,title,digest,provider,model,` + usageLabel + `,
		deleted_ms>=$3 AND EXISTS (SELECT 1 FROM sha_assistant_conversations c
			WHERE c.org_id=d.org_id AND c.owner_sub=d.owner_sub AND c.id=d.conversation_id AND c.archived_ms=d.deleted_ms)
		FROM sha_assistant_chat_digest d WHERE org_id=$1 AND owner_sub=$2`
	if cursor != "" {
		date, id, _ := strings.Cut(cursor, ".")
		ms, err := strconv.ParseInt(date, 10, 64)
		if err != nil || ms <= 0 || uuid.Validate(id) != nil {
			return nil, errDigestPage
		}
		query += " AND (deleted_ms<$4 OR (deleted_ms=$4 AND conversation_id>$5))"
		args = append(args, ms, id)
	}
	tx, err := a.records.usageSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	page := &deletedPage{}
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM sha_assistant_chat_digest WHERE org_id=$1 AND owner_sub=$2", c.org, c.sub).Scan(&page.Count); err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, query+" ORDER BY deleted_ms DESC,conversation_id LIMIT "+strconv.Itoa(size+1), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		if len(page.Items) == size {
			last := page.Items[size-1]
			page.Next = strconv.FormatInt(last.DeletedMS, 10) + "." + last.Conversation
			break
		}
		var d deletedChat
		if err := rows.Scan(&d.Conversation, &d.DeletedMS, &d.Title, &d.Digest, &d.Provider, &d.Model, &d.usageID, &d.HasContent); err != nil {
			return nil, err
		}
		page.Items = append(page.Items, d)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(page.Items) == 0 {
		return page, nil
	}
	prices, err := a.usagePrices(ctx, tx, c.org)
	if err != nil {
		return nil, err
	}
	totals := make(map[string]*usageSum, len(page.Items))
	for i := range page.Items {
		d := &page.Items[i]
		totals[d.usageID] = &d.Total
	}
	_, err = readUsageRows(ctx, tx, prices, c, usageQuery{chatTotals: totals})
	for i := range page.Items {
		d := &page.Items[i]
		d.Total = *totals[d.usageID]
	}
	return page, err
}
