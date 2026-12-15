package plugin

import (
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net"
	"os"
	"strconv"
	"strings"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

type storageEnvironment struct {
	address, password, ca, key string
	allowedHosts, plaintext    string
	legacy                     bool
}

func readStorageEnvironment() storageEnvironment {
	return storageEnvironment{
		address:      os.Getenv("GF_PLUGIN_STORAGE"),
		password:     os.Getenv("GF_PLUGIN_STORAGE_PASSWORD"),
		ca:           os.Getenv("GF_PLUGIN_STORAGE_CA"),
		key:          os.Getenv("GF_PLUGIN_STORAGE_KEY"),
		allowedHosts: os.Getenv("GF_PLUGIN_STORAGE_ALLOWED_HOSTS"),
		plaintext:    os.Getenv("GF_PLUGIN_STORAGE_PLAINTEXT"),
		legacy: os.Getenv("GF_PLUGIN_POSTGRES") != "" ||
			os.Getenv("GF_PLUGIN_POSTGRES_ALLOWED_HOSTS") != "" ||
			os.Getenv("GF_PLUGIN_POSTGRES_PLAINTEXT") != "" ||
			os.Getenv("GF_PLUGIN_POSTGRES_PASSWORD_FILE") != "" ||
			os.Getenv("GF_PLUGIN_POSTGRES_CA_FILE") != "" ||
			os.Getenv("GF_PLUGIN_MCP_KEY_FILE") != "" ||
			os.Getenv("GF_PLUGIN_DATABASE_PATH") != "",
	}
}

type storageSettings struct {
	address      contract.StorageAddress
	password, ca string
	key          []byte
	allowedHosts *string // nil only for an operator address
	plaintext    string
}

func (s storageSettings) config() store.Config {
	a := s.address
	return store.Config{Kind: a.Kind, Host: a.Host, Port: a.Port, Database: a.Database, User: a.User, TLS: a.TLS,
		Password: s.password, CA: s.ca, Key: s.key, AllowedHosts: s.allowedHosts, Plaintext: s.plaintext}
}

func storageSummary(a contract.StorageAddress) string {
	if a.Host == "" {
		return "[redacted]"
	}
	return strconv.Quote(net.JoinHostPort(a.Host, strconv.Itoa(int(a.Port)))) + " [redacted]"
}

func (env storageEnvironment) String() string {
	// never print the raw environment value, even when the address is invalid.
	a, problem := env.defaultAddress()
	if problem != "" {
		return "[redacted]"
	}
	return storageSummary(a)
}

func (env storageEnvironment) GoString() string     { return env.String() }
func (env storageEnvironment) LogValue() slog.Value { return slog.StringValue(env.String()) }

func (s storageSettings) String() string       { return storageSummary(s.address) }
func (s storageSettings) GoString() string     { return s.String() }
func (s storageSettings) LogValue() slog.Value { return slog.StringValue(s.String()) }

type storageProblem string

const (
	storageLegacy            storageProblem = "legacy"
	storageAddressInvalid    storageProblem = "address"
	storageCredentialInvalid storageProblem = "credential"
	storageHostDenied        storageProblem = "host"
	storagePlaintextDenied   storageProblem = "plaintext"
	storageKeyInvalid        storageProblem = "key"
)

func (p storageProblem) message() string {
	if p == storageLegacy {
		return "Storage is unavailable. See the 0.3.0 upgrade notes. Data from 0.2.x is not carried over."
	}
	return "Storage is unavailable. Ask your Grafana administrator to check the storage settings."
}

func (env storageEnvironment) defaultAddress() (contract.StorageAddress, storageProblem) {
	if env.address == "" {
		if env.legacy {
			return contract.StorageAddress{}, storageLegacy
		}
		return contract.StorageAddress{Kind: "memory"}, ""
	}
	return parseStorageAddress([]byte(env.address))
}

func parseStorageAddress(raw []byte) (contract.StorageAddress, storageProblem) {
	var a contract.StorageAddress
	if json.Unmarshal(raw, &a) == nil {
		a = a.WithDefaults()
		if a == (contract.StorageAddress{Kind: "memory"}) || a.ValidDatabase() {
			return a, ""
		}
	}
	return contract.StorageAddress{}, storageAddressInvalid
}

func (env storageEnvironment) policy() (contract.StoragePolicy, storageProblem) {
	a, problem := env.defaultAddress()
	if problem != "" {
		return contract.StoragePolicy{}, problem
	}
	return contract.StoragePolicy{
		Enabled:     strings.TrimSpace(env.allowedHosts) != "",
		KeyProvided: decodeStorageKey(env.key) != nil,
		DefaultKind: a.Kind,
	}, ""
}

func parseStorageSettings(app backend.AppInstanceSettings, env storageEnvironment) (storageSettings, storageProblem) {
	if env.legacy && env.address == "" {
		return storageSettings{}, storageLegacy
	}
	var data struct {
		Storage json.RawMessage `json:"storage"`
	}
	if len(app.JSONData) != 0 && json.Unmarshal(app.JSONData, &data) != nil {
		return storageSettings{}, storageAddressInvalid
	}
	if data.Storage == nil {
		a, problem := env.defaultAddress()
		if problem != "" {
			return storageSettings{}, problem
		}
		if a.Kind == "memory" {
			return storageSettings{address: a}, ""
		}
		return env.database(contract.StorageTestRequest{Storage: a, Password: env.password, CA: env.ca}, env.key, nil)
	}

	a, problem := parseStorageAddress(data.Storage)
	if problem != "" {
		return storageSettings{}, problem
	}
	if a.Kind == "memory" {
		return storageSettings{address: a}, ""
	}
	// a public settings edit must not redirect a saved password or ca.
	var bound struct {
		Storage  contract.StorageAddress `json:"storage"`
		Password string                  `json:"password"`
		CA       string                  `json:"ca"`
	}
	raw := app.DecryptedSecureJSONData["storageCredential"]
	if json.Unmarshal([]byte(raw), &bound) != nil || bound.Storage.WithDefaults() != a {
		return storageSettings{}, storageCredentialInvalid
	}
	return env.organizationDatabase(app.DecryptedSecureJSONData["storageKey"], contract.StorageTestRequest{Storage: a, Password: bound.Password, CA: bound.CA})
}

// the connection test can supply a new key without changing the saved settings.
func (env storageEnvironment) organizationDatabase(key string, req contract.StorageTestRequest) (storageSettings, storageProblem) {
	if req.Key != nil {
		key = *req.Key
	} else if key == "" {
		key = env.key
	}
	return env.database(req, key, &env.allowedHosts)
}

func (env storageEnvironment) database(req contract.StorageTestRequest, key string, hosts *string) (storageSettings, storageProblem) {
	if req.Validate() != nil {
		return storageSettings{}, storageCredentialInvalid
	}
	a := req.Storage
	// constructing the dialer checks the address and operator policy without opening a socket.
	if _, err := netpolicy.DatabaseDialer(a.Host, a.Port, hosts); err != nil {
		return storageSettings{}, storageHostDenied
	}
	if a.TLS == "off" {
		target := net.JoinHostPort(a.Host, strconv.Itoa(int(a.Port)))
		permitted := false
		for entry := range strings.SplitSeq(env.plaintext, ",") {
			if strings.TrimSpace(entry) == target {
				permitted = true
				break
			}
		}
		if !permitted {
			return storageSettings{}, storagePlaintextDenied
		}
	}
	decoded := decodeStorageKey(key)
	if decoded == nil {
		return storageSettings{}, storageKeyInvalid
	}
	return storageSettings{address: a, password: req.Password, ca: req.CA, key: decoded, allowedHosts: hosts, plaintext: env.plaintext}, ""
}

func decodeStorageKey(value string) []byte {
	if len(value) != base64.StdEncoding.EncodedLen(32) {
		return nil
	}
	key, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || len(key) != 32 {
		return nil
	}
	return key
}
