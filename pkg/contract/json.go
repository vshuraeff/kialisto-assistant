package contract

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"
)

// List is a slice that marshals nil as [], because the browser rejects null where it expects a list.
type List[T any] []T

// MarshalJSON implements json.Marshaler.
func (l List[T]) MarshalJSON() ([]byte, error) {
	if l == nil {
		return []byte("[]"), nil
	}
	var data bytes.Buffer
	if err := encodeJSON(&data, []T(l)); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(data.Bytes(), []byte("\n")), nil
}

func encodeJSON(w io.Writer, value any) error {
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	return encoder.Encode(value)
}

// ListResponse is the answer of every list route.
type ListResponse[T any] struct {
	Items List[T] `json:"items"`
}

// Request is a request body that can check itself. Validate cannot see whether a text, number or boolean was sent:
// that is checked by DecodeRequest.
type Request interface {
	Validate() error
}

// DecodeRequest reads one JSON value of at most maxBytes into request, which must be empty, and validates it.
// Unknown fields are refused, so a client cannot try to set an owner or an org. A top-level field without
// omitempty must be sent and must not be null, because an update replaces the whole record and a forgotten field
// would clear what is stored. Every error it returns is an *Error.
func DecodeRequest(body io.Reader, maxBytes int64, request Request) error {
	data, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		return invalid("", "the request body could not be read")
	}
	if int64(len(data)) > maxBytes {
		return &Error{Code: CodePayloadTooLarge, Message: fmt.Sprintf("the request body is larger than %d bytes", maxBytes)}
	}
	// an empty request encodes exactly the fields that have no omitempty
	empty, err := json.Marshal(request)
	if err != nil {
		return &Error{Code: CodeInternal, Message: "internal error"}
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(request); err != nil {
		// the text of a type error can quote the value, which can be a secret
		var typeError *json.UnmarshalTypeError
		if errors.As(err, &typeError) {
			return invalid(typeError.Field, "wrong type")
		}
		return invalid("", "invalid JSON: "+strings.TrimPrefix(err.Error(), "json: "))
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return invalid("", "the request body holds more than one JSON value")
	}
	required, _ := readObject(empty)
	sent, _ := readObject(data)
	for _, name := range slices.Sorted(maps.Keys(required)) {
		if !isPresent(sent[name]) {
			return invalid(name, "is required and must not be null")
		}
	}
	return request.Validate()
}
