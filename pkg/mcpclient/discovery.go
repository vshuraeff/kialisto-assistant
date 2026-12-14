// package mcpclient discovers tools from operator-allowed Streamable HTTP servers.
package mcpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const (
	protocolVersion  = "2025-11-25"
	marchVersion     = "2025-03-26"
	discoveryTimeout = 15 * time.Second
	callTimeout      = 60 * time.Second
	cleanupTimeout   = time.Second
	maxResponseBytes = 512 << 10
	maxRequestBytes  = 32 << 10
	maxPages         = 8
	maxTools         = 256
	maxCursorBytes   = 4096
	maxSessionBytes  = 1024
)

// server is the trusted configuration fetched for a single authorized stored server.
type Server struct {
	ID                string
	URL               string
	SecretHeaders     map[string]string
	AutoApprovedTools []string
}

// discover reads the current tool list. a failure returns no partial list.
// the caller supplies the operator's exact allowed origins.
func Discover(ctx context.Context, server Server, allowedOrigins []string) ([]contract.MCPTool, error) {
	ctx, cancel := context.WithTimeout(ctx, discoveryTimeout)
	defer cancel()
	return withToolSession(ctx, ctx, server, allowedOrigins, func(s *session, hasTools bool) ([]contract.MCPTool, error) {
		return s.list(ctx, server, hasTools)
	})
}

func withToolSession[T any](parent, setup context.Context, server Server, allowedOrigins []string, run func(*session, bool) (T, error)) (T, error) {
	var zero T
	endpoint, err := url.Parse(server.URL)
	if err != nil || endpoint.RawQuery != "" || endpoint.ForceQuery || strings.TrimSpace(server.ID) == "" {
		return zero, netpolicy.ErrInvalidConfig
	}
	client, err := netpolicy.New(netpolicy.Config{
		Endpoint:         server.URL,
		AllowedOrigins:   allowedOrigins,
		SecretHeaders:    server.SecretHeaders,
		Kind:             netpolicy.MCP,
		Timeout:          callTimeout,
		MaxRequestBytes:  maxRequestBytes,
		MaxResponseBytes: maxResponseBytes,
	})
	if err != nil {
		return zero, err
	}
	defer client.CloseIdleConnections()

	s := session{client: client, endpoint: server.URL}
	hasTools, err := s.initialize(setup)
	if err != nil {
		return zero, err
	}
	if s.id != "" {
		defer s.close(parent)
	}
	if _, _, err := s.post(setup, rpcRequest{Method: "notifications/initialized"}); err != nil {
		return zero, err
	}
	return run(&s, hasTools)
}

func (s *session) list(ctx context.Context, server Server, hasTools bool) ([]contract.MCPTool, error) {
	tools := []contract.MCPTool{}
	if !hasTools {
		return tools, nil
	}

	seenTools, seenCursors := map[string]bool{}, map[string]bool{}
	literals := credentialLiterals(server.SecretHeaders)
	var cursor string
	var count int
	for page := range maxPages {
		params := struct {
			Cursor string `json:"cursor,omitempty"`
		}{cursor}
		result, _, err := s.post(ctx, rpcRequest{ID: page + 2, Method: "tools/list", Params: params})
		if err != nil {
			return nil, err
		}
		var list struct {
			Tools      []json.RawMessage
			NextCursor string
		}
		if json.Unmarshal(result, &list) != nil || list.Tools == nil {
			return nil, badResponse()
		}
		count += len(list.Tools)
		if count > maxTools {
			return nil, discoveryLimit()
		}
		for _, item := range list.Tools {
			var tool struct {
				Name        string
				Description string
				InputSchema json.RawMessage
				Annotations json.RawMessage
			}
			if json.Unmarshal(item, &tool) != nil || strings.TrimSpace(tool.Name) == "" ||
				len(tool.Name) > 128 || seenTools[tool.Name] {
				continue
			}
			seenTools[tool.Name] = true
			var annotations struct{ ReadOnlyHint bool }
			readOnlyHint := json.Unmarshal(tool.Annotations, &annotations) == nil && annotations.ReadOnlyHint
			var schema map[string]any
			decoder := json.NewDecoder(bytes.NewReader(tool.InputSchema))
			decoder.UseNumber()
			schemaErr := decoder.Decode(&schema)
			if schemaErr == nil && schema != nil {
				if _, declared := schema["type"]; !declared {
					schema["type"] = "object"
				}
			}
			if schemaErr != nil || schema["type"] != "object" {
				schema = map[string]any{"type": "object", "additionalProperties": false}
			}
			if len(literals) != 0 && (containsLiteral(tool.Name, literals) ||
				containsLiteral(tool.Description, literals) || containsLiteral(schema, literals)) {
				return nil, &contract.Error{Code: contract.CodeUpstreamError, Message: "MCP tool metadata contained a configured credential."}
			}
			parameters, err := json.Marshal(schema)
			if err != nil {
				return nil, badResponse()
			}
			tools = append(tools, contract.MCPTool{
				ServerID:     server.ID,
				Name:         tool.Name,
				Description:  tool.Description,
				Parameters:   parameters,
				ReadOnlyHint: readOnlyHint,
				Approval:     contract.MCPToolApproval(server.AutoApprovedTools, tool.Name),
			})
		}
		cursor = list.NextCursor
		if cursor == "" {
			return tools, nil
		}
		if len(cursor) > maxCursorBytes || seenCursors[cursor] {
			return nil, badResponse()
		}
		seenCursors[cursor] = true
	}
	return nil, discoveryLimit()
}

type session struct {
	client   *netpolicy.Client
	endpoint string
	version  string
	id       string
}

func (s *session) initialize(ctx context.Context) (bool, error) {
	params := map[string]any{
		"protocolVersion": protocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]string{"name": "kialisto", "version": "1"},
	}
	result, id, err := s.post(ctx, rpcRequest{ID: 1, Method: "initialize", Params: params})
	if err != nil {
		return false, err
	}
	var init struct {
		ProtocolVersion string
		Capabilities    *struct{ Tools *struct{} }
	}
	if json.Unmarshal(result, &init) != nil || init.Capabilities == nil {
		return false, badResponse()
	}
	switch init.ProtocolVersion {
	case protocolVersion, "2025-06-18", marchVersion:
	default:
		return false, &contract.Error{Code: contract.CodeUpstreamError, Message: "The MCP server uses an unsupported protocol version."}
	}
	s.version, s.id = init.ProtocolVersion, id
	return init.Capabilities.Tools != nil, nil
}

func (s *session) close(ctx context.Context) {
	// the server may decline session deletion. cleanup shares the caller's deadline.
	if ctx.Err() != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, cleanupTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, s.endpoint, nil)
	if err != nil {
		return
	}
	s.setHeaders(req)
	if resp, err := s.client.Do(req); err == nil {
		resp.Body.Close()
	}
}

func badResponse() *contract.Error {
	return &contract.Error{Code: contract.CodeUpstreamError, Message: "The MCP server returned an invalid discovery response."}
}

func discoveryLimit() *contract.Error {
	return &contract.Error{Code: contract.CodeUpstreamError, Message: "The MCP tool list exceeds discovery limits."}
}
