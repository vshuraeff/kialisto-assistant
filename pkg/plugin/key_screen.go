package plugin

import (
	"encoding/json"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

// keyScreen rewrites the model stream so that the browser can join it in one way only, the way the screen joined it,
// and keeps the configured key out of it:
//   - only the first choice with index 0 of a chunk goes out, because the browser reads no other;
//   - nothing of that choice goes out after its finish_reason;
//   - each tool call goes out once and whole, in a chunk of its own, with an index and an id that no other call has, at
//     the finish_reason or at the end of the stream. The browser starts a new call for each, so it has the calls that
//     the screen joined, and the rules that join the deltas of a call are the screen's alone.
//
// Content and reasoning go out with the chunk that brought them, but the end of the text that could be the start of the
// key is held back until the next piece or the finish. A tool call is screened whole: its name, its arguments, and the
// strings of the arguments with their JSON escapes decoded, as JSON.parse reads them. When one of them holds the key, the
// stream ends with an error.
//
// Matching ignores the same invisible characters as plainText. A key shorter than minScreenedKeyLength is not
// searched, and a text is not joined with another field, choice or turn, nor a tool call with any call but the one that
// it split from.
type keyScreen struct {
	// empty when the key is too short to screen
	key                string
	exact              bool // a key made entirely of invisible characters
	content, reasoning textScreen
	calls              []*callScreen
	// bytes that the tool calls hold, which go out in one frame each: their ids, names and arguments, and callOverhead
	// for each call
	held     int
	finished bool
}

const (
	callOverhead = 64
	// the calls that find looks through on each delta
	maxHeldCalls = 1024
	// far above the 64 bytes that a name of an offered tool has, and it keeps the work on the name of each delta small
	maxToolNameLength = 1024
)

// callScreen is one tool call. index and id are those of the model server, to find the call of a delta.
type callScreen struct {
	index *int64
	id    string
	name  string
	// it grows by each piece without a copy of what it holds
	arguments strings.Builder
	shape     objectShape
}

// objectShape follows the arguments of a call as they grow, so that whether they are one complete JSON object is known
// without a parse of all of them on each delta. json.Unmarshal decides, once, on the text up to the bracket that brings
// the depth back to zero: in a valid object that is its closing brace.
type objectShape struct {
	state             shapeState
	depth             int
	inString, escaped bool
}

type shapeState int

const (
	shapeStart shapeState = iota
	shapeOpen
	// a complete object, followed by whitespace only so far
	shapeComplete
	// the text cannot become a complete object
	shapeNever
)

type textScreen struct {
	held    []byte // original bytes of the possible key prefix
	matched int    // its length in bytes after removing invisible characters
}

func newKeyScreen(key string) *keyScreen {
	if len(key) < minScreenedKeyLength {
		key = ""
	}
	s := &keyScreen{key: key}
	if clean := s.normalized(key); clean != "" {
		s.key = clean
	} else {
		s.exact = true
	}
	return s
}

func ignorable(r rune) bool {
	return r >= utf8.RuneSelf && unicode.In(r, invisibleCharacters...)
}

func (s *keyScreen) normalized(text string) string {
	if s.exact {
		return text
	}
	return strings.Map(func(r rune) rune {
		if ignorable(r) {
			return -1
		}
		return r
	}, text)
}

func keyInStream() *contract.Error {
	return modelFailure(netpolicy.ErrUpstream)
}

func callsTooLarge() *contract.Error {
	return &contract.Error{Code: contract.CodePayloadTooLarge, Message: "The tool calls of the model exceeded the size limit."}
}

// pass rewrites the chunk and gives the chunks that go out in its place: the tool calls at the finish, then the chunk.
func (s *keyScreen) pass(chunk *contract.ChatChunk) ([]*contract.ChatChunk, *contract.Error) {
	if s.echoes(chunk.ID) || s.echoes(chunk.Model) {
		return nil, keyInStream()
	}
	choices := chunk.Choices
	chunk.Choices = contract.List[contract.ChatChoice]{}
	first := slices.IndexFunc(choices, func(choice contract.ChatChoice) bool { return choice.Index == 0 })
	if first < 0 || s.finished {
		return []*contract.ChatChunk{chunk}, nil
	}
	choice := choices[first]
	if choice.FinishReason != nil && s.echoes(*choice.FinishReason) {
		return nil, keyInStream()
	}
	var delta contract.ChatDelta
	var ok bool
	if delta.Content, ok = s.screen(&s.content, choice.Delta.Content); !ok {
		return nil, keyInStream()
	}
	if delta.ReasoningContent, ok = s.screen(&s.reasoning, choice.Delta.ReasoningContent); !ok {
		return nil, keyInStream()
	}
	for _, piece := range choice.Delta.ToolCalls {
		if problem := s.add(piece); problem != nil {
			return nil, problem
		}
	}
	out := []*contract.ChatChunk{chunk}
	if choice.FinishReason != nil {
		s.finished = true
		calls, problem := s.release(*choice.FinishReason)
		if problem != nil {
			return nil, problem
		}
		out = append(calls, chunk)
		delta.Content = s.flush(&s.content, delta.Content)
		delta.ReasoningContent = s.flush(&s.reasoning, delta.ReasoningContent)
	}
	chunk.Choices = append(chunk.Choices, contract.ChatChoice{Delta: delta, FinishReason: choice.FinishReason})
	return out, nil
}

// rest gives what is held back when the stream ends without a finish_reason.
func (s *keyScreen) rest() ([]*contract.ChatChunk, *contract.Error) {
	if s.finished {
		return nil, nil
	}
	out, problem := s.release("")
	if problem != nil {
		return nil, problem
	}
	delta := contract.ChatDelta{Content: s.flush(&s.content, nil), ReasoningContent: s.flush(&s.reasoning, nil)}
	if delta.Content != nil || delta.ReasoningContent != nil {
		out = append(out, &contract.ChatChunk{Choices: contract.List[contract.ChatChoice]{{Delta: delta}}})
	}
	return out, nil
}

func (s *keyScreen) echoes(value string) bool {
	return s.key != "" && strings.Contains(s.normalized(value), s.key)
}

// screen takes the next piece of a text and gives what of it goes out now. False when the text so far holds the key.
func (s *keyScreen) screen(t *textScreen, piece *string) (*string, bool) {
	if piece == nil || s.key == "" {
		return piece, true
	}
	// Count the same bytes in the normalized text and in the release walk.
	if !utf8.ValidString(*piece) {
		// Match the JSON decoder's one replacement character per invalid byte.
		valid := string([]rune(*piece))
		piece = &valid
	}
	seen := s.key[:t.matched] + s.normalized(*piece)
	if strings.Contains(seen, s.key) {
		return nil, false
	}
	t.matched = startOfKey(seen, s.key)
	if t.matched == 0 && len(t.held) == 0 {
		return piece, true
	}
	t.held = append(t.held, *piece...)
	// Walk only the bytes being released. A run of invisible deltas must never rescan the held prefix.
	cut := len(t.held)
	if t.matched > 0 {
		release := len(seen) - t.matched
		cut = 0
		for cut < len(t.held) {
			r, size := utf8.DecodeRune(t.held[cut:])
			if s.exact || !ignorable(r) {
				if release == 0 {
					break
				}
				release -= size
			}
			cut += size
		}
	}
	if len(t.held)-cut > contract.MaxStreamEventSize {
		return nil, false
	}
	out := string(t.held[:cut])
	t.held = t.held[cut:]
	return &out, true
}

// flush adds what is held back to a piece that goes out.
func (s *keyScreen) flush(t *textScreen, piece *string) *string {
	if len(t.held) == 0 {
		return piece
	}
	text := string(t.held)
	if piece != nil {
		text = *piece + text
	}
	*t = textScreen{}
	return &text
}

// add joins a tool call delta to its call, which goes out only at the finish.
func (s *keyScreen) add(delta contract.ToolCallDelta) *contract.Error {
	if s.echoes(delta.ID) {
		return keyInStream()
	}
	name, piece := "", ""
	if delta.Function != nil {
		name = delta.Function.Name
		if delta.Function.Arguments != nil {
			piece = *delta.Function.Arguments
		}
	}
	call, previous := s.find(delta)
	// a call that starts here is also screened as a part of the call before it, for a reader that joins the two
	if previous != nil && (s.echoes(joinName(previous.name, name)) || s.echoes(previous.arguments.String()+piece)) {
		return keyInStream()
	}
	if call == nil {
		if len(s.calls) == maxHeldCalls {
			return callsTooLarge()
		}
		call = &callScreen{}
		s.calls = append(s.calls, call)
		s.held += callOverhead
	}
	if call.index == nil {
		call.index = delta.Index
	}
	if call.id == "" {
		call.id = delta.ID
		s.held += len(delta.ID)
	}
	if _, repeat := call.follows(piece); !repeat {
		call.addArguments(piece)
		s.held += len(piece)
	}
	joined := joinName(call.name, name)
	s.held += len(joined) - len(call.name)
	call.name = joined
	if s.held > contract.MaxStreamEventSize || len(call.name) > maxToolNameLength {
		return callsTooLarge()
	}
	if s.echoes(call.name) {
		return keyInStream()
	}
	return nil
}

// release screens each tool call whole and gives it as a chunk of its own, with an index and an id of its own.
func (s *keyScreen) release(finish string) ([]*contract.ChatChunk, *contract.Error) {
	out := make([]*contract.ChatChunk, 0, len(s.calls))
	for position, call := range s.calls {
		arguments := call.arguments.String()
		if s.echoes(call.name) || s.echoes(arguments) || s.decodedEchoes(arguments) {
			return nil, keyInStream()
		}
		// an omitted argument object in a finished tool call is empty
		if finish == "tool_calls" && arguments == "" {
			arguments = "{}"
		}
		index := int64(position)
		id := call.id
		if id == "" {
			// unique across the turns of a conversation, which keeps the ids of the model server
			id = "call_" + uuid.NewString()
		}
		delta := contract.ToolCallDelta{Index: &index, ID: id, Function: &contract.FunctionDelta{Name: call.name, Arguments: &arguments}}
		out = append(out, &contract.ChatChunk{Choices: contract.List[contract.ChatChoice]{
			{Delta: contract.ChatDelta{ToolCalls: []contract.ToolCallDelta{delta}}},
		}})
	}
	s.calls = nil
	return out, nil
}

// decodedEchoes tells whether a JSON string in the text holds the key once its escapes are decoded, such as \u0073 or
// \/. It finds the strings without parsing the structure around them, so that no depth limit of the Go parser hides one
// that JSON.parse reads.
func (s *keyScreen) decodedEchoes(text string) bool {
	if s.key == "" {
		return false
	}
	for start := strings.IndexByte(text, '"'); start >= 0; {
		end := start + 1
		for end < len(text) && text[end] != '"' {
			if text[end] == '\\' {
				end++
			}
			end++
		}
		if end >= len(text) {
			return false
		}
		var value string
		if json.Unmarshal([]byte(text[start:end+1]), &value) == nil && s.echoes(value) {
			return true
		}
		next := strings.IndexByte(text[end+1:], '"')
		if next < 0 {
			return false
		}
		start = end + 1 + next
	}
	return false
}

// find gives the call that the delta adds to, or nil when the delta starts a new call. previous is the call that the
// delta would have added to by its index or position when it starts a new call instead. The rules come from servers
// that leave out the index or the id, reuse an index, or split or repeat the name or the arguments.
func (s *keyScreen) find(delta contract.ToolCallDelta) (call, previous *callScreen) {
	if delta.ID != "" {
		for _, call := range slices.Backward(s.calls) {
			if call.id == delta.ID {
				return call, nil
			}
		}
	}
	var newest, candidate *callScreen
	if len(s.calls) > 0 {
		newest = s.calls[len(s.calls)-1]
	}
	if delta.Index == nil {
		candidate = newest
	} else {
		for _, call := range slices.Backward(s.calls) {
			if call.index != nil && *call.index == *delta.Index {
				candidate = call
				break
			}
		}
	}
	if candidate == nil && newest != nil && newest.index == nil {
		candidate = newest
	}
	if candidate == nil || delta.Function == nil || delta.Function.Name == "" {
		return candidate, nil
	}
	piece := ""
	if delta.Function.Arguments != nil {
		piece = *delta.Function.Arguments
	}
	otherID := delta.ID != "" && candidate.id != "" && candidate.id != delta.ID
	otherName := candidate.name != "" && candidate.name != delta.Function.Name && candidate.shape.state != shapeStart
	if follows, repeat := candidate.follows(piece); otherID || otherName || follows && !repeat {
		return nil, candidate
	}
	return candidate, nil
}

// follows tells whether a piece of arguments comes after complete arguments of the call, and whether it repeats them.
// A name that follows them starts a new call, and a repeat is dropped.
func (call *callScreen) follows(piece string) (follows, repeat bool) {
	if strings.TrimSpace(piece) == "" || call.shape.state != shapeComplete {
		return false, false
	}
	return true, piece == call.arguments.String()
}

func (call *callScreen) addArguments(piece string) {
	from := call.arguments.Len()
	call.arguments.WriteString(piece)
	call.shape.scan(call.arguments.String(), from)
}

// scan reads the bytes of text from from on.
func (shape *objectShape) scan(text string, from int) {
	for i := from; i < len(text) && shape.state != shapeNever; i++ {
		c := text[i]
		if shape.state != shapeOpen {
			switch {
			case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			case shape.state == shapeStart && c == '{':
				shape.state, shape.depth = shapeOpen, 1
			default:
				shape.state = shapeNever
			}
			continue
		}
		switch {
		case shape.escaped:
			shape.escaped = false
		case shape.inString:
			shape.escaped = c == '\\'
			shape.inString = c != '"'
		case c == '"':
			shape.inString = true
		case c == '{' || c == '[':
			shape.depth++
		case c == '}' || c == ']':
			if shape.depth--; shape.depth > 0 {
				break
			}
			var object map[string]any
			shape.state = shapeNever
			if json.Unmarshal([]byte(text[:i+1]), &object) == nil {
				shape.state = shapeComplete
			}
		}
	}
}

// joinName joins the pieces of a tool name: a piece is the next part, or the whole name again.
func joinName(name, piece string) string {
	if strings.HasPrefix(piece, name) {
		return piece
	}
	return name + piece
}

// startOfKey is the length of the longest end of text that is a start of the key, shorter than the key.
func startOfKey(text, key string) int {
	for n := min(len(text), len(key)-1); n > 0; n-- {
		if strings.HasSuffix(text, key[:n]) {
			return n
		}
	}
	return 0
}
