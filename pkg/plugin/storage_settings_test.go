package plugin

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func fixtureStorageKey(size int, fill byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{fill}, size))
}

func storageFixture(address string) (backend.AppInstanceSettings, storageEnvironment) {
	app := backend.AppInstanceSettings{
		JSONData: json.RawMessage(`{"storage":` + address + `}`),
		DecryptedSecureJSONData: map[string]string{
			"storageCredential": `{"storage":` + address + `,"password":"fixture","ca":"test certificate"}`,
			"storageKey":        fixtureStorageKey(32, 1),
		},
	}
	return app, storageEnvironment{
		address:  `{"kind":"mysql","host":"db.example.org","port":3306,"database":"shared","user":"operator"}`,
		password: "test operator", ca: "test root", key: fixtureStorageKey(32, 2),
		allowedHosts: "db.example.org:5432,192.0.2.1:5432,db.example.org:3306,192.0.2.1:3306",
	}
}

const oldStorageAddress = `{"host":"db.example.org","port":5432,"database":"local","user":"app"}`

func TestStorageSettingsRedaction(t *testing.T) {
	_, env := storageFixture(oldStorageAddress)
	env.key = fixtureStorageKey(32, 'K')
	settings, problem := parseStorageSettings(backend.AppInstanceSettings{}, env)
	if problem != "" {
		t.Fatal(problem)
	}
	for _, value := range []any{env, settings} {
		var log bytes.Buffer
		slog.New(slog.NewJSONHandler(&log, nil)).Info("test", "storage", value)
		for _, output := range []string{fmt.Sprintf("%v", value), fmt.Sprintf("%+v", value), fmt.Sprintf("%#v", value), log.String()} {
			if !strings.Contains(output, "db.example.org:3306") || !strings.Contains(output, "[redacted]") {
				t.Fatalf("%T lacks the address or redaction marker", value)
			}
			for _, secret := range []string{env.password, env.ca, env.key, string(settings.key), fmt.Sprint(settings.key), fmt.Sprintf("%#v", settings.key)} {
				if strings.Contains(output, secret) {
					t.Fatalf("%T exposes a secret", value)
				}
			}
		}
	}
}

func TestStorageDatabaseNames(t *testing.T) {
	for _, tc := range []struct {
		kind      string
		userBytes int
	}{{"postgres", 64}, {"mysql", 32}} {
		t.Run(tc.kind, func(t *testing.T) {
			check := func(database, user string, valid bool) {
				t.Helper()
				address := contract.StorageAddress{Kind: tc.kind, Host: "db.example.org", Port: 5432, Database: database, User: user, TLS: "verify"}
				req := contract.StorageTestRequest{Storage: address, Password: "fixture"}
				if address.ValidDatabase() != valid || (req.Validate() == nil) != valid {
					t.Fatalf("unexpected validation for database %q and user %q", database, user)
				}
			}
			database := strings.Repeat("é", 32)
			user := strings.Repeat("é", tc.userBytes/2)
			check(database, user, true)
			check(database+"a", user, false)
			check(database, user+"a", false)
			for _, r := range "?&=/\\; '\"\x60\x00\t\n\r\x1f\x7f\u0085\u009f“”" {
				name := "a" + string(r) + "b"
				check(name, user, false)
				check(database, name, false)
			}
		})
	}
}

func refusedStorage(t *testing.T, app backend.AppInstanceSettings, env storageEnvironment, want storageProblem) {
	t.Helper()
	got, problem := parseStorageSettings(app, env)
	if problem != want || got.address.Kind != "" || got.password != "" || got.ca != "" || got.key != nil {
		t.Fatalf("expected no settings and class %q, got class %q", want, problem)
	}
}

func TestStorageSettingsDefault(t *testing.T) {
	var env storageEnvironment
	settings, problem := parseStorageSettings(backend.AppInstanceSettings{}, env)
	if problem != "" || settings.address.Kind != "memory" || settings.key != nil {
		t.Fatal("expected the process store with no configured key")
	}
	policy, problem := env.policy()
	if problem != "" || policy != (contract.StoragePolicy{DefaultKind: "memory"}) {
		t.Fatal("expected the default memory policy")
	}
}

func TestStorageSettingsBinding(t *testing.T) {
	app, env := storageFixture(oldStorageAddress)
	app.JSONData = json.RawMessage(`{"storage":{"kind":"postgres","tls":"verify","host":"db.example.org","port":5432,"database":"local","user":"app"}}`)
	got, problem := parseStorageSettings(app, env)
	if problem != "" || got.address.Kind != "postgres" || got.address.TLS != "verify" || got.password != "fixture" ||
		got.ca != "test certificate" || !bytes.Equal(got.key, bytes.Repeat([]byte{1}, 32)) || got.allowedHosts == nil || *got.allowedHosts != env.allowedHosts {
		t.Fatal("the normalized organization settings must match the old credential")
	}
	for _, field := range []string{`"kind":"mysql"`, `"host":"other.example.org"`, `"port":3306`, `"database":"other"`, `"user":"other"`, `"tls":"off"`} {
		var values map[string]any
		if err := json.Unmarshal([]byte(oldStorageAddress), &values); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal([]byte("{"+field+"}"), &values); err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(map[string]any{"storage": values})
		if err != nil {
			t.Fatal(err)
		}
		app.JSONData = raw
		refusedStorage(t, app, env, storageCredentialInvalid)
	}
}

func TestStorageSettingsSources(t *testing.T) {
	app, env := storageFixture(oldStorageAddress)
	policy, problem := env.policy()
	if problem != "" || policy != (contract.StoragePolicy{Enabled: true, KeyProvided: true, DefaultKind: "mysql"}) {
		t.Fatal("unexpected operator policy")
	}
	delete(app.DecryptedSecureJSONData, "storageKey")
	got, problem := parseStorageSettings(app, env)
	if problem != "" || got.address.Kind != "postgres" || !bytes.Equal(got.key, bytes.Repeat([]byte{2}, 32)) {
		t.Fatal("the organization can use the operator key")
	}
	app.DecryptedSecureJSONData["storageKey"] = "invalid"
	refusedStorage(t, app, env, storageKeyInvalid)
	app.JSONData = nil
	got, problem = parseStorageSettings(app, env)
	if problem != "" || got.address.Kind != "mysql" || got.allowedHosts != nil || got.password != env.password || got.ca != env.ca ||
		!bytes.Equal(got.key, bytes.Repeat([]byte{2}, 32)) {
		t.Fatal("the installation address must use only installation secrets")
	}
	env.key = ""
	app.DecryptedSecureJSONData["storageKey"] = fixtureStorageKey(32, 1)
	refusedStorage(t, app, env, storageKeyInvalid)
	env.address = "invalid"
	refusedStorage(t, app, env, storageAddressInvalid)
	app.JSONData = json.RawMessage(`{"storage":{"kind":"memory"}}`)
	for _, address := range []string{"invalid", `{"kind":"memory"}`, ""} {
		env.address = address
		env.key = "invalid"
		got, problem = parseStorageSettings(app, env)
		if problem != "" || got.address.Kind != "memory" || got.key != nil || got.password != "" || got.ca != "" {
			t.Fatal("memory must ignore all stored secrets")
		}
		app.JSONData = nil
	}
	for _, raw := range []string{`{"storage":null}`, `{"storage":{}}`, `{"storage":{"kind":"unknown"}}`, `{"storage":{"kind":"mysql"}}`, `{"storage":`} {
		app.JSONData = json.RawMessage(raw)
		refusedStorage(t, app, env, storageAddressInvalid)
	}
}

func TestStorageSettingsLegacy(t *testing.T) {
	for _, name := range []string{"GF_PLUGIN_POSTGRES", "GF_PLUGIN_POSTGRES_ALLOWED_HOSTS", "GF_PLUGIN_POSTGRES_PLAINTEXT", "GF_PLUGIN_POSTGRES_PASSWORD_FILE", "GF_PLUGIN_POSTGRES_CA_FILE", "GF_PLUGIN_MCP_KEY_FILE", "GF_PLUGIN_DATABASE_PATH"} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("GF_PLUGIN_STORAGE", "")
			t.Setenv(name, "legacy")
			env := readStorageEnvironment()
			refusedStorage(t, backend.AppInstanceSettings{}, env, storageLegacy)
			if _, p := env.policy(); p != storageLegacy || !strings.Contains(p.message(), "0.3.0 upgrade notes") || !strings.Contains(p.message(), "0.2.x is not carried over") {
				t.Fatal("missing upgrade guidance")
			}
			t.Setenv("GF_PLUGIN_STORAGE", `{"kind":"memory"}`)
			if got, p := parseStorageSettings(backend.AppInstanceSettings{}, readStorageEnvironment()); p != "" || got.address.Kind != "memory" {
				t.Fatal("explicit replacement must supersede old variables")
			}
		})
	}
}

func TestStorageSettingsKeysAndTLS(t *testing.T) {
	app, env := storageFixture(oldStorageAddress)
	for _, value := range []string{"", "!", fixtureStorageKey(31, 1), fixtureStorageKey(33, 1), strings.Repeat("_", 43) + "="} {
		app.DecryptedSecureJSONData["storageKey"] = value
		env.key = value
		refusedStorage(t, app, env, storageKeyInvalid)
	}
	plaintext := `{"kind":"mysql","host":"db.example.org","port":3306,"database":"local","user":"app","tls":"off"}`
	app, env = storageFixture(plaintext)
	app.DecryptedSecureJSONData["storageCredential"] = `{"storage":` + plaintext + `,"password":"fixture"}`
	env.plaintext = "db.example.org:5432,another.example.org:3306"
	refusedStorage(t, app, env, storagePlaintextDenied)
	env.plaintext += ", db.example.org:3306"
	if got, p := parseStorageSettings(app, env); p != "" || got.address.TLS != "off" || got.plaintext != env.plaintext {
		t.Fatal("the exact operator entry must allow plaintext")
	}
	env.allowedHosts = ""
	refusedStorage(t, app, env, storageHostDenied)
}

func TestStorageSettingsProbe(t *testing.T) {
	app, env := storageFixture(oldStorageAddress)
	var req contract.StorageTestRequest
	body := `{"storage":` + oldStorageAddress + `,"password":"test"}`
	if err := contract.DecodeRequest(strings.NewReader(body), 80<<10, &req); err != nil {
		t.Fatal("invalid test contract")
	}
	got, problem := env.organizationDatabase(app.DecryptedSecureJSONData["storageKey"], req)
	if problem != "" || !bytes.Equal(got.key, bytes.Repeat([]byte{1}, 32)) {
		t.Fatal("expected saved key")
	}
	other := fixtureStorageKey(32, 3)
	req.Key = &other
	got, problem = env.organizationDatabase(app.DecryptedSecureJSONData["storageKey"], req)
	if problem != "" || !bytes.Equal(got.key, bytes.Repeat([]byte{3}, 32)) {
		t.Fatal("expected supplied key")
	}
	other = ""
	if _, p := env.organizationDatabase(app.DecryptedSecureJSONData["storageKey"], req); p != storageKeyInvalid {
		t.Fatal("empty explicit key accepted")
	}
}
