package plugin

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

type digestLabel struct {
	Title     string `json:"title"`
	Digest    string `json:"digest"`
	DeletedMS int64  `json:"deletedMs"`
}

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
	Count int64                      `json:"count"`
	Items contract.List[deletedChat] `json:"items"`
	Next  string                     `json:"nextCursor,omitempty"`
}

var errDigestPage = &contract.Error{Code: contract.CodeInvalidRequest, Message: "Reload archived chats and try again."}

// never hold a write lock while waiting for a model. the archive rechecks the
// same owner and version before the digest can become visible.
func (a *App) prepareDigest(r *http.Request, c recordCaller, id string, version int64) *store.ChatDigest {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	var chat store.Conversation
	err := a.records.db.Read(ctx, func(tx *store.Tx) error {
		return tx.GetRecord(c.org, store.LongKey(c.sub), store.ID(id), false, &chat)
	})
	if err != nil || chat.Scope != store.Label(contract.ScopeUser) || chat.Version != version {
		return nil
	}
	d := &store.ChatDigest{OrgID: c.org, OwnerSub: store.LongKey(c.sub), ConversationID: chat.ID}
	var entries []contract.ConversationEntry
	if json.Unmarshal([]byte(chat.Entries), &entries) == nil && len(entries) > 0 {
		for i := len(entries) - 1; i >= 0; i-- {
			if e := entries[i]; e.Message.Role == contract.RoleAssistant && e.Model != "" {
				d.Provider, d.Model = e.Provider, e.Model
				break
			}
		}
		d.Digest = a.chatDigest(ctx, r, chat.UsageID, entries)
	}
	return d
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
			var chat store.Conversation
			err := s.db.Read(ctx, func(tx *store.Tx) error {
				var err error
				chat, err = tx.ArchivedConversation(c.org, store.LongKey(c.sub), store.ID(id), ms)
				return err
			})
			if err != nil {
				writeError(w, recordError(err))
				return
			}
			value, err := s.recordView(&chat, false)
			if err != nil {
				writeError(w, recordError(err))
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
	var ms int64
	var id string
	if cursor != "" {
		date, cursorID, found := strings.Cut(cursor, ".")
		var err error
		ms, err = strconv.ParseInt(date, 10, 64)
		if err != nil || ms <= 0 || !found || uuid.Validate(cursorID) != nil {
			return nil, errDigestPage
		}
		id = cursorID
	}
	cutoff := a.digestCutoff()
	page := &deletedPage{}
	err := a.records.db.Read(ctx, func(tx *store.Tx) error {
		items, count, err := tx.DigestPage(c.org, store.LongKey(c.sub), cutoff, ms, store.ID(id), size+1)
		if err != nil {
			return err
		}
		page.Count = count
		if len(items) > size {
			last := items[size-1]
			page.Next = strconv.FormatInt(last.DeletedMS, 10) + "." + string(last.ConversationID)
			items = items[:size]
		}
		if len(items) == 0 {
			return nil
		}
		for _, item := range items {
			page.Items = append(page.Items, deletedChat{
				usageID: item.UsageID, HasContent: item.HasContent,
				digestLabel:  digestLabel{Title: item.Title, Digest: item.Digest, DeletedMS: item.DeletedMS},
				Conversation: string(item.ConversationID), Provider: item.Provider, Model: item.Model,
			})
		}
		prices, err := a.usagePrices(tx.Context(), tx, c.org)
		if err != nil {
			return err
		}
		totals := make(map[string]*usageSum, len(page.Items))
		for i := range page.Items {
			d := &page.Items[i]
			totals[d.usageID] = &d.Total
		}
		if _, err := readUsageRows(tx.Context(), tx, prices, c, usageQuery{chatTotals: totals}); err != nil {
			return err
		}
		for i := range page.Items {
			d := &page.Items[i]
			d.Total = *totals[d.usageID]
		}
		return nil
	})
	return page, err
}
