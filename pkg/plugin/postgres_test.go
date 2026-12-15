package plugin

import (
	"context"
	"crypto/tls"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func TestMain(m *testing.M) {
	for _, name := range []string{
		"GF_PLUGIN_STORAGE", "GF_PLUGIN_STORAGE_PASSWORD", "GF_PLUGIN_STORAGE_CA", "GF_PLUGIN_STORAGE_KEY", "GF_PLUGIN_STORAGE_ALLOWED_HOSTS", "GF_PLUGIN_STORAGE_PLAINTEXT",
		"GF_PLUGIN_DATABASE_PATH", "GF_PLUGIN_POSTGRES_ALLOWED_HOSTS", "GF_PLUGIN_POSTGRES_CA_FILE", "GF_PLUGIN_POSTGRES", "GF_PLUGIN_POSTGRES_PASSWORD_FILE", "GF_PLUGIN_POSTGRES_PLAINTEXT", "GF_PLUGIN_MCP_KEY_FILE",
	} {
		if err := os.Unsetenv(name); err != nil {
			panic(err)
		}
	}
	os.Exit(m.Run())
}

func TestStorageConfiguration(t *testing.T) {
	f := newRecordFixture(t)
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	viewer := f.caller(t, 1, "user:2", "member", "Viewer")
	expectRecord(t, f.app, viewer, "POST", "/v1/storage/test", "{}", 403, contract.CodeForbidden)
	policy := expectRecord(t, f.app, admin, "GET", "/v1/storage/policy", "", 200, "")
	if policy["enabled"] != false {
		t.Fatal("empty policy enabled")
	}
	expectRecord(t, f.app, viewer, "GET", "/v1/storage/policy", "", 403, contract.CodeForbidden)
	kind := f.app.records.cfg.Kind
	status := expectRecord(t, f.app, admin, "GET", "/v1/status", "", 200, "")["storage"].(map[string]any)
	volatile, _ := status["volatile"].(bool)
	if status["kind"] != kind || volatile != (kind == store.Memory) || policy["defaultKind"] != kind || policy["keyProvided"] != (kind != store.Memory) || len(policy) != 3 {
		t.Fatal("incorrect storage status or policy")
	}
	t.Setenv("GF_PLUGIN_STORAGE_KEY", "")
	var first map[string]any
	refuse := func(body string) {
		t.Helper()
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			result := expectRecord(t, f.app, admin, "POST", "/v1/storage/test", body, 503, contract.CodeStorageUnavailable)
			if time.Since(start) != storageTestFailureDelay || first != nil && !reflect.DeepEqual(result, first) {
				t.Fatal("storage test failures differ")
			}
			first = result
		})
	}
	refuse("{}")
	probe := contract.StorageTestRequest{Storage: contract.StorageAddress{Kind: store.Postgres, Host: "127.0.0.1", Port: 5432, Database: "assistant", User: "assistant"}, Password: uuid.NewString()}
	refuse(string(jsonBytes(t, probe)))
	t.Setenv("GF_PLUGIN_STORAGE_ALLOWED_HOSTS", "db.example.org:5432,10.1.0.0/16:5432")
	probe.Storage.Host = "other.example.org"
	refuse(string(jsonBytes(t, probe)))
	probe.Storage.Host = "db.example.org"
	refuse(string(jsonBytes(t, probe)))
	probe.Storage.Host = "metadata.google.internal"
	if _, p := readStorageEnvironment().organizationDatabase("", probe); p != storageHostDenied {
		t.Fatal("metadata destination accepted")
	}
	probe.CA = "fixture"
	secure := jsonBytes(t, probe)
	probe.Storage.Host = "different.example.com"
	settings := backend.AppInstanceSettings{JSONData: jsonBytes(t, map[string]any{"storage": probe.Storage}), DecryptedSecureJSONData: map[string]string{"storageCredential": string(secure)}}
	instance, err := NewApp(f.ctx, settings)
	checkStore(t, err)
	app := instance.(*App)
	defer app.Dispose()
	if app.records.db != nil || app.records.ensureOpen(f.ctx) == nil || app.records.cfg.Password != "" || app.records.cfg.CA != "" {
		t.Fatal("changed destination reused credentials or fell back to memory")
	}
	t.Setenv("GF_PLUGIN_STORAGE", "")
	t.Setenv("GF_PLUGIN_POSTGRES", "invalid")
	legacy := f.open(t)
	defer legacy.Dispose()
	problem := legacy.records.ensureOpen(f.ctx)
	if legacy.records.db != nil || problem == nil || problem.Message != storageLegacy.message() {
		t.Fatal("missing upgrade message")
	}
	expectRecord(t, legacy, admin, "GET", "/v1/storage/policy", "", 503, contract.CodeStorageUnavailable)
	synctest.Test(t, func(t *testing.T) {
		ctx := backend.WithPluginContext(t.Context(), admin.pluginContext())
		body := strings.NewReader("{}")
		w := httptest.NewRecorder()
		start := time.Now()
		legacy.testStorage(w, httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/storage/test", body))
		if body.Len() != 2 || time.Since(start) != storageTestFailureDelay || w.Code != http.StatusServiceUnavailable ||
			!strings.Contains(w.Body.String(), "Could not connect to the database.") {
			t.Fatal("legacy configuration must reject the probe before reading credentials and use the same padded failure")
		}
	})
}

func TestStorageFailureTiming(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		admin := testCaller{org: 1, role: "Admin"}
		ctx := backend.WithPluginContext(t.Context(), admin.pluginContext())
		reader, writer := io.Pipe()
		defer reader.Close()
		time.AfterFunc(storageProbeTimeout, func() { writer.CloseWithError(io.ErrUnexpectedEOF) })
		start := time.Now()
		w := &httptest.ResponseRecorder{}
		app := &App{}
		app.testStorage(w, httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/storage/test", reader))
		if elapsed := time.Since(start); elapsed != storageProbeTimeout+time.Second || w.Code != http.StatusServiceUnavailable {
			t.Fatalf("slow failure returned %d after %v", w.Code, elapsed)
		}

		ctx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		start = time.Now()
		w = &httptest.ResponseRecorder{}
		app.testStorage(w, httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/storage/test", strings.NewReader("{}")))
		if elapsed := time.Since(start); elapsed != time.Second || w.Code != 0 {
			t.Fatalf("canceled request returned %d after %v", w.Code, elapsed)
		}
	})
}

func TestStorageReplicas(t *testing.T) {
	f := newRecordFixture(t)
	first := f.app
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	other := f.caller(t, 2, "user:1", "admin", "Admin")
	const rules = "/v1/rules"
	rule := expectRecord(t, f.app, admin, "POST", rules, testRule, 201, "")
	path := rules + "/" + rule["id"].(string)
	up := newUnitsFixture(t)
	server := serverBody(t, up.url, "user", 0, []any{map[string]any{"name": "X-Units-Access", "value": up.header}}, []string{}, true)
	expectRecord(t, f.app, admin, "POST", serverPath, server, 201, "")
	var settings backend.AppInstanceSettings
	cfg := first.records.cfg
	if cfg.Kind != store.Memory {
		env := readStorageEnvironment()
		a, p := env.defaultAddress()
		if p != "" {
			t.Fatal("invalid test settings")
		}
		t.Setenv("GF_PLUGIN_STORAGE_PLAINTEXT", "")
		unavailable := f.open(t)
		if unavailable.records.db != nil || unavailable.records.ensureOpen(f.ctx) == nil {
			t.Error("accepted unapproved plaintext or fell back to memory")
		}
		unavailable.Dispose()
		t.Setenv("GF_PLUGIN_STORAGE_PLAINTEXT", cfg.Plaintext)
		t.Setenv("GF_PLUGIN_STORAGE_ALLOWED_HOSTS", cfg.Plaintext)
		probe := contract.StorageTestRequest{Storage: a, Password: cfg.Password}
		credential := string(jsonBytes(t, probe))
		expectRecord(t, first, admin, "POST", "/v1/storage/test", credential, 200, "")
		settings = backend.AppInstanceSettings{JSONData: jsonBytes(t, map[string]any{"storage": a}), DecryptedSecureJSONData: map[string]string{"storageCredential": credential, "storageKey": env.key}}
		t.Setenv("GF_PLUGIN_STORAGE_KEY", fixtureStorageKey(32, 1))
		wrong := f.open(t)
		if wrong.records.db != nil || wrong.records.ensureOpen(f.ctx) == nil {
			t.Error("existing installation accepted the wrong key")
		}
		wrong.Dispose()
		badKey := fixtureStorageKey(32, 1)
		probe.Key = &badKey
		start := time.Now()
		expectRecord(t, first, admin, "POST", "/v1/storage/test", string(jsonBytes(t, probe)), 503, contract.CodeStorageUnavailable)
		if time.Since(start) < storageTestFailureDelay {
			t.Fatal("early key rejection")
		}
	}
	instance, err := NewApp(f.ctx, settings)
	checkStore(t, err)
	second := instance.(*App)
	defer second.Dispose()
	if second.records.installation != first.records.installation {
		t.Fatal("replicas disagree")
	}
	if cfg.Kind != store.Memory {
		expectRecord(t, second, admin, "POST", "/v1/storage/test", settings.DecryptedSecureJSONData["storageCredential"], 200, "")
	}
	if !reflect.DeepEqual(rule, expectRecord(t, second, admin, "GET", path, "", 200, "")) {
		t.Fatal("reopen changed rule metadata or contents")
	}
	shared := expectRecord(t, first, admin, "POST", rules, strings.Replace(testRule, "user", "org", 1), 201, "")
	expectRecord(t, second, other, "GET", rules+"/"+shared["id"].(string), "", 404, contract.CodeNotFound)
	expectRecord(t, second, other, "GET", path, "", 404, contract.CodeNotFound)
	expectRecord(t, second, other, "PUT", path, changeRule, 404, contract.CodeNotFound)
	expectRecord(t, second, other, "DELETE", path+"?version=1", "", 404, contract.CodeNotFound)
	for _, collection := range []string{rules, serverPath} {
		if len(expectRecord(t, second, other, "GET", collection, "", 200, "")["items"].([]any)) != 0 {
			t.Fatal("cross-organization list")
		}
	}
	expectRecord(t, second, other, "POST", rules, testRule, 201, "")
	statuses := make(chan int, 2)
	for _, app := range []*App{first, second} {
		go func() { status, _ := admin.call(t, app, "PUT", path, changeRule); statuses <- status }()
	}
	got := []int{<-statuses, <-statuses}
	slices.Sort(got)
	if !slices.Equal(got, []int{200, 409}) {
		t.Fatalf("version race: %v", got)
	}
	expectRecord(t, first, admin, "DELETE", path+"?version=2", "", 204, "")
	if userQuota(t, first, 1, "user:1") != userQuota(t, second, 1, "user:1") {
		t.Fatal("replicas disagree on quota")
	}
	const skill = `{"scope":"user","name":"find","description":"Find","content":"Find it","enabled":true}`
	expectRecord(t, first, admin, "POST", "/v1/skills", skill, 201, "")
	expectRecord(t, second, admin, "POST", "/v1/skills", skill, 409, contract.CodeAlreadyExists)
	expectRecord(t, second, other, "POST", "/v1/skills", skill, 201, "")
	limit := maxPrivateBytes
	if cfg.Kind == store.Memory {
		limit = 16 << 20
	}
	checkStore(t, fixtureDB(t, first).Model(&store.PrivateUsage{}).Where("org_id = ? AND owner_sub = ?", 1, "user:1").Update("bytes", limit-85).Error)
	for _, app := range []*App{first, second} {
		go func() { status, _ := admin.call(t, app, "POST", rules, testRule); statuses <- status }()
	}
	got = []int{<-statuses, <-statuses}
	slices.Sort(got)
	if !slices.Equal(got, []int{201, 413}) {
		t.Fatalf("quota race: %v", got)
	}
	testReplicaWriteRaces(t, f, first, second)
}

func testReplicaWriteRaces(t *testing.T, f *recordFixture, first, second *App) {
	admin := f.caller(t, 3, "user:3", "writer", "Admin")
	t.Run("last private delete and new post", func(t *testing.T) {
		const rules = "/v1/rules"
		old := expectRecord(t, first, admin, "POST", rules, testRule, 201, "")
		path := rules + "/" + old["id"].(string)
		deleted, posted := make(chan int, 1), make(chan int, 1)
		go func() { status, _ := admin.call(t, first, "DELETE", path+"?version=1", ""); deleted <- status }()
		go func() { status, _ := admin.call(t, second, "POST", rules, testRule); posted <- status }()
		if d, p := <-deleted, <-posted; d != 204 || p != 201 {
			t.Fatalf("last record DELETE and replacement POST returned %d and %d", d, p)
		}
		expectRecord(t, first, admin, "GET", path, "", 404, contract.CodeNotFound)
		if used := userQuota(t, first, 3, "user:3").Bytes; used != 85 {
			t.Fatalf("expected one private rule charge, got %d", used)
		}
	})
	t.Run("shared server cap", func(t *testing.T) {
		body := serverBody(t, "https://units.invalid/units", "org", 0, []any{}, []string{}, true)
		for range maxServersPerScope - 1 {
			expectRecord(t, first, admin, "POST", serverPath, body, 201, "")
		}
		statuses := make(chan int, 2)
		for _, app := range []*App{first, second} {
			go func() { status, _ := admin.call(t, app, "POST", serverPath, body); statuses <- status }()
		}
		got := []int{<-statuses, <-statuses}
		slices.Sort(got)
		if !slices.Equal(got, []int{201, 413}) {
			t.Fatalf("last shared server slot: %v", got)
		}
		if n := len(expectRecord(t, first, admin, "GET", serverPath+"?scope=org", "", 200, "")["items"].([]any)); n != maxServersPerScope {
			t.Fatalf("got %d shared servers, want %d", n, maxServersPerScope)
		}
	})
}

func TestPostgresTrust(t *testing.T) {
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	ca := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))
	// complete only the postgres ssl negotiation. the fixture has no database.
	for _, tc := range []struct {
		host, ca string
		trusted  bool
	}{{"127.0.0.1", "", false}, {"127.0.0.1", ca, true}, {"localhost", ca, false}} {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal("test listener")
		}
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		result := make(chan bool, 1)
		go func() {
			conn, err := listener.Accept()
			if err != nil {
				result <- false
				return
			}
			defer conn.Close()
			var request [8]byte
			if _, err := io.ReadFull(conn, request[:]); err != nil {
				result <- false
				return
			}
			if _, err := conn.Write([]byte("S")); err != nil {
				result <- false
				return
			}
			result <- tls.Server(conn, server.TLS).HandshakeContext(ctx) == nil
		}()
		cfg := store.Config{Kind: store.Postgres, Host: tc.host, Port: uint16(listener.Addr().(*net.TCPAddr).Port), User: "test", Database: "test", Password: uuid.NewString(), CA: tc.ca, Key: make([]byte, 32)}
		err = store.Probe(ctx, cfg)
		listener.Close()
		cancel()
		if err == nil || <-result != tc.trusted {
			t.Error("unexpected server trust decision", tc.host)
		}
		cfg.CA = "invalid"
		if !errors.Is(store.Probe(t.Context(), cfg), store.ErrInvalid) {
			t.Fatal("accepted invalid PEM")
		}
	}
}
