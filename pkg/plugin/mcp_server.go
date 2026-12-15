package plugin

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/mcpclient"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

const maxServersPerScope = 8

var errHeaderValues = &contract.Error{Code: contract.CodeNotConfigured, Message: "Ask the server manager to enter the header values again."}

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

func (s *recordStore) serverRow(r store.Record, fields *contract.MCPServerFields, previous *store.MCPServer) (*store.MCPServer, error) {
	origin, err := netpolicy.CanonicalOrigin(fields.URL)
	if err != nil {
		return nil, &contract.Error{Code: contract.CodeInvalidRequest, Field: "url", Message: "Use a permitted HTTP or HTTPS server URL."}
	}
	if len(fields.Headers) > 32 || len(fields.AutoApprovedTools) > 256 || len(fields.URL) > 4096 {
		return nil, &contract.Error{Code: contract.CodePayloadTooLarge, Message: "The server configuration exceeds its size limits."}
	}
	oldValues := map[string][]byte{}
	approvals := fields.AutoApprovedTools
	if previous != nil {
		previousOrigin, err := netpolicy.CanonicalOrigin(previous.URL)
		if err != nil {
			return nil, err
		}
		if origin == previousOrigin {
			var stored []sealedHeader
			if err := json.Unmarshal([]byte(previous.Headers), &stored); err != nil {
				return nil, err
			}
			for _, h := range stored {
				oldValues[http.CanonicalHeaderKey(h.Name)] = h.Value
			}
		} else {
			approvals = nil
		}
	}
	headers := make([]sealedHeader, 0, len(fields.Headers))
	for _, h := range fields.Headers {
		if len(h.Name) > 128 || (h.Value != nil && len(*h.Value) > 8192) || !netpolicy.ValidSecretHeader(h.Name, h.Value) {
			return nil, &contract.Error{Code: contract.CodeInvalidRequest, Field: "headers", Message: "A configured header name or value is not permitted."}
		}
		name := http.CanonicalHeaderKey(h.Name)
		encrypted := oldValues[name]
		if h.Value != nil {
			encrypted, err = s.db.SealHeader(string(r.ID), origin, name, []byte(*h.Value))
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
	return &store.MCPServer{Record: r, Name: fields.Name, URL: fields.URL, Enabled: fields.Enabled, Headers: string(sealed), Approvals: string(exceptions)}, nil
}

func (s *recordStore) readServer(row store.MCPServer) (savedServer, error) {
	var server savedServer
	r := &server.record
	r.Record = apiRecord(row.RecordMeta, row.Scope)
	r.Name, r.URL, r.Enabled = row.Name, row.URL, row.Enabled
	var sealed []sealedHeader
	if err := json.Unmarshal([]byte(row.Headers), &sealed); err != nil {
		return server, err
	}
	if sealed == nil {
		return server, store.ErrSchema
	}
	if err := json.Unmarshal([]byte(row.Approvals), &r.AutoApprovedTools); err != nil {
		return server, err
	}
	if r.AutoApprovedTools == nil {
		return server, store.ErrSchema
	}
	server.target = mcpclient.Server{ID: r.ID, URL: r.URL, AutoApprovedTools: r.AutoApprovedTools, SecretHeaders: map[string]string{}}
	if len(sealed) == 0 {
		return server, nil
	}
	origin, err := netpolicy.CanonicalOrigin(r.URL)
	if err != nil {
		return server, err
	}
	for _, h := range sealed {
		value, err := s.db.OpenHeader(r.ID, origin, h.Name, h.Value)
		if err == nil {
			server.target.SecretHeaders[h.Name] = string(value)
		} else {
			server.credentialProblem = errHeaderValues
		}
		r.Headers = append(r.Headers, contract.MCPHeader{Name: h.Name, IsSet: err == nil})
	}
	return server, nil
}
