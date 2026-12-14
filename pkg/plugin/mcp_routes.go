package plugin

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/mcpclient"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

var processMCPLists = chatAdmission{processLimit: 16, userLimit: 2}
var processMCPCalls = chatAdmission{processLimit: 16, userLimit: 2}

func (s *recordStore) registerMCP(mux *http.ServeMux) {
	var allowed []string
	if raw := strings.TrimSpace(os.Getenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS")); raw != "" {
		for origin := range strings.SplitSeq(raw, ",") {
			allowed = append(allowed, strings.TrimSpace(origin))
		}
	}
	handler := func(w http.ResponseWriter, r *http.Request) {
		calling := r.Method == http.MethodPost
		user := backend.UserFromContext(r.Context())
		if user == nil || user.Login == "" {
			writeError(w, errMCPIdentity)
			return
		}
		pool := &processMCPLists
		if calling {
			pool = &processMCPCalls
		}
		if !pool.tryAcquire(user.Login) {
			writeError(w, &contract.Error{Code: contract.CodeTooManyRequests, Message: "Too many MCP operations are running. Try again after one finishes."})
			return
		}
		defer pool.release(user.Login)
		c, err := s.identity.caller(r)
		if err == errPageIdentity {
			writeError(w, err)
			return
		}
		if err != nil || (calling && c.sub == "") {
			writeError(w, errMCPIdentity)
			return
		}
		if problem := s.ensureOpen(r.Context()); problem != nil {
			writeError(w, problem)
			return
		}
		if calling {
			var req contract.MCPCallRequest
			if err := contract.DecodeRequest(r.Body, 32<<10, &req); err != nil {
				writeError(w, safeMCPInput(err))
				return
			}
			if req.Actor != mcpActor(c) {
				writeError(w, errMCPActor)
				return
			}
			server, err := s.enabledServer(r.Context(), c, req.ServerID, req.ServerVersion)
			if err != nil {
				writeError(w, err)
				return
			}
			out, err := mcpclient.Call(r.Context(), server.target, allowed, req, func(ctx context.Context) error {
				_, err := s.enabledServer(ctx, c, req.ServerID, req.ServerVersion)
				return err
			})
			if err != nil {
				writeError(w, mcpProblem(err))
				return
			}
			writeJSON(w, http.StatusOK, out)
			return
		}
		out, err := s.mcpTools(r.Context(), c, allowed)
		if err != nil {
			writeError(w, err)
			return
		}
		out.Actor = mcpActor(c)
		writeJSON(w, http.StatusOK, out)
	}
	mux.HandleFunc("GET /v1/mcp/tools", handler)
	mux.HandleFunc("POST /v1/mcp/call", handler)
}

var errMCPActor = &contract.Error{Code: contract.CodeVersionConflict, Message: "The MCP tools were listed for another user. Read the list again."}
var errMCPIdentity = &contract.Error{Code: contract.CodeIdentityMissing, Message: "MCP tool calls require a verified Grafana user. Ask a Grafana administrator to check identity verification."}

func mcpActor(c recordCaller) string {
	if c.sub == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(strconv.FormatInt(c.org, 10) + "\n" + c.sub))
	return hex.EncodeToString(sum[:])
}

func (s *recordStore) enabledServer(ctx context.Context, c recordCaller, id string, version int64) (savedServer, error) {
	row := s.db.QueryRowContext(ctx, "SELECT "+recordMetaColumns+","+serverTable.columns+" FROM sha_assistant_mcp_servers WHERE enabled AND "+recordVisible+" AND id=$3", c.org, c.sub, id)
	saved, err := s.readServer(row)
	if err != nil {
		return savedServer{}, recordError(c.lookupError(err))
	}
	if version != 0 && saved.record.Version != version {
		return savedServer{}, errRecordConflict
	}
	if saved.credentialProblem != nil {
		return savedServer{}, saved.credentialProblem
	}
	return saved, nil
}

func (s *recordStore) mcpTools(ctx context.Context, c recordCaller, allowed []string) (contract.MCPToolsResponse, error) {
	var out contract.MCPToolsResponse
	ctx, cancel := context.WithTimeout(ctx, 65*time.Second)
	defer cancel()
	rows, err := s.db.QueryContext(ctx, "SELECT id FROM sha_assistant_mcp_servers WHERE enabled AND "+recordVisible+" ORDER BY updated_at DESC,id LIMIT $3", c.org, c.sub, 2*maxServersPerScope+1)
	if err != nil {
		return out, recordError(err)
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return out, recordError(err)
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, recordError(err)
	}
	if len(ids) > 2*maxServersPerScope {
		return out, &contract.Error{Code: contract.CodePayloadTooLarge, Message: "Too many enabled MCP servers."}
	}
	results := make([]mcpCatalog, len(ids))
	var workers sync.WaitGroup
	for start := range min(4, len(ids)) {
		workers.Go(func() {
			for i := start; i < len(ids); i += 4 {
				results[i] = s.discoverServer(ctx, c, ids[i], allowed)
			}
		})
	}
	workers.Wait()
	for i, result := range results {
		if result.err != nil {
			out.Failures = append(out.Failures, contract.MCPFailure{ServerID: ids[i], Error: *result.err})
		} else {
			out.Items = append(out.Items, result.tools...)
		}
	}
	return out, nil
}

type mcpCatalog struct {
	tools []contract.MCPTool
	err   *contract.Error
}

func (s *recordStore) discoverServer(ctx context.Context, c recordCaller, id string, allowed []string) (result mcpCatalog) {
	defer func() {
		if recover() != nil {
			result = mcpCatalog{err: &contract.Error{Code: contract.CodeInternal, Message: "MCP discovery failed."}}
		}
	}()
	server, err := s.enabledServer(ctx, c, id, 0)
	if err != nil {
		return mcpCatalog{err: mcpProblem(err)}
	}
	tools, err := mcpclient.Discover(ctx, server.target, allowed)
	if err != nil {
		return mcpCatalog{err: mcpProblem(err)}
	}
	for i := range tools {
		tools[i].ServerVersion = server.record.Version
	}
	encoded, err := json.Marshal(tools)
	if err != nil || len(encoded) > 512<<10 {
		return mcpCatalog{err: &contract.Error{Code: contract.CodeUpstreamError, Message: "The MCP tool catalog exceeds the server response limit."}}
	}
	return mcpCatalog{tools: tools}
}

func mcpProblem(err error) *contract.Error {
	var known *contract.Error
	if errors.As(err, &known) {
		return known
	}
	switch {
	case errors.Is(err, netpolicy.ErrDestinationDenied), errors.Is(err, netpolicy.ErrInvalidConfig):
		return &contract.Error{Code: contract.CodeDestinationDenied, Message: "Check the MCP server configuration and the operator's allowed origins."}
	case errors.Is(err, context.DeadlineExceeded):
		return &contract.Error{Code: contract.CodeUpstreamTimeout, Message: "The MCP server timed out."}
	case errors.Is(err, netpolicy.ErrNameResolution), errors.Is(err, netpolicy.ErrConnection), errors.Is(err, netpolicy.ErrTLSTrust):
		return &contract.Error{Code: contract.CodeUpstreamUnreachable, Message: "The MCP server could not be reached securely."}
	case errors.Is(err, netpolicy.ErrRequestTooLarge):
		return &contract.Error{Code: contract.CodePayloadTooLarge, Message: "The MCP request exceeds its size limit."}
	default:
		return &contract.Error{Code: contract.CodeUpstreamError, Message: "The MCP server did not complete the request within response limits."}
	}
}
