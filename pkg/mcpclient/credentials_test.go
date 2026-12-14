package mcpclient

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCredentialLiteralScreening(t *testing.T) {
	example := strings.Repeat("sample-", 3)
	numeric := strings.Repeat("1234", 4)
	literals := credentialLiterals(map[string]string{
		"authorization":   "bearer " + example,
		"X-Sample-Header": numeric,
		"X-Local-Header":  "short",
	})
	for _, value := range []any{
		"demo " + example,
		json.Number(numeric),
		map[string]any{example: "sample description"},
		map[string]any{"examples": []any{example}},
	} {
		if !containsLiteral(value, literals) {
			t.Fatal("did not match a complete configured literal")
		}
	}
	if containsLiteral([]any{"short", "sample-", true}, literals) {
		t.Fatal("matched a short placeholder or part of a configured literal")
	}
}
