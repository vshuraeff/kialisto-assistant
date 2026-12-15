package contract

import (
	"strings"
	"unicode"
)

type StoragePolicy struct {
	Enabled     bool   `json:"enabled"`
	KeyProvided bool   `json:"keyProvided"`
	DefaultKind string `json:"defaultKind"`
}

type StorageAddress struct {
	Kind     string `json:"kind,omitempty"`
	Host     string `json:"host,omitempty"`
	Port     uint16 `json:"port,omitempty"`
	Database string `json:"database,omitempty"`
	User     string `json:"user,omitempty"`
	TLS      string `json:"tls,omitempty"`
}

func (a StorageAddress) WithDefaults() StorageAddress {
	if a.Kind == "" && a.Host != "" {
		a.Kind = "postgres"
	}
	if a.Kind != "memory" && a.TLS == "" {
		a.TLS = "verify"
	}
	return a
}

func (a StorageAddress) ValidDatabase() bool {
	userLimit := 64
	if a.Kind == "mysql" {
		userLimit = 32
	}
	return (a.Kind == "postgres" || a.Kind == "mysql") && (a.TLS == "verify" || a.TLS == "off") &&
		a.Host != "" && !strings.ContainsRune(a.Host, 0) && a.Port != 0 &&
		validStorageName(a.Database, 64) && validStorageName(a.User, userLimit)
}

func validStorageName(name string, maxBytes int) bool {
	if name == "" || len(name) > maxBytes || strings.ContainsAny(name, "?&=/\\;\x60") {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) || unicode.IsSpace(r) || unicode.Is(unicode.Quotation_Mark, r) {
			return false
		}
	}
	return true
}

type StorageTestRequest struct {
	Storage  StorageAddress `json:"storage"`
	Password string         `json:"password"`
	CA       string         `json:"ca,omitempty"`
	Key      *string        `json:"key,omitempty"`
}

func (r *StorageTestRequest) Validate() error {
	r.Storage = r.Storage.WithDefaults()
	if !r.Storage.ValidDatabase() {
		return invalid("storage", "invalid database settings")
	}
	if r.Password == "" || strings.ContainsRune(r.Password, 0) {
		return invalid("password", "invalid database password")
	}
	if r.Storage.TLS == "off" && r.CA != "" {
		return invalid("ca", "a certificate requires TLS")
	}
	return nil
}
