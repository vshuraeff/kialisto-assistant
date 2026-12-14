package plugin

import (
	"crypto/cipher"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/mcpclient"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const maxServersPerScope = 8

var errHeaderValues = &contract.Error{Code: contract.CodeNotConfigured, Message: "Ask the server manager to enter the header values again."}
var errHeaderKeyFile = &contract.Error{Code: contract.CodeNotConfigured, Message: "Ask the Grafana operator to check the 32-byte MCP header key file and its directory permissions."}

func headerKeyProblem(err error) *contract.Error {
	class := storageFailureClass(err)
	if errors.Is(err, os.ErrInvalid) {
		class = "invalid_file"
	}
	warnRecordFailure("mcp_key", class)
	return errHeaderKeyFile
}

type sealedHeader struct {
	Name  string
	Value []byte
}

type savedServer struct {
	record            contract.MCPServer
	target            mcpclient.Server
	credentialProblem *contract.Error
}

func safeMCPInput(err error) error {
	// the generic decoder may include an unknown field name in its syntax error.
	var problem *contract.Error
	if errors.As(err, &problem) && problem.Code == contract.CodeInvalidRequest && problem.Field == "" {
		return &contract.Error{Code: problem.Code, Message: "Invalid MCP request."}
	}
	return err
}

func (s *recordStore) serverValues(id string, fields *contract.MCPServerFields, previousURL string, previousHeaders []byte) ([]any, error) {
	origin, err := netpolicy.CanonicalOrigin(fields.URL)
	if err != nil {
		return nil, &contract.Error{Code: contract.CodeInvalidRequest, Field: "url", Message: "Use a permitted HTTP or HTTPS server URL."}
	}
	if len(fields.Headers) > 32 || len(fields.AutoApprovedTools) > 256 || len(fields.URL) > 4096 {
		return nil, &contract.Error{Code: contract.CodePayloadTooLarge, Message: "The server configuration exceeds its size limits."}
	}
	oldValues := map[string][]byte{}
	approvals := fields.AutoApprovedTools
	if previousURL != "" {
		previousOrigin, err := netpolicy.CanonicalOrigin(previousURL)
		if err != nil {
			return nil, err
		}
		if origin == previousOrigin {
			var previous []sealedHeader
			if err := json.Unmarshal(previousHeaders, &previous); err != nil {
				return nil, err
			}
			for _, h := range previous {
				oldValues[http.CanonicalHeaderKey(h.Name)] = h.Value
			}
		} else {
			approvals = nil
		}
	}
	headers := make([]sealedHeader, 0, len(fields.Headers))
	var box cipher.AEAD
	for _, h := range fields.Headers {
		if len(h.Name) > 128 || (h.Value != nil && len(*h.Value) > 8192) || !netpolicy.ValidSecretHeader(h.Name, h.Value) {
			return nil, &contract.Error{Code: contract.CodeInvalidRequest, Field: "headers", Message: "A configured header name or value is not permitted."}
		}
		name := http.CanonicalHeaderKey(h.Name)
		encrypted := oldValues[name]
		if h.Value != nil {
			if box == nil {
				box, err = s.headerCipher(true)
				if err != nil {
					return nil, headerKeyProblem(err)
				}
			}
			encrypted, err = sealWithRandomNonce(box, []byte(*h.Value), s.headerBinding(id, origin, name))
			if err != nil {
				return nil, err
			}
		}
		headers = append(headers, sealedHeader{Name: name, Value: encrypted})
	}
	sealed, err := json.Marshal(headers)
	if err != nil {
		return nil, err
	}
	exceptions, err := approvals.MarshalJSON()
	if err != nil {
		return nil, err
	}
	return []any{fields.Name, fields.URL, fields.Enabled, string(sealed), string(exceptions)}, nil
}

func (s *recordStore) readServer(row recordScanner) (savedServer, error) {
	var server savedServer
	r := &server.record
	var created, updated int64
	var headers, approvals []byte
	if err := row.Scan(&r.ID, &r.Scope, &r.Version, &created, &updated, &r.Name, &r.URL, &r.Enabled, &headers, &approvals); err != nil {
		return server, err
	}
	r.CreatedAt, r.UpdatedAt = time.UnixMicro(created).UTC(), time.UnixMicro(updated).UTC()
	var sealed []sealedHeader
	if err := json.Unmarshal(headers, &sealed); err != nil {
		return server, err
	}
	if sealed == nil {
		return server, errSchema
	}
	if err := json.Unmarshal(approvals, &r.AutoApprovedTools); err != nil {
		return server, err
	}
	if r.AutoApprovedTools == nil {
		return server, errSchema
	}
	server.target = mcpclient.Server{ID: r.ID, URL: r.URL, AutoApprovedTools: r.AutoApprovedTools, SecretHeaders: map[string]string{}}
	if len(sealed) == 0 {
		return server, nil
	}
	box, keyErr := s.headerCipher(false)
	if keyErr != nil && !errors.Is(keyErr, os.ErrNotExist) {
		server.credentialProblem = headerKeyProblem(keyErr)
	}
	origin, err := netpolicy.CanonicalOrigin(r.URL)
	if err != nil {
		return server, err
	}
	for _, h := range sealed {
		set := false
		if keyErr == nil && len(h.Value) >= box.Overhead() {
			val, err := box.Open(nil, nil, h.Value, s.headerBinding(r.ID, origin, h.Name))
			if err == nil {
				server.target.SecretHeaders[h.Name] = string(val)
				set = true
			}
		}
		if !set && server.credentialProblem == nil {
			server.credentialProblem = errHeaderValues
		}
		r.Headers = append(r.Headers, contract.MCPHeader{Name: h.Name, IsSet: set})
	}
	return server, nil
}
