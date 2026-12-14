package netpolicy

import (
	"net/http"
	"regexp"
	"strings"
)

var headerToken = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")

func configuredSecrets(cfg Config) (func(http.Header), error) {
	secrets := make(http.Header, len(cfg.SecretHeaders)+1)
	if cfg.BearerToken != "" {
		secrets.Set("Authorization", "Bearer "+cfg.BearerToken)
	}
	for name, value := range cfg.SecretHeaders {
		if !ValidSecretHeader(name, &value) || secrets.Get(name) != "" {
			return nil, ErrInvalidConfig
		}
		secrets.Set(name, value)
	}
	if len(secrets) == 0 {
		return nil, nil
	}
	return func(outbound http.Header) {
		for name, values := range secrets {
			outbound.Set(name, values[0])
		}
	}, nil
}

// ValidSecretHeader checks a configured header name and, when supplied, its replacement value.
func ValidSecretHeader(name string, value *string) bool {
	return headerToken.MatchString(name) && !reservedSecretHeader(name) &&
		(value == nil || (*value != "" && *value == strings.TrimSpace(*value) &&
			strings.IndexFunc(*value, func(r rune) bool { return r < ' ' || r >= 0x7f }) < 0))
}

func reservedSecretHeader(name string) bool {
	// account for gateways that translate underscores to hyphens.
	name = strings.ReplaceAll(strings.ToLower(name), "_", "-")
	for _, prefix := range [...]string{
		"grafana-", "x-grafana-", "x-webauth-", "x-auth-request-", "x-forwarded-",
		"proxy-", "sec-", "mcp-", "content-", "accept-",
	} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	switch name {
	case "host", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade",
		"expect", "via", "forwarded", "cookie", "set-cookie", "accept", "last-event-id", "user-agent",
		"x-user-id", "x-org-id", "x-id-token", "x-real-ip":
		return true
	default:
		return false
	}
}
