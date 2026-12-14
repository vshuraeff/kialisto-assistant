package contract

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

// ToolApproval tells whether a call of a tool needs the approval of the user. On the wire it is the boolean
// requiresApproval. The zero value requires approval, so a tool for which nobody decided it asks.
type ToolApproval bool

const (
	ApprovalRequired ToolApproval = false
	ApprovalWaived   ToolApproval = true
)

// MCPToolApproval is the decision for one tool of a server. It depends only on the list that the manager of
// the server set, never on what the server says about the tool.
func MCPToolApproval(autoApprovedTools []string, tool string) ToolApproval {
	if slices.Contains(autoApprovedTools, tool) {
		return ApprovalWaived
	}
	return ApprovalRequired
}

// MarshalJSON implements json.Marshaler.
func (a ToolApproval) MarshalJSON() ([]byte, error) {
	return json.Marshal(a == ApprovalRequired)
}

// UnmarshalJSON implements json.Unmarshaler. Every value that is not false requires approval.
func (a *ToolApproval) UnmarshalJSON(data []byte) error {
	*a = ToolApproval(string(data) == "false")
	return nil
}

// MCPHeader reports a request header of an MCP server. Its value is a secret, so only its presence is told.
type MCPHeader struct {
	Name  string `json:"name"`
	IsSet bool   `json:"isSet"`
}

// MCPServer is a stored MCP server.
type MCPServer struct {
	Record
	Name    string          `json:"name"`
	URL     string          `json:"url"`
	Enabled bool            `json:"enabled"`
	Headers List[MCPHeader] `json:"headers"`
	// AutoApprovedTools names the tools that run without asking the user.
	AutoApprovedTools List[string] `json:"autoApprovedTools"`
}

// MCPHeaderInput sets a request header. A nil Value keeps the stored one.
type MCPHeaderInput struct {
	Name  string  `json:"name"`
	Value *string `json:"value,omitempty"`
}

// MCPServerFields is the part of a server that the client sends. A header or an auto-approved tool that is not
// in its list is removed.
//
// When scheme, host or port of the URL change, drop every stored header value, and store AutoApprovedTools
// empty even when the same update names tools: both were meant for the old server.
type MCPServerFields struct {
	Name    string               `json:"name"`
	URL     string               `json:"url"`
	Enabled bool                 `json:"enabled"`
	Headers List[MCPHeaderInput] `json:"headers"`
	// AutoApprovedTools holds names as the MCP server spells them.
	AutoApprovedTools List[string] `json:"autoApprovedTools"`
}

// the token characters of RFC 9110.
var headerNamePattern = regexp.MustCompile("^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")

// check does not decide whether the destination is allowed. That is the job of the network policy.
func (f MCPServerFields) check() error {
	if err := checkText("name", f.Name, maxNameLength); err != nil {
		return err
	}
	// the URL is returned to every reader of the record, so it must not be a place for secrets
	parsed, err := url.Parse(f.URL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" ||
		parsed.User != nil || strings.ContainsAny(f.URL, "?#") {
		return invalid("url", "must be an http or https URL without credentials, query and fragment")
	}
	if err := firstError(checkList("headers", f.Headers), checkList("autoApprovedTools", f.AutoApprovedTools)); err != nil {
		return err
	}
	seen := make(map[string]bool, len(f.Headers))
	for i, header := range f.Headers {
		path := fmt.Sprintf("headers[%d]", i)
		key := strings.ToLower(header.Name)
		if !headerNamePattern.MatchString(header.Name) || seen[key] {
			return invalid(path+".name", "must be a valid header name and must be unique")
		}
		seen[key] = true
		if header.Value != nil && (*header.Value == "" || strings.ContainsAny(*header.Value, "\r\n\x00")) {
			return invalid(path+".value", "must not be empty or hold line breaks")
		}
	}
	seenTools := make(map[string]bool, len(f.AutoApprovedTools))
	for i, tool := range f.AutoApprovedTools {
		if tool == "" || seenTools[tool] {
			return invalid(fmt.Sprintf("autoApprovedTools[%d]", i), "must be a tool name and must be unique")
		}
		seenTools[tool] = true
	}
	return nil
}

// MCPServerCreate is the body of POST /v1/mcp/servers.
type MCPServerCreate struct {
	CreateMeta
	MCPServerFields
}

// Validate implements Request.
func (r *MCPServerCreate) Validate() error {
	return firstError(r.CreateMeta.check(), r.MCPServerFields.check())
}

// MCPServerUpdate is the body of PUT /v1/mcp/servers/{id}.
type MCPServerUpdate struct {
	UpdateMeta
	MCPServerFields
}

// Validate implements Request.
func (r *MCPServerUpdate) Validate() error {
	return firstError(r.UpdateMeta.check(), r.MCPServerFields.check())
}

// MCPTool is a tool of an MCP server.
type MCPTool struct {
	ServerID string `json:"serverId"`
	// ServerVersion is set by the registered tools route from the record used for discovery.
	ServerVersion int64 `json:"serverVersion,omitempty"`
	// Name is the name on the MCP server. It is not unique across servers.
	Name        string `json:"name"`
	Description string `json:"description"`
	// Parameters is a JSON Schema of type object.
	Parameters json.RawMessage `json:"parameters"`
	// ReadOnlyHint is what the server claims, and false when it claims nothing. It is for a label only.
	ReadOnlyHint bool `json:"readOnlyHint"`
	// Approval comes from MCPToolApproval.
	Approval ToolApproval `json:"requiresApproval"`
}

// MCPFailure tells why the tools of a server are missing.
type MCPFailure struct {
	ServerID string `json:"serverId"`
	Error    Error  `json:"error"`
}

// MCPToolsResponse is the answer of GET /v1/mcp/tools. One unreachable server does not hide the tools of the
// others.
type MCPToolsResponse struct {
	// Actor is empty when the Grafana user could not be verified. Otherwise it names the verified user and
	// organization and is sent back with each call.
	Actor    string           `json:"actor"`
	Items    List[MCPTool]    `json:"items"`
	Failures List[MCPFailure] `json:"failures"`
}

// MCPCallRequest is the body of POST /v1/mcp/call.
type MCPCallRequest struct {
	// Actor comes from the list that offered the tool. Answer identity_missing when the requester has no
	// verified identity and version_conflict when their actor differs from the list.
	Actor         string          `json:"actor"`
	ServerID      string          `json:"serverId"`
	ServerVersion int64           `json:"serverVersion"`
	Tool          string          `json:"tool"`
	Arguments     json.RawMessage `json:"arguments"`
	// Approved is true after the user approved this call. Answer approval_required when it is false and
	// MCPToolApproval gives ApprovalRequired. It guards against a faulty client, not against a hostile one.
	Approved bool `json:"approved"`
}

// Validate implements Request.
func (r *MCPCallRequest) Validate() error {
	if r.Actor == "" {
		return invalid("actor", "is required")
	}
	if r.ServerID == "" {
		return invalid("serverId", "is required")
	}
	if r.ServerVersion < 1 {
		return invalid("serverVersion", "must be a positive integer")
	}
	if r.Tool == "" {
		return invalid("tool", "is required")
	}
	if _, ok := readObject(r.Arguments); !ok {
		return invalid("arguments", "must be an object")
	}
	return nil
}

// MCPCallResult is the answer of POST /v1/mcp/call. IsError means that the tool ran and reported a failure.
type MCPCallResult struct {
	Text      string `json:"text"`
	Truncated bool   `json:"truncated"`
	IsError   bool   `json:"isError"`
}
