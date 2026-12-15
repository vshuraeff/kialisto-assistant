package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func (a *App) registerRecords(mux *http.ServeMux) {
	for _, table := range slices.Concat(recordTables, []recordTable{serverTable}) {
		path := "/v1/" + table.name
		if table.name == serverTable.name {
			path = "/v1/mcp/servers"
		}
		handler := func(w http.ResponseWriter, r *http.Request) {
			value, status, err := a.serveRecord(r, table)
			if err != nil {
				problem := recordError(err)
				if problem == errStorage && err != errStorage {
					warnRecordFailure(r.Method, store.Class(err))
				}
				status, value = contract.ToErrorResponse(problem)
			}
			if value != nil && r.Method != http.MethodHead {
				writeJSON(w, status, value)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(status)
		}
		for _, route := range []string{"GET " + path, "POST " + path, "GET " + path + "/{id}", "PUT " + path + "/{id}", "DELETE " + path + "/{id}"} {
			mux.HandleFunc(route, handler)
		}
	}
}

func (a *App) serveRecord(r *http.Request, t recordTable) (any, int, error) {
	s := a.records
	ctx := r.Context()
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodDelete:
		user := backend.UserFromContext(ctx)
		if user == nil || user.Login == "" {
			return nil, 0, errIdentity
		}
		if !processRecordWrites.tryAcquire(user.Login) {
			return nil, 0, &contract.Error{Code: contract.CodeTooManyRequests, Message: "Too many record writes are running. Wait for one to finish, then try again."}
		}
		defer processRecordWrites.release(user.Login)
	}
	caller, err := s.identity.caller(r)
	if err != nil {
		return nil, 0, err
	}
	if problem := s.ensureOpen(r.Context()); problem != nil {
		return nil, 0, problem
	}
	id := r.PathValue("id")
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		if id == "" {
			result, err := s.list(r, t, caller)
			return result, http.StatusOK, err
		}
		if len(id) > recordIDLimit {
			return nil, 0, caller.lookupError(store.ErrRecordMissing)
		}
		row := t.newRow()
		err := s.db.Read(ctx, func(tx *store.Tx) error {
			return tx.GetRecord(caller.org, store.LongKey(caller.sub), store.ID(id), false, row)
		})
		if err != nil {
			return nil, 0, caller.lookupError(err)
		}
		result, err := s.recordView(row, false)
		return result, http.StatusOK, err
	}
	var input recordWrite
	if r.Method == http.MethodDelete {
		query, parseErr := url.ParseQuery(r.URL.RawQuery)
		if parseErr != nil && t.name == conversationTable.name {
			return nil, 0, &contract.Error{Code: contract.CodeInvalidRequest, Message: "Invalid deletion parameters."}
		}
		values := query["version"]
		if len(values) == 1 {
			input.version, err = strconv.ParseInt(values[0], 10, 64)
		}
		if err != nil || input.version < 1 {
			return nil, 0, &contract.Error{Code: contract.CodeInvalidRequest, Field: "version", Message: "Send the positive version of the record."}
		}
		if t.name == conversationTable.name {
			if flags, ok := query["permanent"]; ok {
				if len(flags) != 1 || flags[0] != "true" {
					return nil, 0, &contract.Error{Code: contract.CodeInvalidRequest, Field: "permanent", Message: "Use permanent=true only to delete a shared chat."}
				}
				input.permanent = true
			} else if caller.sub != "" && len(id) <= recordIDLimit {
				input.digest = a.prepareDigest(r, caller, id, input.version)
			}
		}
	} else {
		input, err = t.decode(r.Body, id == "")
		if err != nil {
			return nil, 0, err
		}
	}
	if len(id) > recordIDLimit {
		return nil, 0, caller.lookupError(store.ErrRecordMissing)
	}
	return s.write(ctx, t, caller, id, input, r.Method)
}

func (c recordCaller) lookupError(err error) error {
	if errors.Is(err, store.ErrRecordMissing) {
		if c.sub == "" {
			return c.privateProblem()
		}
		return errRecordMissing
	}
	return err
}

func (s *recordStore) list(r *http.Request, t recordTable, c recordCaller) (any, error) {
	var scope contract.Scope
	if values, ok := r.URL.Query()["scope"]; ok {
		if len(values) != 1 || (values[0] != "org" && values[0] != "user") {
			return nil, &contract.Error{Code: contract.CodeInvalidRequest, Field: "scope", Message: "Scope must be org or user."}
		}
		scope = contract.Scope(values[0])
	}
	if c.sub == "" && scope != contract.ScopeOrg {
		return nil, c.privateProblem()
	}
	row := t.newRow()
	result := contract.ListResponse[json.RawMessage]{}
	size := len(`{"items":[]}`) + 1
	err := s.db.Read(r.Context(), func(tx *store.Tx) error {
		return tx.ListRecords(c.org, store.LongKey(c.sub), store.Label(scope), row, func() error {
			record, err := s.recordView(row, true)
			if err != nil {
				return err
			}
			data, err := json.Marshal(record)
			if err != nil {
				return err
			}
			size += len(data)
			if len(result.Items) > 0 {
				size++
			}
			if size > conversationLimit {
				return &contract.Error{Code: contract.CodePayloadTooLarge, Message: "This list exceeds 16 MiB. Try requesting one scope."}
			}
			result.Items = append(result.Items, data)
			return nil
		})
	})
	return result, err
}

func (s *recordStore) write(ctx context.Context, t recordTable, c recordCaller, id string, input recordWrite, method string) (any, int, error) {
	var result any
	status := http.StatusOK
	err := s.db.Write(ctx, func(tx *store.Tx) error {
		now := time.Now().UnixMicro()
		sub := store.LongKey(c.sub)
		var row store.RecordRow
		var scope contract.Scope
		if method == http.MethodPost {
			var err error
			scope = input.scope
			row, err = s.createRecord(tx, c, input, now)
			if err != nil {
				return err
			}
			status = http.StatusCreated
		} else {
			current := t.newRow()
			if err := tx.GetRecord(c.org, sub, store.ID(id), true, current); err != nil {
				return c.lookupError(err)
			}
			meta, storedScope := recordMeta(current)
			scope = contract.Scope(storedScope)
			if scope == contract.ScopeOrg && !c.admin {
				return errRecordForbidden
			}
			if meta.Version != input.version {
				return errRecordConflict
			}
			if method == http.MethodDelete {
				status = http.StatusNoContent
				if t.name == conversationTable.name {
					return deleteConversation(tx, c, current.(*store.Conversation), input)
				}
				return tx.DeleteRecord(c.org, sub, current)
			}
			owner := sub
			if scope == contract.ScopeOrg {
				owner = ""
			}
			meta.UpdatedUS = now
			var err error
			row, err = s.recordRow(store.Record{OrgID: c.org, Scope: storedScope, OwnerSub: owner, RecordMeta: meta}, input.fields, current)
			if err != nil {
				return err
			}
			if err := tx.UpdateRecord(c.org, sub, row); err != nil {
				return err
			}
		}
		if scope == contract.ScopeUser {
			if err := s.checkPrivateQuota(tx, c); err != nil {
				return err
			}
		}
		var err error
		result, err = s.recordView(row, false)
		return err
	})
	if _, skill := input.fields.(*contract.SkillFields); skill && errors.Is(err, store.ErrDuplicate) {
		return nil, 0, &contract.Error{Code: contract.CodeAlreadyExists, Field: "name", Message: "A skill with this name already exists in this scope."}
	}
	if err != nil {
		return nil, 0, err
	}
	return result, status, nil
}

func (s *recordStore) createRecord(tx *store.Tx, c recordCaller, input recordWrite, now int64) (store.RecordRow, error) {
	owner := store.LongKey(c.sub)
	if input.scope == contract.ScopeOrg {
		if !c.admin {
			return nil, errRecordForbidden
		}
		owner = ""
	} else if owner == "" {
		return nil, c.privateProblem()
	}
	scope := store.Label(input.scope)
	if _, server := input.fields.(*contract.MCPServerFields); server {
		var err error
		if owner == "" {
			err = tx.LockOrganization(c.org)
		} else {
			err = tx.LockOwner(c.org, owner)
		}
		if err != nil {
			return nil, err
		}
		count, err := tx.ServerCount(c.org, scope, owner)
		if err != nil {
			return nil, err
		}
		if count >= maxServersPerScope {
			return nil, &contract.Error{Code: contract.CodePayloadTooLarge, Message: "The server list is full in this scope. Remove a server before adding one."}
		}
	}
	meta := store.RecordMeta{ID: store.ID(uuid.NewString()), CreatedUS: now, UpdatedUS: now}
	row, err := s.recordRow(store.Record{OrgID: c.org, Scope: scope, OwnerSub: owner, RecordMeta: meta}, input.fields, nil)
	if err != nil {
		return nil, err
	}
	if err := tx.InsertRecord(row); err != nil {
		return nil, err
	}
	return row, nil
}
