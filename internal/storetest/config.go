// package storetest selects a disposable database for store integration tests.
package storetest

import (
	"os"
	"strconv"
	"testing"
)

type Database struct {
	Kind, Host, Name, User, Password string
	Port                             uint16
}

// Target defaults to memory. SQL runs must use a dedicated test database.
func Target(t *testing.T) Database {
	t.Helper()
	kind := os.Getenv("KIALISTO_TEST_BACKEND")
	if kind == "" || kind == "memory" {
		return Database{Kind: "memory"}
	}
	port, err := strconv.ParseUint(os.Getenv("KIALISTO_TEST_PORT"), 10, 16)
	if err != nil || port == 0 || (kind != "mysql" && kind != "postgres") {
		t.Fatal("invalid test database settings")
	}
	return Database{Kind: kind, Host: "127.0.0.1", Port: uint16(port), Name: "kialisto_test", User: "kialisto", Password: os.Getenv("KIALISTO_TEST_PASSWORD")}
}
