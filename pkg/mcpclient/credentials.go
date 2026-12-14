package mcpclient

import (
	"encoding/json"
	"strings"
)

// short local placeholders can occur in ordinary tool metadata.
const minCredentialLength = 16

func credentialLiterals(headers map[string]string) []string {
	var literals []string
	for name, value := range headers {
		if len(value) >= minCredentialLength {
			literals = append(literals, value)
		}
		if strings.EqualFold(name, "Authorization") {
			scheme, token, _ := strings.Cut(value, " ")
			token = strings.TrimLeft(token, " ")
			if strings.EqualFold(scheme, "Bearer") && len(token) >= minCredentialLength {
				literals = append(literals, token)
			}
		}
	}
	return literals
}

func containsLiteral(value any, literals []string) bool {
	switch value := value.(type) {
	case string:
		for _, literal := range literals {
			if strings.Contains(value, literal) {
				return true
			}
		}
	case json.Number:
		return containsLiteral(string(value), literals)
	case map[string]any:
		for name, child := range value {
			if containsLiteral(name, literals) || containsLiteral(child, literals) {
				return true
			}
		}
	case []any:
		for _, child := range value {
			if containsLiteral(child, literals) {
				return true
			}
		}
	}
	return false
}
