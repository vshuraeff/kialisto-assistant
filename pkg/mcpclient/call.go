package mcpclient

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const resultTextLimit = 32 << 10

var unknownOutcome = &contract.Error{Code: contract.CodeUpstreamError, Message: "The tool may have run. Check its outcome before calling it again."}

// Call invokes one advertised tool on the resolved server after applying its manager's policy.
func Call(ctx context.Context, server Server, allowed []string, req contract.MCPCallRequest, recheck func(context.Context) error) (contract.MCPCallResult, error) {
	if server.ID == "" || req.ServerID != server.ID {
		return contract.MCPCallResult{}, &contract.Error{Code: contract.CodeNotFound, Message: "MCP server not found."}
	}
	if err := req.Validate(); err != nil {
		return contract.MCPCallResult{}, err
	}
	if !req.Approved && contract.MCPToolApproval(server.AutoApprovedTools, req.Tool) == contract.ApprovalRequired {
		return contract.MCPCallResult{}, &contract.Error{Code: contract.CodeApprovalRequired, Message: "Approve this tool call before running it."}
	}
	setup, cancel := context.WithTimeout(ctx, discoveryTimeout)
	defer cancel()
	return withToolSession(ctx, setup, server, allowed, func(s *session, hasTools bool) (contract.MCPCallResult, error) {
		var out contract.MCPCallResult
		tools, err := s.list(setup, server, hasTools)
		if err != nil {
			return out, err
		}
		if !slices.ContainsFunc(tools, func(t contract.MCPTool) bool { return t.Name == req.Tool }) {
			return out, &contract.Error{Code: contract.CodeNotFound, Message: "The MCP server does not advertise this tool."}
		}
		params := struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}{req.Tool, req.Arguments}
		// discovery may take seconds, during which the manager can revoke the registration.
		if err := recheck(setup); err != nil {
			return out, err
		}
		if err := setup.Err(); err != nil {
			return out, err
		}
		call, cancel := context.WithTimeout(ctx, callTimeout)
		defer cancel()
		// the transport does not report whether request bytes reached the peer.
		result, _, err := s.post(call, rpcRequest{ID: maxPages + 2, Method: "tools/call", Params: params})
		if err != nil {
			return out, unknownOutcome
		}
		return renderResult(result, credentialLiterals(server.SecretHeaders))
	})
}

func renderResult(result json.RawMessage, literals []string) (contract.MCPCallResult, error) {
	var response struct {
		Content []struct {
			Type     string
			Text     json.RawMessage
			Resource json.RawMessage
		}
		IsError bool
	}
	if json.Unmarshal(result, &response) != nil || response.Content == nil {
		return contract.MCPCallResult{}, unknownOutcome
	}
	var lines []string
	omitted := map[string]int{}
	for _, item := range response.Content {
		var text *string
		label := "unsupported item"
		switch item.Type {
		case "text":
			if json.Unmarshal(item.Text, &text) != nil {
				text = nil
			}
		case "resource":
			label = "resource"
			var embedded struct{ Text *string }
			if json.Unmarshal(item.Resource, &embedded) == nil {
				text = embedded.Text
			}
		case "image":
			label = "image"
		case "audio":
			label = "audio item"
		case "resource_link":
			label = "resource link"
		}
		if text != nil {
			lines = append(lines, *text)
		} else {
			omitted[label]++
		}
	}
	var summary []string
	for _, label := range slices.Sorted(maps.Keys(omitted)) {
		n := omitted[label]
		if n > 1 {
			label += "s"
		}
		summary = append(summary, fmt.Sprintf("%d %s", n, label))
	}
	if len(summary) > 0 {
		lines = append([]string{"[" + strings.Join(summary, ", ") + " left out]"}, lines...)
	}
	value := strings.Join(lines, "\n")
	// longest first also removes a complete bearer header before its token.
	slices.SortFunc(literals, func(a, b string) int { return len(b) - len(a) })
	const marker = "[redacted]"
	for _, secret := range literals {
		value = strings.ReplaceAll(value, secret, marker)
	}
	// a replacement can complete another configured literal containing the marker.
	if containsLiteral(value, literals) {
		value = marker
	}
	out := contract.MCPCallResult{IsError: response.IsError}
	if len(value) > resultTextLimit {
		end := resultTextLimit
		for !utf8.RuneStart(value[end]) {
			end--
		}
		value = value[:end]
		out.Truncated = true
	}
	out.Text = value
	return out, nil
}
