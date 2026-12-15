package plugin

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"strings"
	"testing"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func TestMCPUnreadableHeaderRepair(t *testing.T) {
	up := newUnitsFixture(t)
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", up.url)
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	const name = "X-Units-Access"
	edit := func(version int, value any) string {
		h := map[string]any{"name": name}
		if value != nil {
			h["value"] = value
		}
		return serverBody(t, up.url, "user", version, []any{h}, []string{}, true)
	}
	row := expectRecord(t, f.app, c, "POST", serverPath, edit(0, up.header), 201, "")
	id := row["id"].(string)
	path := serverPath + "/" + id
	app := f.open(t)
	defer app.Dispose()
	checkHeader := func(want bool) {
		t.Helper()
		current := expectRecord(t, app, c, "GET", path, "", 200, "")
		h := current["headers"].([]any)[0].(map[string]any)
		if h["isSet"] != want || len(h) != 2 {
			t.Fatal("incorrect credential presence")
		}
	}
	checkHeader(true)
	expectRecord(t, app, c, "POST", "/v1/mcp/call", unitsCall(t, c, row, "describe_units", "", true), 200, "")

	db := app.records.db
	origin, err := netpolicy.CanonicalOrigin(up.url)
	checkStore(t, err)
	bound, err := db.SealHeader("another-server", origin, name, []byte(up.header))
	checkStore(t, err)
	headers, err := json.Marshal([]sealedHeader{{Name: name, Value: bound}})
	checkStore(t, err)
	checkStore(t, db.Write(t.Context(), func(tx *store.Tx) error {
		var stored store.MCPServer
		sub := store.LongKey(c.sub)
		if err := tx.GetRecord(c.org, sub, store.ID(id), true, &stored); err != nil {
			return err
		}
		stored.Headers = string(headers)
		return tx.UpdateRecord(c.org, sub, &stored)
	}))

	checkHeader(false)
	row = expectRecord(t, app, c, "PUT", path, edit(2, nil), 200, "")
	before := up.requests.Load()
	out := expectRecord(t, app, c, "GET", "/v1/mcp/tools", "", 200, "")
	problem := out["failures"].([]any)[0].(map[string]any)["error"].(map[string]any)
	if problem["message"] != errHeaderValues.Message || len(out["items"].([]any)) != 0 {
		t.Fatal("missing re-entry diagnostic")
	}
	expectRecord(t, app, c, "POST", "/v1/mcp/call", unitsCall(t, c, row, "describe_units", "", true), 503, contract.CodeNotConfigured)
	if up.requests.Load() != before {
		t.Fatal("sent a request with an unreadable header")
	}
	row = expectRecord(t, app, c, "PUT", path, edit(3, up.header), 200, "")
	checkHeader(true)
	expectRecord(t, app, c, "POST", "/v1/mcp/call", unitsCall(t, c, row, "describe_units", "", true), 200, "")
}

func TestMCPHeaderBinding(t *testing.T) {
	f := newRecordFixture(t)
	db := f.app.records.db
	const id, origin, name = "sample-units", "https://units.invalid:443", "X-Units-Access"
	value, err := db.SealHeader(id, origin, name, []byte("sample"))
	checkStore(t, err)
	got, err := db.OpenHeader(id, origin, strings.ToLower(name), value)
	if err != nil || string(got) != "sample" {
		t.Fatal("could not open the header with a different case")
	}
	if key := f.app.records.cfg.Key; len(key) > 0 {
		block, err := aes.NewCipher(key)
		checkStore(t, err)
		box, err := cipher.NewGCMWithRandomNonce(block)
		checkStore(t, err)
		binding := func(installation string) []byte {
			return []byte(strings.Join([]string{installation, id, origin, strings.ToLower(name)}, "\x00"))
		}
		if _, err := box.Open(nil, nil, value, binding(db.InstallationID())); err != nil {
			t.Fatal("missing installation binding")
		}
		if _, err := box.Open(nil, nil, value, binding("other")); err == nil {
			t.Fatal("opened header for another installation with the same key")
		}
	}
	for _, binding := range [][3]string{{"second", origin, name}, {id, "https://units.invalid:8443", name}, {id, origin, "X-Second"}} {
		if _, err := db.OpenHeader(binding[0], binding[1], binding[2], value); err == nil {
			t.Fatal("opened a header with a different binding")
		}
	}
}

func TestMCPServerLimit(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	body := serverBody(t, "https://units.invalid/units", "user", 0, []any{}, []string{}, true)
	for range maxServersPerScope {
		expectRecord(t, f.app, c, "POST", serverPath, body, 201, "")
	}
	expectRecord(t, f.app, c, "POST", serverPath, body, 413, contract.CodePayloadTooLarge)
	list := expectRecord(t, f.app, c, "GET", serverPath+"?scope=user", "", 200, "")["items"].([]any)
	if len(list) != maxServersPerScope {
		t.Fatal("server count changed on rejected insert")
	}
	target := serverPath + "/" + list[0].(map[string]any)["id"].(string)
	expectRecord(t, f.app, c, "DELETE", target+"?version=1", "", 204, "")
	expectRecord(t, f.app, c, "POST", serverPath, body, 201, "")
}

func TestMCPServerReplacementAndBounds(t *testing.T) {
	up := newUnitsFixture(t)
	second := newUnitsFixture(t)
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Viewer")
	create := serverBody(t, up.url, "user", 0, []any{}, []string{}, true)
	id := expectRecord(t, f.app, c, "POST", serverPath, create, 201, "")["id"].(string)
	path := serverPath + "/" + id
	bad := serverBody(t, up.url, "", 1, []any{map[string]any{"name": "X-Grafana-Id"}}, []string{}, true)
	expectRecord(t, f.app, c, "PUT", path, bad, 400, contract.CodeInvalidRequest)
	var fields map[string]any
	if err := json.Unmarshal([]byte(create), &fields); err != nil {
		t.Fatal(err)
	}
	delete(fields, "autoApprovedTools")
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	expectRecord(t, f.app, c, "POST", serverPath, string(raw), 400, contract.CodeInvalidRequest)
	update := serverBody(t, second.url, "", 1, []any{map[string]any{"name": "X-Units-Access", "value": second.header}}, []string{"describe_units"}, true)
	row := expectRecord(t, f.app, c, "PUT", path, update, 200, "")
	if row["headers"].([]any)[0].(map[string]any)["isSet"] != true || len(row["autoApprovedTools"].([]any)) != 0 {
		t.Fatal("new origin did not retain newly supplied values and clear exceptions")
	}
}
