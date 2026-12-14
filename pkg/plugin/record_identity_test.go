package plugin

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestPersonalSubject(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 7, "user:8", "member", "Viewer")
	path := "/v1/conversations"
	expectRecord(t, f.app, c, "GET", path, "", 200, "")
	status := expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")
	if status["storage"].(map[string]any)["ready"] != true {
		t.Fatal("the status route did not report working personal storage")
	}
	now := time.Now()
	base := jwt.Claims{Issuer: f.issuer, Subject: "user:8", Audience: jwt.Audience{"org:7"}, IssuedAt: jwt.NewNumericDate(now), Expiry: jwt.NewNumericDate(now.Add(time.Minute))}
	otherKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name, kind, login string
		key               *ecdsa.PrivateKey
		change            func(*jwt.Claims)
	}{
		{"wrong issuer", "user", c.login, f.key, func(k *jwt.Claims) { k.Issuer = "https://different.invalid/" }},
		{"wrong audience", "user", c.login, f.key, func(k *jwt.Claims) { k.Audience = jwt.Audience{"org:1"} }},
		{"expired with cached key", "user", c.login, f.key, func(k *jwt.Claims) { k.Expiry = jwt.NewNumericDate(now.Add(-time.Second)) }},
		{"missing expiry", "user", c.login, f.key, func(k *jwt.Claims) { k.Expiry = nil }},
		{"missing issued time", "user", c.login, f.key, func(k *jwt.Claims) { k.IssuedAt = nil }},
		{"future", "user", c.login, f.key, func(k *jwt.Claims) { k.NotBefore = jwt.NewNumericDate(now.Add(time.Hour)) }},
		{"no subject", "user", c.login, f.key, func(k *jwt.Claims) { k.Subject = "" }},
		{"bare type", "user", c.login, f.key, func(k *jwt.Claims) { k.Subject = "user:" }},
		{"nonhuman subject", "user", c.login, f.key, func(k *jwt.Claims) { k.Subject = "service-account:8" }},
		{"nonhuman type", "service-account", c.login, f.key, nil},
		{"wrong login", "user", "different", f.key, nil},
		{"foreign signature", "user", c.login, otherKey, nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			k := base
			if tc.change != nil {
				tc.change(&k)
			}
			user := c
			user.token = signRecordClaims(t, tc.key, "initial", k, tc.kind, tc.login)
			expectRecord(t, f.app, user, "GET", path, "", 403, contract.CodeIdentityMissing)
		})
	}
	for _, wire := range []struct {
		name      string
		algorithm jose.SignatureAlgorithm
		curve     elliptic.Curve
		kid, typ  string
	}{
		{"other algorithm", jose.ES384, elliptic.P384(), "initial", "jwt"},
		{"missing key id", jose.ES256, elliptic.P256(), "", "jwt"},
		{"other token type", jose.ES256, elliptic.P256(), "initial", "access"},
	} {
		t.Run(wire.name, func(t *testing.T) {
			key := f.key
			if wire.curve != key.Curve {
				var err error
				key, err = ecdsa.GenerateKey(wire.curve, rand.Reader)
				if err != nil {
					t.Fatal(err)
				}
			}
			opts := (&jose.SignerOptions{}).WithType(jose.ContentType(wire.typ))
			if wire.kid != "" {
				opts.WithHeader("kid", wire.kid)
			}
			signer, err := jose.NewSigner(jose.SigningKey{Algorithm: wire.algorithm, Key: key}, opts)
			if err != nil {
				t.Fatal(err)
			}
			user := c
			user.token, err = jwt.Signed(signer).Claims(base).Claims(map[string]any{"type": "user", "username": c.login}).Serialize()
			if err != nil {
				t.Fatal(err)
			}
			expectRecord(t, f.app, user, "GET", path, "", 403, contract.CodeIdentityMissing)
		})
	}
	user := c
	user.token = ""
	expectRecord(t, f.app, user, "GET", path, "", 403, contract.CodeIdentityMissing)
	status = expectRecord(t, f.app, user, "GET", "/v1/status", "", 200, "")
	storage := status["storage"].(map[string]any)
	if storage["ready"] != false || storage["problem"].(map[string]any)["code"] != string(contract.CodeIdentityMissing) {
		t.Fatal("the status route did not report the missing private identity")
	}
	user.token = "malformed"
	expectRecord(t, f.app, user, "GET", path, "", 403, contract.CodeIdentityMissing)
	user = c
	user.org = 0
	expectRecord(t, f.app, user, "GET", path+"?scope=org", "", 403, contract.CodeIdentityMissing)
	user = c
	user.login = ""
	expectRecord(t, f.app, user, "GET", path+"?scope=org", "", 403, contract.CodeIdentityMissing)

	req := httptest.NewRequest("GET", path, nil)
	req = req.WithContext(backend.WithPluginContext(t.Context(), c.pluginContext()))
	maps.Copy(req.Header, c.headers())
	if !f.app.records.status(req).Ready {
		t.Fatal("signed history unavailable")
	}
	req.Header.Add("X-Grafana-Id", c.token)
	if status := f.app.records.status(req); status.Ready || status.Problem != errIdentity {
		t.Error("ambiguous tokens enabled history")
	}
}

// after a sign-in as another user in another tab, the old page sends its own user, and the cookie is of the other one
func TestPageOfAnotherUserReadsAndWritesNothing(t *testing.T) {
	t.Setenv("GF_PLUGIN_MCP_ALLOWED_ORIGINS", "http://127.0.0.1:9")
	f := newRecordFixture(t)
	alice := f.caller(t, 1, "user:1", "alice", "Admin")
	bob := f.caller(t, 1, "user:2", "bob", "Admin")
	var cases map[string]map[string]any
	data, err := os.ReadFile("../../testdata/contract/requests.json")
	if err != nil || json.Unmarshal(data, &cases) != nil {
		t.Fatal("could not read the request fixtures")
	}
	bodies := map[string]string{serverPath: serverBody(t, "http://127.0.0.1:9", "user", 0, []any{}, []string{}, true)}
	for _, table := range recordTables {
		create := maps.Clone(cases[strings.TrimSuffix(table.name, "s")+"_create"])
		create["scope"] = "user"
		bodies["/v1/"+table.name] = string(jsonBytes(t, create))
	}
	owned := map[string]string{}
	for path, body := range bodies {
		for _, c := range []testCaller{alice, bob} {
			row := expectRecord(t, f.app, c, "POST", path, body, 201, "")
			if c.login == "alice" {
				owned[path] = row["id"].(string)
			}
		}
	}
	rows := func() string {
		var all strings.Builder
		for _, table := range append(slices.Clone(recordTables), serverTable) {
			result, err := f.app.records.db.Query("SELECT id, owner_sub, version, updated_at FROM " + table.sqlName() + " ORDER BY id")
			if err != nil {
				t.Fatal(err)
			}
			for result.Next() {
				var id, owner string
				var version, updated int64
				if err := result.Scan(&id, &owner, &version, &updated); err != nil {
					t.Fatal(err)
				}
				fmt.Fprintln(&all, table.name, id, owner, version, updated)
			}
			result.Close()
		}
		return all.String()
	}
	before := rows()
	switched := bob
	switched.page = &alice
	otherOrg := alice
	otherOrg.page = &testCaller{org: 2, login: "alice"}
	for _, c := range []testCaller{switched, otherOrg} {
		for path, body := range bodies {
			id := path + "/" + owned[path]
			expectRecord(t, f.app, c, "GET", path, "", 403, contract.CodeIdentityChanged)
			expectRecord(t, f.app, c, "GET", path+"?scope=org", "", 403, contract.CodeIdentityChanged)
			expectRecord(t, f.app, c, "GET", id, "", 403, contract.CodeIdentityChanged)
			expectRecord(t, f.app, c, "POST", path, body, 403, contract.CodeIdentityChanged)
			expectRecord(t, f.app, c, "PUT", id, body, 403, contract.CodeIdentityChanged)
			expectRecord(t, f.app, c, "DELETE", id+"?version=1", "", 403, contract.CodeIdentityChanged)
		}
		expectRecord(t, f.app, c, "GET", "/v1/mcp/tools", "", 403, contract.CodeIdentityChanged)
		expectRecord(t, f.app, c, "POST", "/v1/mcp/call", "{}", 403, contract.CodeIdentityChanged)
		status := expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")
		if status["storage"].(map[string]any)["problem"].(map[string]any)["code"] != string(contract.CodeIdentityChanged) {
			t.Fatal("the status route did not report the other user")
		}
	}
	if rows() != before {
		t.Fatal("a request from the page of another user changed records")
	}
	// a page that names no user at all is refused the same way
	req := &backend.CallResourceRequest{PluginContext: alice.pluginContext(), Method: "GET", Path: "/v1/rules", URL: "/v1/rules", Headers: map[string][]string{"X-Grafana-Id": {alice.token}}}
	var answer *backend.CallResourceResponse
	if err := f.app.CallResource(t.Context(), req, backend.CallResourceResponseSenderFunc(func(res *backend.CallResourceResponse) error {
		answer = res
		return nil
	})); err != nil || answer.Status != 403 || !strings.Contains(string(answer.Body), string(contract.CodeIdentityChanged)) {
		t.Fatal("a request without the user of the page was not refused")
	}
	// the login goes percent-encoded, so any login of Grafana fits in the header
	odd := f.caller(t, 1, "user:3", "o'brien ü+x/%", "Editor")
	expectRecord(t, f.app, odd, "GET", "/v1/rules", "", 200, "")
}

func TestCancelledKeyWaiterAndConcurrentCacheHit(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "reader", "Viewer")
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if n == 2 {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{KeyID: "initial", Key: &f.key.PublicKey}, {KeyID: "next", Key: &f.key.PublicKey}}})
	}))
	defer server.Close()
	defer unblock()
	v := identityVerifier{issuer: f.issuer, keysURL: server.URL}
	if sub, _ := v.subject(t.Context(), c.token, 1, c.login); sub == "" {
		t.Fatal("missing initial key")
	}
	v.nextRefresh = time.Time{}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	left := make(chan struct{})
	go func() { defer close(left); v.key(ctx, "unknown") }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("key refresh did not start")
	}
	waited := make(chan struct{})
	go func() { defer close(waited); v.key(t.Context(), "another") }()
	cancel()
	select {
	case <-left:
	case <-time.After(time.Second):
		t.Fatal("cancelled caller stayed blocked")
	}
	cacheHit := make(chan string, 1)
	go func() { sub, _ := v.subject(t.Context(), c.token, 1, c.login); cacheHit <- sub }()
	select {
	case sub := <-cacheHit:
		if sub != "user:1" {
			t.Fatal("cached subject unavailable")
		}
	case <-time.After(time.Second):
		t.Fatal("cached key waited behind unrelated refresh")
	}
	unblock()
	select {
	case <-waited:
	case <-time.After(time.Second):
		t.Fatal("second waiter blocked")
	}
	if calls.Load() != 2 {
		t.Fatalf("unexpected refresh count %d", calls.Load())
	}
	if v.failure != "" {
		t.Fatalf("the request cancellation cancelled the shared fetch: %s", v.failure)
	}
}

func TestStaleKeysBoundedByLastSuccessfulRefresh(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "reader", "Admin")
	var status atomic.Int32
	status.Store(http.StatusOK)
	var remove atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if n := int(status.Load()); n != http.StatusOK {
			w.WriteHeader(n)
			return
		}
		keys := []jose.JSONWebKey{{KeyID: "unused", Key: &f.key.PublicKey}}
		if !remove.Load() {
			keys = append(keys, jose.JSONWebKey{KeyID: "initial", Key: &f.key.PublicKey})
		}
		json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: keys})
	}))
	defer server.Close()
	v := &f.app.records.identity
	v.keysURL = server.URL
	read := func() string { sub, _ := v.subject(t.Context(), c.token, 1, c.login); return sub }
	expire := func() { v.expires = time.Now().Add(-time.Second); v.nextRefresh = time.Time{} }
	if read() == "" {
		t.Fatal("initial verification failed")
	}
	expire()
	if key, _ := v.key(t.Context(), "unused"); key == nil {
		t.Fatal("failed to refresh the unchanged key set")
	}
	expire()
	status.Store(http.StatusServiceUnavailable)
	if read() == "" {
		t.Fatal("temporary outage discarded a previously verified key")
	}
	if k, _ := v.key(t.Context(), "unused"); k != nil {
		t.Fatal("unused key was accepted as stale")
	}
	claims := jwt.Claims{Subject: "user:1", Issuer: f.issuer, Audience: jwt.Audience{"org:1"}, IssuedAt: jwt.NewNumericDate(time.Now().Add(-time.Hour)), Expiry: jwt.NewNumericDate(time.Now().Add(-time.Second))}
	expired := signRecordClaims(t, f.key, "initial", claims, "user", c.login)
	if sub, _ := v.subject(t.Context(), expired, 1, c.login); sub != "" {
		t.Fatal("stale key bypassed token expiry")
	}
	claims.Expiry = jwt.NewNumericDate(time.Now().Add(time.Minute))
	claims.Issuer = "https://changed.invalid/"
	if sub, _ := v.subject(t.Context(), signRecordClaims(t, f.key, "initial", claims, "user", c.login), 1, c.login); sub != "" {
		t.Fatal("stale key bypassed issuer validation")
	}
	v.staleUntil = time.Now().Add(-time.Second)
	if read() != "" {
		t.Fatal("stale key survived the deadline")
	}
	state := expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")["storage"].(map[string]any)
	if p := state["problem"].(map[string]any); p["message"] != errKeyFetch.Message || p["code"] != string(contract.CodeIdentityMissing) {
		t.Fatal("missing signing-key diagnostic")
	}
	expire()
	status.Store(http.StatusOK)
	if read() == "" {
		t.Fatal("no recovery after keys became available")
	}
	expire()
	status.Store(http.StatusForbidden)
	if read() != "" {
		t.Fatal("permanent failure used a stale key")
	}
	expire()
	status.Store(http.StatusOK)
	if read() == "" {
		t.Fatal("key was not restored")
	}
	remove.Store(true)
	expire()
	if read() != "" {
		t.Fatal("successful rotation retained a removed key")
	}
	expire()
	status.Store(http.StatusServiceUnavailable)
	if read() != "" {
		t.Fatal("outage revived a removed key")
	}
}

func TestIdentityKeyRefresh(t *testing.T) {
	makeKey := func(id string) (*ecdsa.PrivateKey, jose.JSONWebKeySet) {
		k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		return k, jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{KeyID: id, Key: &k.PublicKey, Use: "sig"}}}
	}
	firstKey, first := makeKey("first")
	secondKey, second := makeKey("second")
	var keys atomic.Pointer[jose.JSONWebKeySet]
	var calls atomic.Int32
	keys.Store(&first)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("X-Grafana-Id") != "" || r.Header.Get("Authorization") != "" {
			t.Error("key fetch carried caller credentials")
		}
		json.NewEncoder(w).Encode(keys.Load())
	}))
	defer server.Close()
	v := identityVerifier{issuer: server.URL, keysURL: server.URL}
	now := time.Now()
	claims := jwt.Claims{Issuer: v.issuer, Subject: "user:9", Audience: jwt.Audience{"org:1"}, IssuedAt: jwt.NewNumericDate(now), Expiry: jwt.NewNumericDate(now.Add(time.Minute))}
	sign := func(key *ecdsa.PrivateKey, id string) string {
		return signRecordClaims(t, key, id, claims, "user", "reader")
	}
	one, two := sign(firstKey, "first"), sign(secondKey, "second")
	read := func(raw string) string { sub, _ := v.subject(t.Context(), raw, 1, "reader"); return sub }
	if read(one) != claims.Subject || read(one) != claims.Subject || calls.Load() != 1 {
		t.Fatal("key cache missed")
	}
	keys.Store(&second)
	if read(two) != "" || calls.Load() != 1 {
		t.Fatal("unknown key bypassed refresh bound")
	}
	v.nextRefresh = time.Time{}
	if read(two) != claims.Subject || read(one) != "" || calls.Load() != 2 {
		t.Fatal("rotated key set not replaced")
	}
	keys.Store(&first)
	v.expires = time.Now().Add(-time.Second)
	v.nextRefresh = time.Time{}
	if read(two) != "" || calls.Load() != 3 {
		t.Fatal("expired cached key accepted")
	}
}
