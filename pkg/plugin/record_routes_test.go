package plugin

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/config"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

type testCaller struct {
	org                int64
	login, role, token string
	// sub is the verified owner in the token.
	sub string
	// page is the user of the page that sends the request, when it is not this one
	page *testCaller
}

type recordFixture struct {
	key    *ecdsa.PrivateKey
	issuer string
	ctx    context.Context
	app    *App
}

func newRecordFixture(t *testing.T) *recordFixture {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/grafana/api/signing-keys/keys" {
			http.NotFound(w, r)
			return
		}
		json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{KeyID: "initial", Key: &key.PublicKey, Use: "sig", Algorithm: "ES256"}}})
	}))
	t.Cleanup(server.Close)
	f := &recordFixture{key: key, issuer: server.URL + "/grafana/"}
	f.ctx = config.WithGrafanaConfig(fixtureContext(t), config.NewGrafanaCfg(map[string]string{config.AppURL: f.issuer}))
	t.Setenv("GF_PLUGIN_IDENTITY_ISSUER", "")
	t.Setenv("GF_PLUGIN_IDENTITY_JWKS_URL", "")
	f.app = f.open(t)
	if f.app.records.db == nil {
		f.app.Dispose()
		t.Fatal("could not open test storage")
	}
	resetFixture(t, f.app)
	t.Cleanup(f.app.Dispose)
	return f
}

func (f *recordFixture) open(t *testing.T) *App {
	t.Helper()
	instance, err := NewApp(f.ctx, backend.AppInstanceSettings{})
	if err != nil {
		t.Fatal(err)
	}
	return instance.(*App)
}

func signRecordClaims(t *testing.T, key *ecdsa.PrivateKey, kid string, claims jwt.Claims, kind, login string) string {
	t.Helper()
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.ES256, Key: key}, (&jose.SignerOptions{}).WithType("jwt").WithHeader("kid", kid))
	if err != nil {
		t.Fatal(err)
	}
	token, err := jwt.Signed(signer).Claims(claims).Claims(map[string]any{"type": kind, "username": login}).Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return token
}

func (f *recordFixture) caller(t *testing.T, org int64, sub, login, role string) testCaller {
	t.Helper()
	now := time.Now()
	claims := jwt.Claims{Subject: sub, Issuer: f.issuer, Audience: jwt.Audience{"org:" + strconv.FormatInt(org, 10)}, IssuedAt: jwt.NewNumericDate(now), Expiry: jwt.NewNumericDate(now.Add(time.Minute * 10))}
	return testCaller{org: org, sub: sub, login: login, role: role, token: signRecordClaims(t, f.key, "initial", claims, "user", login)}
}

func (c testCaller) pluginContext() backend.PluginContext {
	return backend.PluginContext{OrgID: c.org, User: &backend.User{Login: c.login, Role: c.role}}
}

// headers of a request from the page of this caller
func (c testCaller) headers() map[string][]string {
	page := c
	if c.page != nil {
		page = *c.page
	}
	return map[string][]string{
		"X-Grafana-Id":  {c.token},
		pageOrgHeader:   {strconv.FormatInt(page.org, 10)},
		pageLoginHeader: {url.PathEscape(page.login)},
	}
}

func (c testCaller) call(t *testing.T, app *App, method, path, body string) (int, map[string]any) {
	t.Helper()
	return c.callContext(t.Context(), t, app, method, path, body)
}

func (c testCaller) callContext(ctx context.Context, t *testing.T, app *App, method, path, body string) (int, map[string]any) {
	t.Helper()
	u, err := url.Parse(path)
	if err != nil {
		t.Fatal(err)
	}
	var status int
	var result []byte
	req := &backend.CallResourceRequest{PluginContext: c.pluginContext(), Method: method, Path: u.Path, URL: path, Body: []byte(body), Headers: c.headers()}
	err = app.CallResource(ctx, req, backend.CallResourceResponseSenderFunc(func(res *backend.CallResourceResponse) error {
		status = res.Status
		result = append(result, res.Body...)
		return nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	var object map[string]any
	if len(result) > 0 {
		if err := json.Unmarshal(result, &object); err != nil {
			t.Fatal(err)
		}
	}
	return status, object
}

func expectRecord(t *testing.T, app *App, c testCaller, method, path, body string, want int, code contract.ErrorCode) map[string]any {
	t.Helper()
	status, record := c.call(t, app, method, path, body)
	if status != want {
		t.Fatalf("%s %s returned %d, want %d (error %v)", method, path, status, want, record["error"])
	}
	if code != "" && record["error"].(map[string]any)["code"] != string(code) {
		t.Fatalf("wrong error %v", record["error"])
	}
	return record
}

func TestSharedConversationDeletionRequiresConfirmation(t *testing.T) {
	f := newRecordFixture(t)
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	viewer := f.caller(t, 1, "user:2", "viewer", "Viewer")
	const body = `{"scope":"org","title":"Shared","mode":"chat","entries":[]}`
	chat := expectRecord(t, f.app, admin, "POST", "/v1/conversations", body, 201, "")
	path := "/v1/conversations/" + chat["id"].(string)
	for _, flag := range []string{"", "&permanent=false", "&permanent=true&permanent=false"} {
		expectRecord(t, f.app, admin, "DELETE", path+"?version=1"+flag, "", 400, contract.CodeInvalidRequest)
	}
	expectRecord(t, f.app, viewer, "DELETE", path+"?version=1&permanent=true", "", 403, contract.CodeForbidden)
	expectRecord(t, f.app, admin, "DELETE", path+"?version=2&permanent=true", "", 409, contract.CodeVersionConflict)
	expectRecord(t, f.app, viewer, "GET", path, "", 200, "")
	expectRecord(t, f.app, admin, "DELETE", path+"?version=1&permanent=true", "", 204, "")
	expectRecord(t, f.app, viewer, "GET", path, "", 404, contract.CodeNotFound)
	var digests int64
	checkStore(t, fixtureDB(t, f.app).Model(&store.ChatDigest{}).Count(&digests).Error)
	if digests != 0 {
		t.Fatal("shared chat generated a personal archive")
	}

	private := expectRecord(t, f.app, admin, "POST", "/v1/conversations", strings.Replace(body, `"org"`, `"user"`, 1), 201, "")
	path = "/v1/conversations/" + private["id"].(string)
	expectRecord(t, f.app, admin, "DELETE", path+"?version=1&permanent=true", "", 400, contract.CodeInvalidRequest)
	expectRecord(t, f.app, admin, "GET", path, "", 200, "")
}

func TestSharedConversationsStripProviderState(t *testing.T) {
	f := newRecordFixture(t)
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	viewer := f.caller(t, 1, "user:2", "viewer", "Viewer")
	fields := contract.ConversationFields{Title: "An answer", Mode: contract.ModeChat}
	for _, provider := range []string{"openai", "anthropic", "openrouter"} {
		fields.Entries = append(fields.Entries, contract.ConversationEntry{
			ID: provider, CreatedAt: time.Now(), Provider: provider, Reasoning: "Visible summary",
			Message: contract.ChatMessage{Role: contract.RoleAssistant, Content: text("Visible answer"), ProviderState: "opaque-" + provider},
		})
	}
	check := func(record map[string]any, private bool) {
		t.Helper()
		entries := record["entries"].([]any)
		if len(entries) != len(fields.Entries) {
			t.Fatalf("wrong entry count: %d", len(entries))
		}
		for i, value := range entries {
			entry := value.(map[string]any)
			message := entry["message"].(map[string]any)
			state, present := message["providerState"]
			if present != private || private && state != fields.Entries[i].Message.ProviderState {
				t.Fatal("unexpected provider state for conversation scope")
			}
			if entry["provider"] != fields.Entries[i].Provider || entry["reasoning"] != fields.Entries[i].Reasoning ||
				message["content"] != *fields.Entries[i].Message.Content {
				t.Fatal("visible entry fields changed")
			}
		}
	}
	for _, scope := range []contract.Scope{contract.ScopeOrg, contract.ScopeUser} {
		private := scope == contract.ScopeUser
		create := contract.ConversationCreate{CreateMeta: contract.CreateMeta{Scope: scope}, ConversationFields: fields}
		record := expectRecord(t, f.app, admin, "POST", "/v1/conversations", string(jsonBytes(t, create)), 201, "")
		check(record, private)
		id := record["id"].(string)
		path := "/v1/conversations/" + id
		checkStored := func() {
			t.Helper()
			var stored store.Conversation
			checkStore(t, f.app.records.db.Read(t.Context(), func(tx *store.Tx) error {
				return tx.GetRecord(admin.org, store.LongKey(admin.sub), store.ID(id), false, &stored)
			}))
			if strings.Contains(stored.Entries, `"providerState"`) != private {
				t.Fatal("unexpected persisted provider state for conversation scope")
			}
		}
		checkStored()
		if !private {
			// a row saved before the write filter may still contain opaque state.
			checkStore(t, fixtureDB(t, f.app).Model(&store.Conversation{}).Where("org_id = ? AND id = ?", admin.org, id).Update("entries", string(jsonBytes(t, fields.Entries))).Error)
			check(expectRecord(t, f.app, viewer, "GET", path, "", 200, ""), false)
		}
		update := contract.ConversationUpdate{UpdateMeta: contract.UpdateMeta{Version: 1}, ConversationFields: fields}
		check(expectRecord(t, f.app, admin, "PUT", path, string(jsonBytes(t, update)), 200, ""), private)
		checkStored()
		check(expectRecord(t, f.app, admin, "GET", path, "", 200, ""), private)
	}
}

func TestRecordRoutesRoundTripContractFixtures(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Admin")
	data, err := os.ReadFile("../../testdata/contract/requests.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases map[string]map[string]any
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, table := range recordTables {
		name := strings.TrimSuffix(table.name, "s")
		path := "/v1/" + table.name
		create, update := cases[name+"_create"], cases[name+"_update"]
		got := expectRecord(t, f.app, c, "POST", path, string(jsonBytes(t, create)), 201, "")
		if _, ok := got["owner_sub"]; ok {
			t.Fatal("owner leaked")
		}
		id := got["id"].(string)
		if data := expectRecord(t, f.app, c, "HEAD", path+"/"+id, "", 200, ""); data != nil {
			t.Fatal("HEAD returned a response body")
		}
		if got["version"] != 1.0 || id == "" {
			t.Fatal("invalid metadata")
		}
		for k, v := range create {
			if !reflect.DeepEqual(got[k], v) {
				t.Errorf("%s.%s differs", name, k)
			}
		}
		if len(got) != len(create)+4 {
			t.Fatalf("unexpected %s fields", name)
		}
		for _, k := range []string{"createdAt", "updatedAt"} {
			if _, err := time.Parse(time.RFC3339Nano, got[k].(string)); err != nil {
				t.Fatal(err)
			}
		}
		update["version"] = 1.0
		got = expectRecord(t, f.app, c, "PUT", path+"/"+id, string(jsonBytes(t, update)), 200, "")
		for k, v := range update {
			if k != "version" && !reflect.DeepEqual(got[k], v) {
				t.Errorf("%s.%s differs after update", name, k)
			}
		}
		if got["version"] != 2.0 || !reflect.DeepEqual(got, expectRecord(t, f.app, c, "GET", path+"/"+id, "", 200, "")) {
			t.Fatal("detail differs from updated record")
		}
		items := expectRecord(t, f.app, c, "GET", path, "", 200, "")["items"].([]any)
		if len(items) != 1 {
			t.Fatal("missing list item")
		}
		if name == "conversation" {
			delete(got, "entries")
			update["entries"] = []any{}
			update["version"] = 2
			cleared := expectRecord(t, f.app, c, "PUT", path+"/"+id, string(jsonBytes(t, update)), 200, "")
			if !reflect.DeepEqual(cleared["entries"], []any{}) {
				t.Fatal("entries not cleared")
			}
		}
		if !reflect.DeepEqual(items[0], got) {
			t.Fatal("incorrect list projection")
		}
		expectRecord(t, f.app, c, "DELETE", path+"/"+id+"?version=1", "", 409, contract.CodeVersionConflict)
		version := "2"
		if name == "conversation" {
			version = "3"
		}
		expectRecord(t, f.app, c, "DELETE", path+"/"+id+"?version="+version, "", 204, "")
		if !reflect.DeepEqual(expectRecord(t, f.app, c, "GET", path, "", 200, "")["items"], []any{}) {
			t.Fatal("empty list is not []")
		}
	}
}

const testRule = `{"scope":"user","name":"One","enabled":true,"content":"one"}`
const changeRule = `{"version":1,"name":"Changed","enabled":false,"content":"two"}`

func TestRecordScopeAndRestart(t *testing.T) {
	f := newRecordFixture(t)
	first := f.caller(t, 1, "user:1", "first", "Editor")
	other := f.caller(t, 1, "user:2", "other", "Admin")
	foreign := f.caller(t, 2, "user:1", "first", "Admin")
	path := "/v1/rules"
	private := expectRecord(t, f.app, first, "POST", path, testRule, 201, "")["id"].(string)
	orgBody := strings.Replace(testRule, `"user"`, `"org"`, 1)
	expectRecord(t, f.app, first, "POST", path, orgBody, 403, contract.CodeForbidden)
	org := expectRecord(t, f.app, other, "POST", path, orgBody, 201, "")["id"].(string)
	for _, c := range []testCaller{other, foreign} {
		expectRecord(t, f.app, c, "GET", path+"/"+private, "", 404, contract.CodeNotFound)
		expectRecord(t, f.app, c, "PUT", path+"/"+private, strings.Replace(changeRule, "1", "9", 1), 404, contract.CodeNotFound)
		expectRecord(t, f.app, c, "DELETE", path+"/"+private+"?version=9", "", 404, contract.CodeNotFound)
	}
	expectRecord(t, f.app, first, "GET", path+"/"+org, "", 200, "")
	expectRecord(t, f.app, foreign, "GET", path+"/"+org, "", 404, contract.CodeNotFound)
	expectRecord(t, f.app, first, "PUT", path+"/"+org, changeRule, 403, contract.CodeForbidden)
	expectRecord(t, f.app, first, "DELETE", path+"/"+org+"?version=9", "", 403, contract.CodeForbidden)
	for _, key := range []string{"org", "owner", "owner_sub"} {
		expectRecord(t, f.app, first, "POST", path, strings.Replace(testRule, "{", `{"`+key+`":"someone",`, 1), 400, contract.CodeInvalidRequest)
	}
	missing := first
	missing.token = ""
	expectRecord(t, f.app, missing, "GET", path, "", 403, contract.CodeIdentityMissing)
	expectRecord(t, f.app, missing, "GET", path+"/"+private, "", 403, contract.CodeIdentityMissing)
	expectRecord(t, f.app, missing, "POST", path, testRule, 403, contract.CodeIdentityMissing)
	shared := expectRecord(t, f.app, missing, "GET", path+"?scope=org", "", 200, "")["items"].([]any)
	if len(shared) != 1 || shared[0].(map[string]any)["id"] != org {
		t.Fatal("wrong shared set")
	}
	f.app.Dispose()
	reopened := f.open(t)
	defer reopened.Dispose()
	renamed := f.caller(t, 1, "user:1", "renamed", "Viewer")
	reuse := f.caller(t, 1, "user:2", "first", "Admin")
	expectRecord(t, reopened, renamed, "GET", path+"/"+private, "", 200, "")
	expectRecord(t, reopened, reuse, "GET", path+"/"+private, "", 404, contract.CodeNotFound)
	for _, c := range []testCaller{reuse, foreign} {
		if len(expectRecord(t, reopened, c, "GET", path+"?scope=user", "", 200, "")["items"].([]any)) != 0 {
			t.Fatal("private list crossed an owner or org")
		}
	}
}

func TestConcurrentRecordWrites(t *testing.T) {
	f := newRecordFixture(t)
	second := f.open(t)
	defer second.Dispose()
	c := f.caller(t, 1, "user:3", "writer", "Admin")
	path := "/v1/rules"
	id := expectRecord(t, f.app, c, "POST", path, testRule, 201, "")["id"].(string)
	race := func(method1, path1, body1, method2, path2, body2 string) (int, int) {
		t.Helper()
		ch := make(chan int, 1)
		go func() {
			defer close(ch)
			status, _ := c.call(t, second, method2, path2, body2)
			ch <- status
		}()
		status, _ := c.call(t, f.app, method1, path1, body1)
		return status, <-ch
	}
	a, b := race("PUT", path+"/"+id, changeRule, "PUT", path+"/"+id, changeRule)
	if !((a == 200 && b == 409) || (b == 200 && a == 409)) {
		t.Fatalf("update race %d/%d", a, b)
	}
	a, b = race("PUT", path+"/"+id, strings.Replace(changeRule, "1", "2", 1), "DELETE", path+"/"+id+"?version=2", "")
	if !((a == 200 && b == 409) || (a == 404 && b == 204)) {
		t.Fatalf("update/delete race %d/%d", a, b)
	}
	skill := `{"scope":"user","name":"find","description":"Find","content":"Find it","enabled":true}`
	path = "/v1/skills"
	a, b = race("POST", path, skill, "POST", path, skill)
	if !((a == 201 && b == 409) || (b == 201 && a == 409)) {
		t.Fatalf("duplicate create %d/%d", a, b)
	}
	expectRecord(t, f.app, c, "POST", path, skill, 409, contract.CodeAlreadyExists)
	expectRecord(t, f.app, c, "POST", path, strings.Replace(skill, `"user"`, `"org"`, 1), 201, "")
	if len(expectRecord(t, f.app, c, "GET", path, "", 200, "")["items"].([]any)) != 2 {
		t.Fatal("expected both personal and shared skills")
	}
	another := expectRecord(t, f.app, c, "POST", path, strings.Replace(skill, `"find"`, `"other"`, 1), 201, "")
	target := path + "/" + another["id"].(string)
	rename := strings.Replace(skill, `"scope":"user"`, `"version":1`, 1)
	expectRecord(t, f.app, c, "PUT", target, rename, 409, contract.CodeAlreadyExists)
	current := expectRecord(t, f.app, c, "GET", target, "", 200, "")
	if !reflect.DeepEqual(another, current) {
		t.Fatal("a duplicate rename changed the original version or fields")
	}
}
