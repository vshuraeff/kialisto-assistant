package contract

import (
	"errors"
	"fmt"
	"net/http"
)

// ErrorCode is a stable identifier that the browser can branch on.
type ErrorCode string

const (
	CodeInvalidRequest      ErrorCode = "invalid_request"
	CodeIdentityMissing     ErrorCode = "identity_missing"
	CodeIdentityChanged     ErrorCode = "identity_changed"
	CodeForbidden           ErrorCode = "forbidden"
	CodeNotFound            ErrorCode = "not_found"
	CodeVersionConflict     ErrorCode = "version_conflict"
	CodeAlreadyExists       ErrorCode = "already_exists"
	CodePayloadTooLarge     ErrorCode = "payload_too_large"
	CodeTooManyRequests     ErrorCode = "too_many_requests"
	CodeApprovalRequired    ErrorCode = "approval_required"
	CodeModelNotAllowed     ErrorCode = "model_not_allowed"
	CodeModelIncompatible   ErrorCode = "model_incompatible"
	CodeDestinationDenied   ErrorCode = "destination_denied"
	CodeNotConfigured       ErrorCode = "not_configured"
	CodeStorageUnavailable  ErrorCode = "storage_unavailable"
	CodeUpstreamUnreachable ErrorCode = "upstream_unreachable"
	CodeUpstreamTimeout     ErrorCode = "upstream_timeout"
	CodeUpstreamAuthFailed  ErrorCode = "upstream_auth_failed"
	CodeUpstreamError       ErrorCode = "upstream_error"
	CodeInternal            ErrorCode = "internal"
)

// no code maps to 401, because Grafana's frontend takes a 401 as an expired session of the user.
var statusByCode = map[ErrorCode]int{
	CodeInvalidRequest:      http.StatusBadRequest,
	CodeIdentityMissing:     http.StatusForbidden,
	CodeIdentityChanged:     http.StatusForbidden,
	CodeForbidden:           http.StatusForbidden,
	CodeNotFound:            http.StatusNotFound,
	CodeVersionConflict:     http.StatusConflict,
	CodeAlreadyExists:       http.StatusConflict,
	CodePayloadTooLarge:     http.StatusRequestEntityTooLarge,
	CodeTooManyRequests:     http.StatusTooManyRequests,
	CodeApprovalRequired:    http.StatusForbidden,
	CodeModelNotAllowed:     http.StatusForbidden,
	CodeModelIncompatible:   http.StatusForbidden,
	CodeDestinationDenied:   http.StatusForbidden,
	CodeNotConfigured:       http.StatusServiceUnavailable,
	CodeStorageUnavailable:  http.StatusServiceUnavailable,
	CodeUpstreamUnreachable: http.StatusBadGateway,
	CodeUpstreamTimeout:     http.StatusGatewayTimeout,
	CodeUpstreamAuthFailed:  http.StatusBadGateway,
	CodeUpstreamError:       http.StatusBadGateway,
	CodeInternal:            http.StatusInternalServerError,
}

// Error is the error shape of every route and of the error frame in a chat stream. Message is shown to the
// user, so it never holds a secret, a response body or an internal address. The one exception is the message of a
// provider's error, which goes out screened: without the key, words that look like a key or a token, URLs and IP
// addresses.
type Error struct {
	Code    ErrorCode `json:"code"`
	Message string    `json:"message"`
	// Field is the JSON path of the rejected request field.
	Field string `json:"field,omitempty"`
	// ContextTokens is the input limit stated when the provider rejected an oversized chat.
	ContextTokens int `json:"contextTokens,omitempty"`
}

func (e *Error) Error() string {
	if e.Field != "" {
		return fmt.Sprintf("%s: %s: %s", e.Code, e.Field, e.Message)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// ErrorResponse is the body of every response that is not 2xx.
type ErrorResponse struct {
	Error Error `json:"error"`
}

// ToErrorResponse gives the HTTP status and the body for err. Only the text of an *Error reaches the
// client: any other error becomes a plain internal error, so log it before the call.
func ToErrorResponse(err error) (int, ErrorResponse) {
	var known *Error
	if errors.As(err, &known) {
		if status, ok := statusByCode[known.Code]; ok {
			return status, ErrorResponse{Error: *known}
		}
	}
	return http.StatusInternalServerError, ErrorResponse{Error: Error{Code: CodeInternal, Message: "internal error"}}
}

func invalid(field, message string) *Error {
	return &Error{Code: CodeInvalidRequest, Message: message, Field: field}
}
