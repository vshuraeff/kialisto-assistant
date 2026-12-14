package mcpclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const (
	rpcVersion    = "2.0"
	sessionHeader = "Mcp-Session-Id"
	versionHeader = "Mcp-Protocol-Version"
	jsonMediaType = "application/json"
	sseMediaType  = "text/event-stream"
)

type rpcRequest struct {
	Version string `json:"jsonrpc"`
	ID      int    `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

func (s *session) setHeaders(req *http.Request) {
	req.Header.Set("Accept", jsonMediaType+", "+sseMediaType)
	if s.version != "" {
		req.Header.Set(versionHeader, s.version)
	}
	if s.id != "" {
		req.Header.Set(sessionHeader, s.id)
	}
}

func (s *session) post(ctx context.Context, message rpcRequest) (json.RawMessage, string, error) {
	message.Version = rpcVersion
	data, err := json.Marshal(message)
	if err != nil {
		return nil, "", netpolicy.ErrInvalidRequest
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.endpoint, bytes.NewReader(data))
	if err != nil {
		return nil, "", netpolicy.ErrInvalidConfig
	}
	s.setHeaders(req)
	req.Header.Set("Content-Type", jsonMediaType)
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, "", &contract.Error{Code: contract.CodeUpstreamAuthFailed, Message: "The MCP server refused authorization."}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", &contract.Error{Code: contract.CodeUpstreamError, Message: "The MCP server refused the discovery request."}
	}

	var id string
	if ids := resp.Header.Values(sessionHeader); len(ids) != 0 {
		id = ids[0]
		if len(ids) != 1 || id == "" || len(id) > maxSessionBytes ||
			strings.IndexFunc(id, func(r rune) bool { return r < '!' || r > '~' }) >= 0 ||
			(s.version != "" && id != s.id) {
			return nil, "", badResponse()
		}
	}
	if message.ID == 0 {
		return nil, "", nil
	}

	mediaType, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil {
		return nil, "", badResponse()
	}
	var result json.RawMessage
	switch mediaType {
	case jsonMediaType:
		body, readErr := io.ReadAll(resp.Body)
		if readErr != nil {
			return nil, "", readErr
		}
		result, err = rpcResult(body, message.ID)
	case sseMediaType:
		result, err = streamResult(resp.Body, message.ID, s.version == marchVersion)
	default:
		return nil, "", badResponse()
	}
	if err != nil {
		return nil, "", err
	}
	if result == nil {
		return nil, "", badResponse()
	}
	return result, id, nil
}

func rpcResult(data []byte, id int) (json.RawMessage, error) {
	var message map[string]json.RawMessage
	var version string
	if !utf8.Valid(data) || json.Unmarshal(data, &message) != nil ||
		json.Unmarshal(message["jsonrpc"], &version) != nil || version != rpcVersion {
		return nil, badResponse()
	}
	var responseID int
	if message["method"] != nil || json.Unmarshal(message["id"], &responseID) != nil || responseID != id {
		return nil, nil
	}
	if message["error"] != nil {
		return nil, &contract.Error{Code: contract.CodeUpstreamError, Message: "The MCP server returned a discovery error."}
	}
	result := bytes.TrimSpace(message["result"])
	if len(result) == 0 || result[0] != '{' {
		return nil, badResponse()
	}
	return result, nil
}

func streamResult(body io.Reader, id int, allowBatch bool) (json.RawMessage, error) {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 4096), maxResponseBytes+1)
	scanner.Split(eventLines())
	var event []byte
	first := true
	for scanner.Scan() {
		line := scanner.Bytes()
		if first {
			line = bytes.TrimPrefix(line, []byte("\ufeff"))
			first = false
		}
		if len(line) > 0 {
			field, value, _ := bytes.Cut(line, []byte(":"))
			if bytes.Equal(field, []byte("data")) {
				event = append(event, bytes.TrimPrefix(value, []byte(" "))...)
				event = append(event, '\n')
			}
			continue
		}
		if message := bytes.TrimSpace(event); len(message) != 0 {
			result, err := streamEventResult(message, id, allowBatch)
			if err != nil || result != nil {
				return result, err
			}
		}
		event = event[:0]
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return nil, badResponse()
}

func streamEventResult(message []byte, id int, allowBatch bool) (json.RawMessage, error) {
	if !allowBatch || message[0] != '[' {
		return rpcResult(message, id)
	}
	// march streamable http permits batches in sse events.
	var batch []json.RawMessage
	if json.Unmarshal(message, &batch) != nil || len(batch) == 0 {
		return nil, badResponse()
	}
	for _, entry := range batch {
		result, err := rpcResult(entry, id)
		if err != nil || result != nil {
			return result, err
		}
	}
	return nil, nil
}

func eventLines() bufio.SplitFunc {
	var afterCR bool
	return func(data []byte, _ bool) (int, []byte, error) {
		var start int
		if afterCR && len(data) > 0 && data[0] == '\n' {
			start = 1
		}
		if i := bytes.IndexAny(data[start:], "\r\n"); i >= 0 {
			end := start + i
			afterCR = data[end] == '\r'
			return end + 1, data[start:end], nil
		}
		return 0, nil, nil
	}
}
