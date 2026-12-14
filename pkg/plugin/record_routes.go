package plugin

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const recordMetaColumns = "id,scope,version,created_at,updated_at"
const recordVisible = "org_id=$1 AND (scope='org' OR (scope='user' AND owner_sub=$2))"

func (t recordTable) visible() string {
	if t.name == conversationTable.name {
		return recordVisible + " AND archived_ms=0"
	}
	return recordVisible
}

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
					warnRecordFailure(r.Method, storageFailureClass(err))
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
		row := s.db.QueryRowContext(ctx, "SELECT "+recordMetaColumns+","+t.columns+" FROM "+t.sqlName()+" WHERE "+t.visible()+" AND id=$3", caller.org, caller.sub, id)
		result, err := s.scan(t, row, false)
		return result, http.StatusOK, caller.lookupError(err)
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
			} else if caller.sub != "" {
				input.digest = a.prepareDigest(r, caller, id, input.version)
			}
		}
	} else {
		input, err = t.decode(r.Body, id == "")
		if err != nil {
			return nil, 0, err
		}
	}
	return s.write(ctx, t, caller, id, input, r.Method)
}

func (c recordCaller) lookupError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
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
	columns := t.columns
	if t.name == "conversations" {
		columns = "title,mode"
	}
	query := "SELECT " + recordMetaColumns + "," + columns + " FROM " + t.sqlName() + " WHERE " + t.visible()
	args := []any{c.org, c.sub}
	if scope != "" {
		query += " AND scope=$3"
		args = append(args, scope)
	}
	rows, err := s.db.QueryContext(r.Context(), query+" ORDER BY updated_at DESC,id", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := contract.ListResponse[json.RawMessage]{}
	size := len(`{"items":[]}`) + 1
	for rows.Next() {
		record, err := s.scan(t, rows, true)
		if err != nil {
			return nil, err
		}
		data, err := json.Marshal(record)
		if err != nil {
			return nil, err
		}
		size += len(data)
		if len(result.Items) > 0 {
			size++
		}
		if size > conversationLimit {
			return nil, &contract.Error{Code: contract.CodePayloadTooLarge, Message: "This list exceeds 16 MiB. Try requesting one scope."}
		}
		result.Items = append(result.Items, data)
	}
	return result, rows.Err()
}

func (s *recordStore) write(ctx context.Context, t recordTable, c recordCaller, id string, input recordWrite, method string) (any, int, error) {
	_, postgres := s.recordDriver.(*postgresRecords)
	var opts *sql.TxOptions
	if postgres {
		// the quota check needs a fresh snapshot after acquiring the owner lock
		opts = &sql.TxOptions{Isolation: sql.LevelReadCommitted}
	}
	tx, err := s.db.BeginTx(ctx, opts)
	if err != nil {
		return nil, 0, err
	}
	defer tx.Rollback()
	var before int64
	now := time.Now().UTC().UnixMicro()
	status := http.StatusOK
	var row *sql.Row
	returning := " RETURNING " + recordMetaColumns + "," + t.columns
	if method == http.MethodPost {
		sub := c.sub
		if input.scope == contract.ScopeOrg {
			if !c.admin {
				return nil, 0, errRecordForbidden
			}
			sub = ""
		} else if sub == "" {
			return nil, 0, c.privateProblem()
		}
		if err := input.bindConversation(); err != nil {
			return nil, 0, err
		}
		if postgres {
			if err := lockOwner(ctx, tx, c, input.scope); err != nil {
				return nil, 0, err
			}
		}
		id = uuid.NewString()
		if input.server != nil {
			var n int
			if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM sha_assistant_mcp_servers WHERE org_id=$1 AND scope=$2 AND owner_sub=$3", c.org, input.scope, sub).Scan(&n); err != nil {
				return nil, 0, err
			}
			if n >= maxServersPerScope {
				return nil, 0, &contract.Error{Code: contract.CodePayloadTooLarge, Message: "The server list is full in this scope. Remove a server before adding one."}
			}
			input.values, err = s.serverValues(id, input.server, "", nil)
			if err != nil {
				return nil, 0, err
			}
		}
		values := append([]any{id, c.org, input.scope, sub, now, now}, input.values...)
		params := make([]string, len(input.values))
		for i := range params {
			params[i] = "$" + strconv.Itoa(7+i)
		}
		row = tx.QueryRowContext(ctx, "INSERT INTO "+t.sqlName()+" (id,org_id,scope,owner_sub,version,created_at,updated_at,"+t.columns+
			") VALUES ($1,$2,$3,$4,1,$5,$6,"+strings.Join(params, ",")+")"+returning, values...)
		status = http.StatusCreated
	} else {
		var scope contract.Scope
		var version int64
		where := " WHERE " + t.visible() + " AND id=$3"
		args := []any{c.org, c.sub, id}
		selectRow := "SELECT scope,version FROM " + t.sqlName() + where
		if postgres {
			selectRow += " FOR UPDATE"
		}
		if err := tx.QueryRowContext(ctx, selectRow, args...).Scan(&scope, &version); err != nil {
			return nil, 0, c.lookupError(err)
		}
		if scope == contract.ScopeOrg && !c.admin {
			return nil, 0, errRecordForbidden
		}
		if version != input.version {
			return nil, 0, errRecordConflict
		}
		if method == http.MethodDelete && t.name == conversationTable.name {
			if scope == contract.ScopeOrg && !input.permanent {
				return nil, 0, &contract.Error{Code: contract.CodeInvalidRequest, Field: "permanent", Message: "Shared chats cannot be archived. Confirm permanent deletion with permanent=true."}
			}
			if scope == contract.ScopeUser {
				if input.permanent {
					return nil, 0, &contract.Error{Code: contract.CodeInvalidRequest, Field: "permanent", Message: "Archive this chat before deleting it permanently."}
				}
				if input.digest == nil {
					return nil, 0, errStorage
				}
				if err := input.digest.save(ctx, tx, c, id); err != nil {
					return nil, 0, err
				}
				return nil, http.StatusNoContent, tx.Commit()
			}
		}
		input.scope = scope
		if postgres && scope == contract.ScopeUser {
			if err := lockOwner(ctx, tx, c, scope); err != nil {
				return nil, 0, err
			}
			before, err = t.charge(ctx, tx, c, id)
			if err != nil {
				return nil, 0, err
			}
		}
		args = append(args, version)
		where += " AND version=$4"
		if method == http.MethodDelete {
			if _, err := tx.ExecContext(ctx, "DELETE FROM "+t.sqlName()+where, args...); err != nil {
				return nil, 0, err
			}
			if postgres && scope == contract.ScopeUser {
				if err := t.adjustUsage(ctx, tx, c, id, method, before); err != nil {
					return nil, 0, err
				}
			}
			return nil, http.StatusNoContent, tx.Commit()
		}
		if err := input.bindConversation(); err != nil {
			return nil, 0, err
		}
		if input.server != nil {
			var previousURL string
			var previousHeaders []byte
			if err := tx.QueryRowContext(ctx, "SELECT url,headers FROM sha_assistant_mcp_servers"+where, args...).Scan(&previousURL, &previousHeaders); err != nil {
				return nil, 0, err
			}
			input.values, err = s.serverValues(id, input.server, previousURL, previousHeaders)
			if err != nil {
				return nil, 0, err
			}
		}
		set := strings.Split(t.columns+",updated_at", ",")
		for i := range set {
			set[i] += "=$" + strconv.Itoa(len(args)+1+i)
		}
		args = append(args, input.values...)
		row = tx.QueryRowContext(ctx, "UPDATE "+t.sqlName()+" SET "+strings.Join(set, ",")+",version=version+1"+where+returning, append(args, now)...)
	}
	result, err := s.scan(t, row, false)
	if err != nil {
		return nil, 0, err
	}
	if input.scope == contract.ScopeUser {
		if postgres {
			if err := t.adjustUsage(ctx, tx, c, id, method, before); err != nil {
				return nil, 0, err
			}
		}
		if err := checkPrivateQuota(ctx, tx, c); err != nil {
			return nil, 0, err
		}
	}
	return result, status, tx.Commit()
}
