package contract

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestToolApprovalComesFromTheManagerOnly(t *testing.T) {
	var fixtures struct {
		Servers ListResponse[MCPServer] `json:"mcp_servers"`
		Tools   MCPToolsResponse        `json:"mcp_tools"`
	}
	readFixture(t, "responses.json", &fixtures)
	server := fixtures.Servers.Items[0]
	asksInSpiteOfHint := false
	for _, tool := range fixtures.Tools.Items {
		if tool.ServerID != server.ID {
			t.Fatalf("%s is not a tool of %s", tool.Name, server.ID)
		}
		if got := MCPToolApproval(server.AutoApprovedTools, tool.Name); got != tool.Approval {
			t.Errorf("%s: got %v, want %v", tool.Name, got, tool.Approval)
		}
		asksInSpiteOfHint = asksInSpiteOfHint || tool.ReadOnlyHint && tool.Approval == ApprovalRequired
		if MCPToolApproval(nil, tool.Name) != ApprovalRequired {
			t.Errorf("%s does not ask after the exception was cleared", tool.Name)
		}
	}
	if !asksInSpiteOfHint {
		t.Error("the fixture has no tool that asks in spite of its read-only hint")
	}
}

func TestToolApprovalIsRequiredByDefault(t *testing.T) {
	data, err := json.Marshal(MCPTool{Parameters: json.RawMessage("{}"), ReadOnlyHint: true})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(data, []byte(`"requiresApproval":true`)) {
		t.Errorf("a tool for which nobody decided it: %s", data)
	}
	for _, body := range []string{`{}`, `{"requiresApproval":null}`, `{"requiresApproval":"false"}`, `{"requiresApproval":0}`} {
		var tool MCPTool
		if err := json.Unmarshal([]byte(body), &tool); err != nil || tool.Approval != ApprovalRequired {
			t.Errorf("%s: got %v, %v", body, tool.Approval, err)
		}
	}
}
