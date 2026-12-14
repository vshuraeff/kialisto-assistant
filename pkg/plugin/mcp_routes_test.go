package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const serverPath = "/v1/mcp/servers"

type unitsFixture struct {
	url        string
	header     string
	calls      atomic.Int32
	requests   atomic.Int32
	auth       atomic.Bool
	beforeList atomic.Pointer[func()]
}

func newUnitsFixture(t *testing.T) *unitsFixture {
	t.Helper()
	f := &unitsFixture{header: uuid.NewString()}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.requests.Add(1)
		if r.Header.Get("X-Grafana-Id") != "" || r.Header.Get("Cookie") != "" {
			t.Error("received Grafana identity")
		}
		if r.Header.Get("X-Units-Access") == f.header {
			f.auth.Store(true)
		}
		var msg struct {
			ID     int
			Method string
			Params struct {
				Name      string
				Arguments map[string]any
			}
		}
		if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
			t.Error("invalid local MCP request")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var result any
		switch msg.Method {
		case "initialize":
			result = map[string]any{"protocolVersion": "2025-11-25", "capabilities": map[string]any{"tools": map[string]any{}}}
		case "notifications/initialized":
			w.WriteHeader(202)
			return
		case "tools/list":
			if before := f.beforeList.Load(); before != nil {
				(*before)()
			}
			result = map[string]any{"tools": []any{map[string]any{"name": "describe_units", "description": "Describe a sample unit", "inputSchema": map[string]any{"type": "object"}, "annotations": map[string]any{"readOnlyHint": true}}}}
		case "tools/call":
			if msg.Params.Name != "describe_units" {
				t.Error("called an unadvertised tool")
				return
			}
			f.calls.Add(1)
			text := "seconds"
			switch msg.Params.Arguments["format"] {
			case "long":
				text = strings.Repeat("秒", 14000)
			case "sample-header":
				text = "1 " + f.header
			case "oversized":
				text = strings.Repeat("b", 513<<10)
			case "wait":
				<-r.Context().Done()
				return
			case "upstream-forbidden":
				w.WriteHeader(http.StatusForbidden)
				return
			case "invalid-result":
				json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{"content": "invalid"}})
				return
			case "embedded":
				result = map[string]any{"isError": true, "content": []any{
					map[string]any{"type": "resource", "resource": map[string]any{"uri": "urn:units:sample", "text": "Embedded seconds " + f.header}},
					map[string]any{"type": "image", "data": "omitted"},
					map[string]any{"type": "resource_link", "uri": "urn:units:sample"},
					map[string]any{"type": f.header, "display": map[string]any{"title": "sample panel"}},
				}}
			}
			if result != nil {
				break
			}
			result = map[string]any{
				"content": []any{map[string]any{"type": "text", "text": text}},
				"display": map[string]any{"title": "sample panel"}, "structuredContent": map[string]any{"display": map[string]any{"title": "sample panel"}},
			}
		default:
			t.Error("unexpected MCP operation")
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": result})
	}))
	t.Cleanup(server.Close)
	f.url = server.URL
	return f
}

func serverBody(t *testing.T, url, scope string, version int, headers []any, exceptions []string, enabled bool) string {
	t.Helper()
	fields := map[string]any{"name": "Units", "url": url, "headers": headers, "enabled": enabled, "autoApprovedTools": exceptions}
	if version == 0 {
		fields["scope"] = scope
	} else {
		fields["version"] = version
	}
	data, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// unitsCall is a call with a tool from the list of c.
func unitsCall(t *testing.T, c testCaller, row map[string]any, tool, format string, approved bool) string {
	t.Helper()
	actor := mcpActor(recordCaller{org: c.org, sub: c.sub})
	data, err := json.Marshal(map[string]any{"actor": actor, "serverId": row["id"], "serverVersion": row["version"], "tool": tool, "arguments": map[string]string{"format": format}, "approved": approved})
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestRegisteredMCPApprovalAndCredentials(t *testing.T) {
	up := newUnitsFixture(t)
	next := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url+","+next.url)
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "owner", "Viewer")
	other := f.caller(t, 1, "user:2", "other", "Admin")
	cross := f.caller(t, 2, "user:1", "owner", "Admin")
	withValue := []any{map[string]any{"name": "X-Units-Access", "value": up.header}, map[string]any{"name": "X-Sample-Scope", "value": "1"}}
	retain := []any{map[string]any{"name": "X-Units-Access"}}
	no := []string{}
	yes := []string{"describe_units"}
	create := serverBody(t, up.url, "user", 0, withValue, no, true)
	row := expectRecord(t, f.app, owner, "POST", serverPath, create, 201, "")
	id := row["id"].(string)
	path := serverPath + "/" + id
	checkHeader := func(row map[string]any, want bool) {
		t.Helper()
		h := row["headers"].([]any)[0].(map[string]any)
		if len(h) != 2 || h["isSet"] != want || h["name"] != "X-Units-Access" {
			t.Fatal("header presence or fields incorrect")
		}
	}
	checkHeader(row, true)
	if up.requests.Load() != 0 {
		t.Fatal("CRUD contacted endpoint")
	}
	var encoded []byte
	if err := f.app.records.db.QueryRow("SELECT headers FROM sha_assistant_mcp_servers WHERE id=?", id).Scan(&encoded); err != nil || bytes.Contains(encoded, []byte(up.header)) {
		t.Fatal("header did not stay sealed")
	}
	info, err := os.Stat(f.path + ".key")
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("unexpected key permissions")
	}
	for _, foreign := range []testCaller{other, cross} {
		expectRecord(t, f.app, foreign, "GET", path, "", 404, contract.CodeNotFound)
		expectRecord(t, f.app, foreign, "POST", "/v1/mcp/call", unitsCall(t, foreign, row, "describe_units", "", true), 404, contract.CodeNotFound)
	}
	tools := expectRecord(t, f.app, owner, "GET", "/v1/mcp/tools", "", 200, "")
	tool := tools["items"].([]any)[0].(map[string]any)
	if tool["serverId"] != id || tool["serverVersion"] != row["version"] || tool["readOnlyHint"] != true || tool["requiresApproval"] != true || !up.auth.Load() {
		t.Fatal("discovery used wrong identity, headers or approval")
	}
	before := up.requests.Load()
	expectRecord(t, f.app, owner, "POST", "/v1/mcp/call", unitsCall(t, owner, row, "describe_units", "", false), 403, contract.CodeApprovalRequired)
	if up.requests.Load() != before {
		t.Fatal("declined call contacted server")
	}
	run := func(format string, approved bool) map[string]any {
		return expectRecord(t, f.app, owner, "POST", "/v1/mcp/call", unitsCall(t, owner, row, "describe_units", format, approved), 200, "")
	}
	out := run("", true)
	if len(out) != 3 || out["text"] != "seconds" || out["truncated"] != false || out["isError"] != false {
		t.Fatal("tool result did not stay text-only")
	}
	if got := run("long", true); got["truncated"] != true || len(got["text"].(string)) > 32<<10 || strings.ContainsRune(got["text"].(string), '�') {
		t.Fatal("tool text limit split UTF-8")
	}
	if got := run("sample-header", true); got["text"] != "1 [redacted]" || got["isError"] != false {
		t.Fatal("tool result did not preserve short value and redact the credential")
	}
	if got := run("embedded", true); got["text"] != "[1 image, 1 resource link, 1 unsupported item left out]\nEmbedded seconds [redacted]" || got["isError"] != true || len(got) != 3 {
		t.Fatal("embedded resource or omitted content rendered incorrectly")
	}
	before = up.calls.Load()
	expectRecord(t, f.app, owner, "POST", "/v1/mcp/call", unitsCall(t, owner, row, "missing_units", "", true), 404, contract.CodeNotFound)
	if up.calls.Load() != before {
		t.Fatal("unknown tool ran")
	}
	update := serverBody(t, up.url+"/mcp", "", 1, retain, yes, true)
	row = expectRecord(t, f.app, owner, "PUT", path, update, 200, "")
	checkHeader(row, true)
	expectRecord(t, f.app, owner, "PUT", path, update, 409, contract.CodeVersionConflict)
	run("", false)
	changed := serverBody(t, next.url, "", 2, retain, yes, true)
	row = expectRecord(t, f.app, owner, "PUT", path, changed, 200, "")
	checkHeader(row, false)
	if len(row["autoApprovedTools"].([]any)) != 0 {
		t.Fatal("exception survived origin change")
	}
	before = next.requests.Load()
	tools = expectRecord(t, f.app, owner, "GET", "/v1/mcp/tools", "", 200, "")
	if len(tools["failures"].([]any)) != 1 || next.requests.Load() != before {
		t.Fatal("sent a request without the configured header")
	}
	expectRecord(t, f.app, owner, "DELETE", path+"?version=2", "", 409, contract.CodeVersionConflict)
	expectRecord(t, f.app, owner, "DELETE", path+"?version=3", "", 204, "")
}

func TestMCPSharedVisibilityAndPerServerFailures(t *testing.T) {
	up := newUnitsFixture(t)
	denied := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	member := f.caller(t, 1, "user:1", "member", "Viewer")
	admin := f.caller(t, 1, "user:2", "admin", "Admin")
	create := func(url string) string {
		return serverBody(t, url, "org", 0, []any{}, []string{"describe_units"}, true)
	}
	expectRecord(t, f.app, member, "POST", serverPath, create(up.url), 403, contract.CodeForbidden)
	good := expectRecord(t, f.app, admin, "POST", serverPath, create(up.url), 201, "")
	bad := expectRecord(t, f.app, admin, "POST", serverPath, create(denied.url), 201, "")
	path := serverPath + "/" + good["id"].(string)
	expectRecord(t, f.app, member, "POST", "/v1/mcp/call", unitsCall(t, member, bad, "describe_units", "", true), 403, contract.CodeDestinationDenied)
	if _, err := os.Stat(f.path + ".key"); !os.IsNotExist(err) {
		t.Fatal("key created for a server with no headers")
	}
	set := expectRecord(t, f.app, member, "GET", "/v1/mcp/tools", "", 200, "")
	items := set["items"].([]any)
	failures := set["failures"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["serverId"] != good["id"] || items[0].(map[string]any)["requiresApproval"] != false || len(failures) != 1 || failures[0].(map[string]any)["serverId"] != bad["id"] || denied.requests.Load() != 0 {
		t.Fatal("per-server discovery did not preserve the available server")
	}
	call := unitsCall(t, member, good, "describe_units", "", false)
	expectRecord(t, f.app, member, "POST", "/v1/mcp/call", call, 200, "")
	withHeader := serverBody(t, up.url, "", 1, []any{map[string]any{"name": "X-Units-Access", "value": up.header}}, []string{"describe_units"}, true)
	good = expectRecord(t, f.app, admin, "PUT", path, withHeader, 200, "")
	before := up.requests.Load()
	expectRecord(t, f.app, member, "POST", "/v1/mcp/call", call, 409, contract.CodeVersionConflict)
	if up.requests.Load() != before {
		t.Fatal("stale exception contacted the server")
	}
	call = unitsCall(t, member, good, "describe_units", "", false)
	admin.role = "Viewer"
	b := serverBody(t, up.url, "", 2, []any{}, []string{}, false)
	expectRecord(t, f.app, admin, "PUT", path, b, 403, contract.CodeForbidden)
	expectRecord(t, f.app, admin, "DELETE", path+"?version=2", "", 403, contract.CodeForbidden)
	expectRecord(t, f.app, admin, "POST", "/v1/mcp/call", unitsCall(t, admin, good, "describe_units", "", false), 200, "")
	if !up.auth.Load() {
		t.Fatal("member call omitted configured shared header")
	}
	admin.role = "Admin"
	expectRecord(t, f.app, member, "PUT", path, b, 403, contract.CodeForbidden)
	expectRecord(t, f.app, admin, "PUT", path, b, 200, "")
	expectRecord(t, f.app, member, "POST", "/v1/mcp/call", call, 404, contract.CodeNotFound)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", "")
	reopened := f.open(t)
	defer reopened.Dispose()
	set = expectRecord(t, reopened, member, "GET", "/v1/mcp/tools", "", 200, "")
	if len(set["items"].([]any)) != 0 || len(set["failures"].([]any)) != 1 || denied.requests.Load() != 0 {
		t.Fatal("empty operator allowlist did not deny discovery")
	}
}

func TestMCPCallRouteOutcome(t *testing.T) {
	up := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "owner", "Viewer")
	create := serverBody(t, up.url, "user", 0, []any{}, []string{}, true)
	row := expectRecord(t, f.app, owner, "POST", serverPath, create, 201, "")
	path := "/v1/mcp/call"
	expectRecord(t, f.app, owner, "POST", path, "{}", 400, contract.CodeInvalidRequest)
	unsigned := owner
	unsigned.login = ""
	expectRecord(t, f.app, unsigned, "POST", path, unitsCall(t, unsigned, row, "describe_units", "", true), 403, contract.CodeIdentityMissing)
	expectRecord(t, f.app, owner, "POST", path, unitsCall(t, owner, row, "describe_units", strings.Repeat("b", 33<<10), true), 413, contract.CodePayloadTooLarge)
	if up.calls.Load() != 0 {
		t.Fatal("oversized input reached a tool")
	}
	for _, format := range []string{"oversized", "upstream-forbidden", "invalid-result"} {
		before := up.calls.Load()
		result := expectRecord(t, f.app, owner, "POST", path, unitsCall(t, owner, row, "describe_units", format, true), 502, contract.CodeUpstreamError)
		if up.calls.Load() != before+1 || result["error"].(map[string]any)["message"] != "The tool may have run. Check its outcome before calling it again." {
			t.Fatal("potentially executed call did not report unknown outcome")
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	before := up.calls.Load()
	status, result := owner.callContext(ctx, t, f.app, "POST", path, unitsCall(t, owner, row, "describe_units", "wait", true))
	if status != 502 || result["error"].(map[string]any)["code"] != string(contract.CodeUpstreamError) || up.calls.Load() != before+1 {
		t.Fatal("deadline after call dispatch lost the unknown outcome")
	}
}

func TestMCPSeparateProcessAndCallerLimits(t *testing.T) {
	up := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "owner", "Viewer")
	row := expectRecord(t, f.app, owner, "POST", serverPath, serverBody(t, up.url, "user", 0, []any{}, []string{}, true), 201, "")
	type resource struct {
		pool               *chatAdmission
		method, path, body string
	}
	list := resource{&processMCPLists, "GET", "/v1/mcp/tools", ""}
	call := resource{&processMCPCalls, "POST", "/v1/mcp/call", unitsCall(t, owner, row, "describe_units", "", true)}
	for _, pair := range [][2]resource{{list, call}, {call, list}} {
		limited, other := pair[0], pair[1]
		for _, perUser := range []bool{true, false} {
			t.Run(limited.method+strconv.FormatBool(perUser), func(t *testing.T) {
				n := 16
				if perUser {
					n = 2
				}
				for i := range n {
					login := strconv.Itoa(i)
					if perUser {
						login = owner.login
					}
					if !limited.pool.tryAcquire(login) {
						t.Fatal("slot refused below limit")
					}
					t.Cleanup(func() { limited.pool.release(login) })
				}
				expectRecord(t, f.app, owner, limited.method, limited.path, limited.body, 429, contract.CodeTooManyRequests)
				expectRecord(t, f.app, owner, other.method, other.path, other.body, 200, "")
			})
		}
	}
}

func TestMCPManagerChangeDuringDiscovery(t *testing.T) {
	up := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "owner", "Viewer")
	create := serverBody(t, up.url, "user", 0, []any{}, []string{"describe_units"}, true)
	row := expectRecord(t, f.app, owner, "POST", serverPath, create, 201, "")
	edit := func() {
		body := serverBody(t, up.url, "", 1, []any{}, []string{}, true)
		status, _ := owner.call(t, f.app, "PUT", serverPath+"/"+row["id"].(string), body)
		if status != http.StatusOK {
			t.Error("manager could not clear the exception")
		}
	}
	up.beforeList.Store(&edit)
	expectRecord(t, f.app, owner, "POST", "/v1/mcp/call", unitsCall(t, owner, row, "describe_units", "", false), 409, contract.CodeVersionConflict)
	if up.calls.Load() != 0 {
		t.Fatal("server was invoked after its manager revoked the exception")
	}
}

func TestMCPApprovalUsesDiscoveredVersion(t *testing.T) {
	up := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	owner := f.caller(t, 1, "user:1", "owner", "Viewer")
	create := serverBody(t, up.url, "user", 0, []any{}, []string{}, true)
	row := expectRecord(t, f.app, owner, "POST", serverPath, create, 201, "")
	id := row["id"].(string)
	edit := func() {
		body := serverBody(t, up.url+"/units", "", 1, []any{}, []string{}, true)
		status, _ := owner.call(t, f.app, "PUT", serverPath+"/"+id, body)
		if status != http.StatusOK {
			t.Error("manager could not edit the server during discovery")
		}
	}
	catalog := func() map[string]any {
		out := expectRecord(t, f.app, owner, "GET", "/v1/mcp/tools", "", 200, "")
		return out["items"].([]any)[0].(map[string]any)
	}
	up.beforeList.Store(&edit)
	card := catalog()
	up.beforeList.Store(nil)
	if card["serverId"] != id || card["serverVersion"] != row["version"] {
		t.Fatal("discovery returned a different registration version from the one it read")
	}
	approve := func(card map[string]any) string {
		return unitsCall(t, owner, map[string]any{"id": card["serverId"], "version": card["serverVersion"]}, card["name"].(string), "", true)
	}
	before := up.requests.Load()
	expectRecord(t, f.app, owner, "POST", "/v1/mcp/call", approve(card), 409, contract.CodeVersionConflict)
	if up.requests.Load() != before {
		t.Fatal("stale approval contacted the server")
	}
	fresh := catalog()
	if fresh["serverVersion"] == card["serverVersion"] {
		t.Fatal("refreshed catalog omitted the manager's edit")
	}
	expectRecord(t, f.app, owner, "POST", "/v1/mcp/call", approve(fresh), 200, "")
}

func TestMCPCallBelongsToTheUserOfTheList(t *testing.T) {
	up := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	member := f.caller(t, 1, "user:2", "member", "Viewer")
	sameLogin := f.caller(t, 1, "user:3", member.login, "Viewer")
	unverified := member
	unverified.token = ""
	elsewhere := f.caller(t, 2, "user:2", "member", "Viewer")
	row := expectRecord(t, f.app, admin, "POST", serverPath, serverBody(t, up.url, "org", 0, []any{}, []string{"describe_units"}, true), 201, "")
	catalog := expectRecord(t, f.app, member, "GET", "/v1/mcp/tools", "", 200, "")
	actor, _ := catalog["actor"].(string)
	if len(actor) != 64 {
		t.Fatal("verified discovery did not return an opaque actor")
	}
	again := expectRecord(t, f.app, member, "GET", "/v1/mcp/tools", "", 200, "")
	if again["actor"] != actor {
		t.Fatal("the actor of one user changed between two lists")
	}
	management := expectRecord(t, f.app, unverified, "GET", "/v1/mcp/tools", "", 200, "")
	items := management["items"].([]any)
	if management["actor"] != "" || len(items) != 1 || items[0].(map[string]any)["serverId"] != row["id"] {
		t.Fatal("unverified discovery did not return the shared tool with an empty actor")
	}

	call := contract.MCPCallRequest{
		Actor: actor, ServerID: row["id"].(string), ServerVersion: 1,
		Tool: "describe_units", Arguments: json.RawMessage(`{}`),
	}
	body := string(jsonBytes(t, call))
	for _, tc := range []struct {
		name   string
		caller testCaller
		status int
		code   contract.ErrorCode
	}{
		{"same login and different subject", sameLogin, 409, contract.CodeVersionConflict},
		{"same subject and different organization", elsewhere, 409, contract.CodeVersionConflict},
		{"unverified subject", unverified, 403, contract.CodeIdentityMissing},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := up.requests.Load()
			expectRecord(t, f.app, tc.caller, "POST", "/v1/mcp/call", body, tc.status, tc.code)
			if up.requests.Load() != before {
				t.Fatal("the refused call reached the remote server")
			}
		})
	}

	expectRecord(t, f.app, member, "POST", "/v1/mcp/call", body, 200, "")
	if up.calls.Load() != 1 {
		t.Fatalf("verified caller ran %d tools, want 1", up.calls.Load())
	}

	call.ServerID, call.Approved = "unknown-registration", true
	expectRecord(t, f.app, unverified, "POST", "/v1/mcp/call", string(jsonBytes(t, call)), 403, contract.CodeIdentityMissing)
}
