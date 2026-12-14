package plugin

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func detailsChunk(details string) string {
	return frame(map[string]any{"delta": map[string]any{"reasoning_details": json.RawMessage(details)}})
}

func TestOpenRouterToolLoop(t *testing.T) {
	first := `{"type":"reasoning.text","text":"Checking","id":null,"index":0,"signature":null,"format":"anthropic-claude-v1"}`
	last := `{"type":"reasoning.text","text":" now","signature":"signed","index":0},{"type":"reasoning.encrypted","data":"opaque","index":1}`
	want := `[{"type":"reasoning.text","text":"Checking now","id":null,"index":0,"signature":"signed","format":"anthropic-claude-v1"},{"type":"reasoning.encrypted","data":"opaque","index":1}]`
	stream := streamOf(detailsChunk("["+first+"]"), detailsChunk("["+last+"]"), callChunk(0, "a", "find", "{}"), finishChunk)
	fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, _ []byte) { eventStream(w, stream) })
	pointProvider(t, "openrouter", fake.server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"openrouter": {Enabled: true, DefaultModel: modelID},
	}}, map[string]string{providerCredentialField + "openrouter": credentialFor(t, fake.server.URL, providerKey)})
	code, output := call(t, app, http.MethodPost, "v1/chat", []byte(chatInput))
	if code != http.StatusOK {
		t.Fatalf("first chat returned %d", code)
	}
	state := providerStateOf(t, output)
	turn := readTurn(t, output)
	if state == "" || !turn.done || len(turn.calls) != 1 || turn.reasoning != "" || bytes.Contains(output, []byte("reasoning_details")) {
		t.Fatal("expected opaque state and one call")
	}
	result := "found"
	var request contract.ChatRequest
	if err := json.Unmarshal([]byte(chatInput), &request); err != nil {
		t.Fatal(err)
	}
	request.Messages = append(request.Messages,
		contract.ChatMessage{Role: contract.RoleAssistant, ProviderState: state, ToolCalls: []contract.ToolCall{
			{ID: "a", Type: "function", Function: contract.FunctionCall{Name: "find", Arguments: "{}"}},
		}},
		contract.ChatMessage{Role: contract.RoleTool, ToolCallID: "a", Content: &result})
	if code, _ := call(t, app, http.MethodPost, "v1/chat", jsonBytes(t, request)); code != http.StatusOK {
		t.Fatalf("tool result returned %d", code)
	}
	_, chats := fake.seen()
	var sent struct {
		Messages []struct {
			Details json.RawMessage `json:"reasoning_details"`
		} `json:"messages"`
	}
	if len(chats) != 2 || json.Unmarshal(chats[1], &sent) != nil || len(sent.Messages) != 3 ||
		bytes.Contains(chats[1], []byte("providerState")) || !sameJSON(sent.Messages[1].Details, json.RawMessage(want)) ||
		sent.Messages[0].Details != nil || sent.Messages[2].Details != nil {
		t.Fatal("expected the complete ordered sequence on the assistant message alone")
	}
	hash := stateContext(request)
	for _, changed := range []string{
		strings.Replace(state, "openrouter", "openai", 1),
		strings.Replace(state, modelID, "different", 1),
		strings.Replace(state, hash, "stale", 1),
		strings.Replace(state, "reasoning.text", "tool_use", 1),
		strings.Replace(state, `"text":`, `"text":"extra","text":`, 1),
		strings.Replace(state, "signed", strings.Repeat("x", contract.MaxProviderStateSize), 1),
	} {
		if replayOpenRouter(changed, modelID, hash) != nil {
			t.Fatal("replayed invalid state")
		}
	}
}

func TestOpenRouterSignatureEndsText(t *testing.T) {
	blocks := []json.RawMessage{
		json.RawMessage(`{"type":"reasoning.text","index":0,"text":"first","signature":null}`),
		json.RawMessage(`{"type":"reasoning.text","index":0,"signature":"SIG1"}`),
		json.RawMessage(`{"type":"reasoning.text","index":0,"text":"second block"}`),
	}
	second := blocks[2]
	got := joinedDetails(blocks, newKeyScreen(screenedKey))
	first := json.RawMessage(`{"type":"reasoning.text","index":0,"text":"first","signature":"SIG1"}`)
	if len(got) != 2 || !sameJSON(got[0], first) || !sameJSON(got[1], second) {
		t.Fatal("a signature must close the preceding text block")
	}
}

func TestOpenRouterRepeatedSignature(t *testing.T) {
	blocks := []json.RawMessage{
		json.RawMessage(`{"type":"reasoning.text","index":0,"text":"a","signature":"S"}`),
		json.RawMessage(`{"type":"reasoning.text","index":0,"text":"b","signature":"S"}`),
		json.RawMessage(`{"type":"reasoning.text","index":0,"signature":"S"}`),
		json.RawMessage(`{"type":"reasoning.text","index":0,"text":"c","signature":null}`),
	}
	last := blocks[3]
	got := joinedDetails(blocks, newKeyScreen(screenedKey))
	first := json.RawMessage(`{"type":"reasoning.text","index":0,"text":"ab","signature":"S"}`)
	if len(got) != 2 || !sameJSON(got[0], first) || !sameJSON(got[1], last) {
		t.Fatal("only an identical repeated signature can continue a signed block")
	}
}

func TestOpenRouterEncryptedBlocksStaySeparate(t *testing.T) {
	first := json.RawMessage(`{"type":"reasoning.encrypted","index":0,"data":"AAA"}`)
	second := json.RawMessage(`{"type":"reasoning.encrypted","index":0,"data":"BBB"}`)
	got := joinedDetails([]json.RawMessage{first, second}, newKeyScreen(screenedKey))
	if len(got) != 2 || !sameJSON(got[0], first) || !sameJSON(got[1], second) {
		t.Fatal("encrypted blocks sharing an index must retain their payloads")
	}
}

func TestOpenRouterDetailOrder(t *testing.T) {
	blocks := []json.RawMessage{
		json.RawMessage(`{"type":"reasoning.summary","index":0,"summary":"a"}`),
		json.RawMessage(`{"type":"reasoning.summary","index":0,"summary":"b"}`),
		json.RawMessage(`{"type":"reasoning.encrypted","index":1,"data":"c"}`),
		json.RawMessage(`{"type":"reasoning.summary","index":0,"summary":"d","id":"first"}`),
		json.RawMessage(`{"type":"reasoning.summary","index":0,"summary":"e","id":"second"}`),
	}
	got := joinedDetails(blocks, newKeyScreen(screenedKey))
	if len(got) != 4 || !sameJSON(got[0], json.RawMessage(`{"type":"reasoning.summary","index":0,"summary":"ab"}`)) {
		t.Fatal("expected only the adjacent compatible summaries to join")
	}
	for i, name := range []string{"c", "d", "e"} {
		if !strings.Contains(string(got[i+1]), `"`+name+`"`) {
			t.Fatal("changed the order of the blocks")
		}
	}
}

func TestOpenRouterDropsUnusableSequences(t *testing.T) {
	spec, ok := catalogSpec("openrouter")
	if !ok {
		t.Fatal("OpenRouter missing from catalog")
	}
	part := detailsChunk(`[{"type":"reasoning.summary","summary":"first"}]`)
	tool := callChunk(0, "a", "find", "{}")
	first := detailsChunk(`[{"type":"reasoning.text","text":"` + screenedKey[:6] + `","index":0}]`)
	second := detailsChunk(`[{"type":"reasoning.text","text":"` + screenedKey[6:] + `","index":0}]`)
	summary := detailsChunk(`[{"type":"reasoning.summary","summary":"\ufe0f` + screenedKey[6:] + `"}]`)
	escaped := detailsChunk(`[{"type":"reasoning.text","text":"\"\\u0073` + screenedKey[1:6] + `"}]`)
	data := detailsChunk(`[{"type":"reasoning.encrypted","data":"` + screenedKey[6:] + `\""}]`)
	large := detailsChunk(`[{"type":"reasoning.text","text":"` + strings.Repeat("x", contract.MaxProviderStateSize/2) + `"}]`)
	for name, chunks := range map[string]string{
		"split":         first + second + tool,
		"mixed":         first + summary + tool,
		"escaped":       escaped + data + tool,
		"duplicate":     detailsChunk(`[{"type":"reasoning.text","text":"a","text":"b"}]`) + tool,
		"missing calls": part + textChunk,
		"bad block":     part + detailsChunk(`[{"type":"reasoning.text","text":{}}]`) + part + tool,
		"too large":     large + large + tool,
		"echo":          part + detailsChunk(`[{"type":"reasoning.text","text":"`+screenedKey[:3]+`\u200b`+screenedKey[3:]+`"}]`) + tool,
	} {
		m := modelEndpoint{spec: spec, key: screenedKey}
		w := httptest.NewRecorder()
		m.streamChat(t.Context(), w, m.chatStream(strings.NewReader(streamOf(chunks, finishChunk)), contract.ChatRequest{Model: modelID}))
		if providerStateOf(t, w.Body.Bytes()) != "" || !readTurn(t, w.Body.Bytes()).done {
			t.Fatalf("%s: expected a completed turn without state", name)
		}
	}
}
