package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const screenedKey = "sk-fixture-key-0123456789"

func TestInvalidUTF8BeforeKeyPrefix(t *testing.T) {
	s := newKeyScreen(screenedKey)
	first, rest := "\xff\xfe"+screenedKey[:10], screenedKey[10:]
	out, ok := s.screen(&s.content, &first)
	if !ok || out == nil || *out != "\uFFFD\uFFFD" || string(s.content.held) != screenedKey[:10] {
		t.Fatal("invalid UTF-8 shifted the boundary of the held prefix")
	}
	if _, ok := s.screen(&s.content, &rest); ok {
		t.Fatal("missed the key across the two pieces")
	}
}

type sentCall struct {
	index          int64
	id, name, args string
}

// joinedTurn is what the plugin sent, as the browser joins it.
type joinedTurn struct {
	content, reasoning string
	calls              []sentCall
	frames             int
	end                contract.StreamEventType
}

// joinStream reads the frames of the plugin and checks that the browser can join them in one way only: a chunk has at
// most one choice, with index 0, and none after a finish_reason; each tool call goes out once and whole, with an index
// and an id that no other call has. The browser (ChatTurnAccumulator in src/contracts/stream.ts) then finds no call to
// add a tool call delta to and starts a new one for each, so the turn is the text of that choice and those calls.
func joinStream(t *testing.T, body []byte) joinedTurn {
	t.Helper()
	turn := joinedTurn{}
	finished := false
	indexes, ids := map[int64]bool{}, map[string]bool{}
	decoder := contract.NewStreamDecoder(bytes.NewReader(body))
	for {
		event, err := decoder.Next()
		if err == io.EOF {
			return turn
		}
		if err != nil || event.Type == contract.EventMalformed {
			t.Fatalf("the plugin sent a frame that cannot be read: %v", err)
		}
		turn.frames++
		turn.end = event.Type
		if event.Type != contract.EventChunk || len(event.Chunk.Choices) == 0 {
			continue
		}
		if len(event.Chunk.Choices) > 1 || event.Chunk.Choices[0].Index != 0 || finished {
			t.Fatalf("the plugin sent another choice than the first, or a choice after the finish: %+v", event.Chunk.Choices)
		}
		choice := event.Chunk.Choices[0]
		finished = choice.FinishReason != nil
		if choice.Delta.Content != nil {
			turn.content += *choice.Delta.Content
		}
		if choice.Delta.ReasoningContent != nil {
			turn.reasoning += *choice.Delta.ReasoningContent
		}
		for _, call := range choice.Delta.ToolCalls {
			if call.Index == nil || call.ID == "" || call.Function == nil || call.Function.Arguments == nil ||
				indexes[*call.Index] || ids[call.ID] {
				t.Fatalf("the plugin sent a tool call that is not whole or not its own: %+v", call)
			}
			indexes[*call.Index], ids[call.ID] = true, true
			turn.calls = append(turn.calls, sentCall{*call.Index, call.ID, call.Function.Name, *call.Function.Arguments})
		}
	}
}

func streamOf(chunks ...string) string {
	return strings.Join(chunks, "") + "data: [DONE]\n\n"
}

func frame(choices ...any) string {
	encoded, _ := json.Marshal(map[string]any{"choices": choices})
	return "data: " + string(encoded) + "\n\n"
}

func textChoice(index int, field, text string) map[string]any {
	return map[string]any{"index": index, "delta": map[string]any{field: text}}
}

func contentChunk(field, text string) string {
	return frame(textChoice(0, field, text))
}

func callChunk(index int, id, name, text string) string {
	function := map[string]string{"arguments": text}
	if name != "" {
		function["name"] = name
	}
	delta := map[string]any{"index": index, "function": function}
	if id != "" {
		delta["id"] = id
	}
	return frame(map[string]any{"index": 0, "delta": map[string]any{"tool_calls": []any{delta}}})
}

func argumentsChunk(index int, name, text string) string {
	return callChunk(index, "", name, text)
}

func runScreened(t *testing.T, key, input string) joinedTurn {
	t.Helper()
	recorder := httptest.NewRecorder()
	(&modelEndpoint{key: key}).streamChat(t.Context(), recorder, contract.NewStreamDecoder(strings.NewReader(input)).Next)
	return joinStream(t, recorder.Body.Bytes())
}

// pieces of one text field, in the shape of the stream
var screenedFields = map[string]func(pieces []string) []string{
	"content": func(pieces []string) []string { return chunksOf("content", pieces) },
	"reasoning": func(pieces []string) []string {
		return chunksOf("reasoning_content", pieces)
	},
	"arguments": func(pieces []string) []string {
		chunks := make([]string, len(pieces))
		for i, piece := range pieces {
			name := ""
			if i == 0 {
				name = "read_data"
			}
			chunks[i] = argumentsChunk(0, name, piece)
		}
		return chunks
	},
}

func chunksOf(field string, pieces []string) []string {
	chunks := make([]string, len(pieces))
	for i, piece := range pieces {
		chunks[i] = contentChunk(field, piece)
	}
	return chunks
}

func (turn joinedTurn) field(name string) string {
	switch name {
	case "content":
		return turn.content
	case "reasoning":
		return turn.reasoning
	}
	if len(turn.calls) == 0 {
		return ""
	}
	return turn.calls[0].args
}

func TestKeySplitAcrossDeltasIsStopped(t *testing.T) {
	// the second key starts again with its own start, so a held end can be the start of a later match
	for _, key := range []string{screenedKey, "abababababababac"} {
		text := "before " + key + " after"
		start := strings.Index(text, key)
		for name, chunks := range screenedFields {
			// no byte of the key goes out, also not its start. a tool call goes out only whole
			want := text[:start]
			if name == "arguments" {
				want = ""
			}
			for first := start + 1; first < start+len(key); first++ {
				two := streamOf(chunks([]string{text[:first], text[first:]})...)
				if turn := runScreened(t, key, two); turn.end != contract.EventError || turn.field(name) != want || len(turn.calls) != 0 {
					t.Fatalf("%s: the key split at %d across two deltas was not stopped", name, first-start)
				}
				for second := first + 1; second < start+len(key); second++ {
					three := streamOf(chunks([]string{text[:first], text[first:second], text[second:]})...)
					if turn := runScreened(t, key, three); turn.end != contract.EventError || turn.field(name) != want || len(turn.calls) != 0 {
						t.Fatalf("%s: the key split at %d and %d across three deltas was not stopped", name, first-start, second-start)
					}
				}
			}
		}
	}
}

func TestFormatCharactersInStream(t *testing.T) {
	for _, sep := range "\ufe0f\ufe00\U000e0100\u034f\u3164\u115f\uffa0\u180b\u2065" {
		pieces := []string{screenedKey[:3], string(sep) + screenedKey[3:8], string(sep), screenedKey[8:]}
		for name, chunks := range screenedFields {
			if turn := runScreened(t, screenedKey, streamOf(chunks(pieces)...)); turn.end != contract.EventError || turn.field(name) != "" {
				t.Fatalf("%s released a key split by %U", name, sep)
			}
		}
		s := newKeyScreen(screenedKey)
		text := "a" + string(sep) + "b" + screenedKey[:3]
		if out, ok := s.screen(&s.content, &text); !ok || *out != "a"+string(sep)+"b" {
			t.Fatalf("wrong release boundary at %U", sep)
		}
		if !newKeyScreen(screenedKey).decodedEchoes(fmt.Sprintf("{\"q\":%q}", strings.Join(pieces, ""))) {
			t.Fatalf("missed %U in a JSON string", sep)
		}
	}
	for name, chunks := range screenedFields {
		pieces := []string{screenedKey[:3], "\u200b", "\u2060" + screenedKey[3:8], "\u00ad", screenedKey[8:]}
		if turn := runScreened(t, screenedKey, streamOf(chunks(pieces)...)); turn.end != contract.EventError || turn.field(name) != "" {
			t.Fatalf("%s released a split key", name)
		}
		pieces[4] = "違う👩‍💻" + screenedKey[:3] + "\u200d"
		if turn := runScreened(t, screenedKey, streamOf(chunks(pieces)...)); turn.end != contract.EventDone || turn.field(name) != strings.Join(pieces, "") {
			t.Fatalf("%s changed unrelated output", name)
		}
	}
	s := newKeyScreen(screenedKey)
	if !s.decodedEchoes("{\"q\":\"" + screenedKey[:3] + "\\u200b" + screenedKey[3:] + "\"}") {
		t.Fatal("missed an escaped separator")
	}
	first := screenedKey[:3]
	if out, ok := s.screen(&s.content, &first); !ok || *out != "" {
		t.Fatal("expected a held prefix")
	}
	gap := strings.Repeat("\u200b", contract.MaxStreamEventSize/3)
	if _, ok := s.screen(&s.content, &gap); ok {
		t.Fatal("held an unbounded prefix")
	}
}

func TestHeldTextReachesTheAnswer(t *testing.T) {
	// each text ends with a start of the key, which is held back until the end of the turn
	text := "answer ends with " + screenedKey[:5]
	for name, chunks := range screenedFields {
		for ending, input := range map[string]string{
			"done":            streamOf(chunks([]string{text[:9], text[9:]})...),
			"finish then EOF": strings.Join(chunks([]string{text[:9], text[9:]}), "") + finishChunk,
		} {
			turn := runScreened(t, screenedKey, input)
			if turn.end == contract.EventError || turn.field(name) != text {
				t.Fatalf("%s, %s: the answer was %q", name, ending, turn.field(name))
			}
		}
	}
}

func TestHeldArgumentsStayWithTheirCall(t *testing.T) {
	first, second := "{\"q\":\""+screenedKey[:4], "\"}"
	input := streamOf(argumentsChunk(0, "read_data", first), argumentsChunk(1, "write_data", "{}"), argumentsChunk(0, "", second))
	turn := runScreened(t, screenedKey, input)
	if turn.end != contract.EventDone || len(turn.calls) != 2 ||
		turn.calls[0].name != "read_data" || turn.calls[0].args != first+second || turn.calls[0].index != 0 ||
		turn.calls[1].name != "write_data" || turn.calls[1].args != "{}" || turn.calls[1].index != 1 {
		t.Fatalf("the calls were joined as %+v", turn.calls)
	}
}

// a tool name goes out only with its whole call, so nothing of a key split across name pieces goes out
func TestKeySplitAcrossNamePiecesIsStopped(t *testing.T) {
	for cut := 1; cut < len(screenedKey); cut++ {
		input := streamOf(argumentsChunk(0, "run_"+screenedKey[:cut], ""), argumentsChunk(0, screenedKey[cut:], "{}"))
		if turn := runScreened(t, screenedKey, input); turn.end != contract.EventError || len(turn.calls) != 0 {
			t.Fatalf("cut at %d: the stream went on, or sent %+v", cut, turn.calls)
		}
	}
}

// a server that gives the index of a finished call to the next one: each call goes out with its own index and id
func TestReusedIndexGivesCallsOfTheirOwn(t *testing.T) {
	first, second := "{\"q\":1}", "{\"q\":\""+screenedKey[:3]
	for name, test := range map[string]struct {
		input string
		ids   []string
	}{
		"another id":                       {streamOf(callChunk(0, "a", "read_data", first), callChunk(0, "b", "read_data", second)), []string{"a", "b"}},
		"another name, without an id":      {streamOf(callChunk(0, "a", "read_data", first), callChunk(0, "", "list_data", second)), []string{"a", ""}},
		"the same name after a whole call": {streamOf(callChunk(0, "a", "read_data", first), callChunk(0, "", "read_data", second)), []string{"a", ""}},
	} {
		t.Run(name, func(t *testing.T) {
			turn := runScreened(t, screenedKey, test.input)
			var args []string
			for i, call := range turn.calls {
				args = append(args, call.args)
				// the id of the model server is kept, and a call without one gets one
				if call.index != int64(i) || test.ids[i] != "" && call.id != test.ids[i] || test.ids[i] == "" && !strings.HasPrefix(call.id, "call_") {
					t.Fatalf("call %d went out as %+v", i, call)
				}
			}
			if turn.end != contract.EventDone || !slices.Equal(args, []string{first, second}) {
				t.Fatalf("the calls were joined as %q", args)
			}
		})
	}
}

// example 1 of p3-024: the browser reads only the first choice with index 0, and so does the screen
func TestOnlyTheFirstChoiceGoesOut(t *testing.T) {
	split := streamOf(
		frame(textChoice(0, "content", "sk-s"), textChoice(0, "content", "x")),
		frame(textChoice(0, "content", screenedKey[3:])),
	)
	if turn := runScreened(t, screenedKey, split); turn.end != contract.EventDone || turn.content != "sk-s"+screenedKey[3:] {
		t.Fatalf("the first choice went out as %q", turn.content)
	}
	stopped := streamOf(
		frame(textChoice(0, "content", "sk-fix"), textChoice(0, "content", "zzz"), textChoice(1, "content", "other")),
		frame(textChoice(1, "content", "more"), textChoice(0, "content", screenedKey[6:])),
	)
	if turn := runScreened(t, screenedKey, stopped); turn.end != contract.EventError || turn.content != "" {
		t.Fatalf("the key in the first choice was not stopped, %q went out", turn.content)
	}
}

// example 2 of p3-024, and the same for arguments: a delta that starts a new call is screened as a part of the call
// before it too
func TestKeyAcrossTwoCallsIsStopped(t *testing.T) {
	for name, input := range map[string]string{
		"name around a byte order mark": streamOf(argumentsChunk(0, screenedKey[:8], "\uFEFF"), argumentsChunk(0, screenedKey[8:], "{}")),
		"arguments under another name":  streamOf(argumentsChunk(0, "read_data", screenedKey[:10]), argumentsChunk(0, "list_data", screenedKey[10:])),
	} {
		if turn := runScreened(t, screenedKey, input); turn.end != contract.EventError || len(turn.calls) != 0 {
			t.Fatalf("%s: the stream went on, or sent %+v", name, turn.calls)
		}
	}
}

// example 3 of p3-024: arguments of a call that a later delta can still reach do not go out
func TestArgumentsWaitForTheFinish(t *testing.T) {
	for cut := 1; cut < len(screenedKey); cut++ {
		for name, ending := range map[string]string{"done": streamOf(), "finish": finishChunk} {
			input := argumentsChunk(0, "read_data", "{\"q\":\""+screenedKey[:cut]) + argumentsChunk(1, "g", "{}") +
				argumentsChunk(0, "", screenedKey[cut:]+"\"}") + ending
			if turn := runScreened(t, screenedKey, input); turn.end != contract.EventError || len(turn.calls) != 0 {
				t.Fatalf("cut at %d, %s: the stream went on, or sent %+v", cut, name, turn.calls)
			}
		}
	}
}

// nothing of the choice goes out after its finish_reason, also when the browser would add it to the turn
func TestNothingGoesOutAfterTheFinish(t *testing.T) {
	cut := 6
	after := contentChunk("content", screenedKey) + contentChunk("reasoning_content", "late") +
		argumentsChunk(0, "read_data", "{\"q\":\""+screenedKey+"\"}")
	for name, test := range map[string]struct {
		input, content string
		calls          int
	}{
		"the key after the finish": {streamOf(contentChunk("content", "before "), finishChunk, after), "before ", 0},
		// the start of the key held at the finish is the end of the answer: the rest never joins it
		"the key across the finish": {streamOf(contentChunk("content", "before "+screenedKey[:cut]), finishChunk,
			contentChunk("content", screenedKey[cut:])), "before " + screenedKey[:cut], 0},
		"a call extended after the finish": {streamOf(argumentsChunk(0, "read_data", "{\"q\":\""+screenedKey[:cut]), finishChunk,
			argumentsChunk(0, "", screenedKey[cut:]+"\"}")), "", 1},
	} {
		turn := runScreened(t, screenedKey, test.input)
		if turn.end != contract.EventDone || turn.content != test.content || turn.reasoning != "" || len(turn.calls) != test.calls ||
			test.calls > 0 && turn.calls[0].args != "{\"q\":\""+screenedKey[:cut] {
			t.Fatalf("%s: %s went out with %q and %+v", name, turn.end, turn.content, turn.calls)
		}
	}
}

// JSON.parse in the browser turns escapes in the arguments back into the key
func TestEscapedKeyInArgumentsIsStopped(t *testing.T) {
	key := "sk-fixture/key/0123456789"
	escaped := map[string]string{
		"unicode escape": "\\u0073k-fixture/key/0123456789",
		"escaped slash":  "sk-fixture\\/key\\/0123456789",
		"every byte":     "",
	}
	for _, char := range key {
		escaped["every byte"] += fmt.Sprintf("\\u%04x", char)
	}
	for name, text := range escaped {
		for shape, arguments := range map[string]string{
			"object": "{\"q\":\"" + text + "\"}",
			"key":    "{\"" + text + "\":1}",
			// deeper than the Go parser reads
			"nested": strings.Repeat("[", 10001) + "\"" + text + "\"" + strings.Repeat("]", 10001),
		} {
			var value map[string]any
			if shape == "object" && (json.Unmarshal([]byte(arguments), &value) != nil || value["q"] != key) {
				t.Fatalf("%s: the arguments %s do not decode to the key", name, arguments)
			}
			for cut := 1; cut < len(arguments); cut += max(1, len(arguments)/200) {
				input := streamOf(argumentsChunk(0, "read_data", arguments[:cut]), argumentsChunk(0, "", arguments[cut:]))
				if turn := runScreened(t, key, input); turn.end != contract.EventError || len(turn.calls) != 0 {
					t.Fatalf("%s in %s, cut at %d: the stream went on, or sent %+v", name, shape, cut, turn.calls)
				}
			}
		}
	}
}

func TestHeldToolCallsAreBounded(t *testing.T) {
	piece := strings.Repeat("x", contract.MaxStreamEventSize/3)
	var empty strings.Builder
	for index := range maxHeldCalls + 1 {
		empty.WriteString(frame(map[string]any{"index": 0, "delta": map[string]any{"tool_calls": []any{map[string]any{"index": index}}}}))
	}
	var small, name strings.Builder
	for range contract.MaxStreamEventSize/2048 + 1 {
		small.WriteString(argumentsChunk(0, "", strings.Repeat("x", 2048)))
	}
	// a piece that is not the whole name so far is its next part
	for i := range maxToolNameLength/2 + 1 {
		name.WriteString(argumentsChunk(0, []string{"ab", "cd"}[i%2], ""))
	}
	for name, input := range map[string]string{
		"arguments":       streamOf(argumentsChunk(0, "read_data", piece), argumentsChunk(0, "", piece), argumentsChunk(0, "", piece), argumentsChunk(0, "", piece)),
		"small arguments": streamOf(argumentsChunk(0, "read_data", ""), small.String()),
		"a long name":     streamOf(name.String()),
		"ids":             streamOf(callChunk(0, piece, "", ""), callChunk(1, piece+"y", "", ""), callChunk(2, piece+"z", "", ""), callChunk(3, piece+"w", "", "")),
		"empty calls":     streamOf(empty.String()),
	} {
		recorder := httptest.NewRecorder()
		(&modelEndpoint{key: screenedKey}).streamChat(t.Context(), recorder, contract.NewStreamDecoder(strings.NewReader(input)).Next)
		decoder := contract.NewStreamDecoder(recorder.Body)
		var last contract.StreamEvent
		for event, err := decoder.Next(); err == nil; event, err = decoder.Next() {
			last = event
		}
		if last.Type != contract.EventError || last.Error.Code != contract.CodePayloadTooLarge ||
			last.Error.Message != "The tool calls of the model exceeded the size limit." {
			t.Fatalf("%s: the stream ended with %+v", name, last)
		}
	}
}

func TestSmallArgumentPiecesPass(t *testing.T) {
	var input strings.Builder
	input.WriteString(argumentsChunk(0, "read_data", `{"a":"`))
	for range 20_000 {
		input.WriteString(argumentsChunk(0, "", "abcd"))
	}
	input.WriteString(argumentsChunk(0, "", `"}`))
	turn := runScreened(t, screenedKey, streamOf(input.String()))
	want := `{"a":"` + strings.Repeat("abcd", 20_000) + `"}`
	if turn.end == contract.EventError || len(turn.calls) != 1 || turn.calls[0].args != want {
		t.Fatalf("the stream ended with %v and %d calls", turn.end, len(turn.calls))
	}
}

// the arguments are copied a bounded number of times however they are split, also when every piece ends a JSON object
// and brings the name again, which makes the screen ask whether the arguments are complete
func TestArgumentPiecesAreNotCopiedAgain(t *testing.T) {
	const pieces = 6_000
	piece := `,{"k":"` + strings.Repeat("x", 64-10) + `"}`
	chunks := make([]*contract.ChatChunk, 0, pieces+2)
	add := func(text string) {
		index := int64(0)
		chunks = append(chunks, &contract.ChatChunk{Choices: contract.List[contract.ChatChoice]{{Delta: contract.ChatDelta{
			ToolCalls: []contract.ToolCallDelta{{Index: &index, Function: &contract.FunctionDelta{Name: "read_data", Arguments: &text}}},
		}}}})
	}
	add(`{"a":[{}`)
	for range pieces {
		add(piece)
	}
	add(`]}`)
	screen := newKeyScreen(screenedKey)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	for _, chunk := range chunks {
		if _, problem := screen.pass(chunk); problem != nil {
			t.Fatalf("the screen ended the stream: %+v", problem)
		}
	}
	calls, problem := screen.rest()
	runtime.ReadMemStats(&after)
	if problem != nil || len(calls) != 1 {
		t.Fatalf("the screen gave %d calls and %+v", len(calls), problem)
	}
	arguments := *calls[0].Choices[0].Delta.ToolCalls[0].Function.Arguments
	if err := json.Unmarshal([]byte(arguments), new(map[string]any)); err != nil || len(arguments) != len(piece)*pieces+10 {
		t.Fatalf("the arguments came out as %d bytes: %v", len(arguments), err)
	}
	// a copy of all arguments on each piece allocates about pieces/2 = 3,000 times their size
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > uint64(128*len(arguments)) {
		t.Fatalf("the screen allocated %d bytes for %d bytes of arguments", allocated, len(arguments))
	}
}

func TestUnscreenedKeyPassesTheStream(t *testing.T) {
	input := streamOf(contentChunk("content", "short sk"), contentChunk("content", "-x"))
	for _, key := range []string{"", "sk-short"} {
		if turn := runScreened(t, key, input); turn.content != "short sk-x" || turn.frames != 3 {
			t.Fatalf("a key of %d bytes changed the stream", len(key))
		}
	}
}

// flushSignal tells each flush of the plugin with the bytes written so far.
type flushSignal struct {
	*httptest.ResponseRecorder
	flushed chan string
}

func (f flushSignal) Flush() {
	f.ResponseRecorder.Flush()
	f.flushed <- f.Body.String()
}

func TestScreenedStreamFlushesEachChunk(t *testing.T) {
	pieces := []string{"one ", "two s", "k three", " four"}
	// the end "s" could start the key, so only that byte waits for the next chunk
	want := []string{"one ", "two ", "sk three", " four"}
	upstream, write := io.Pipe()
	out := flushSignal{httptest.NewRecorder(), make(chan string)}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		(&modelEndpoint{key: screenedKey}).streamChat(ctx, out, contract.NewStreamDecoder(upstream).Next)
	}()
	sent := 0
	for i, piece := range pieces {
		// the next chunk goes upstream only after the frame of this one reached the browser
		if _, err := io.WriteString(write, contentChunk("content", piece)); err != nil {
			t.Fatal(err)
		}
		select {
		case body := <-out.flushed:
			turn := joinStream(t, []byte(body[sent:]))
			sent = len(body)
			if turn.frames != 1 || turn.content != want[i] {
				t.Fatalf("chunk %d went out as %d frames with %q", i, turn.frames, turn.content)
			}
		case <-ctx.Done():
			t.Fatalf("chunk %d did not go out before the next one came", i)
		}
	}
	write.Close()
	select {
	case <-out.flushed:
	case <-ctx.Done():
		t.Fatal("the end of the stream did not go out")
	}
	<-finished
}
