package plugin

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// OpenRouter requires the ordered reasoning blocks of the assistant message alongside the tool results.
// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#preserving-reasoning
func openRouterStream(decoder *contract.StreamDecoder, request contract.ChatRequest, screen *keyScreen) func() (contract.StreamEvent, error) {
	state := providerState{Provider: "openrouter", Model: request.Model, Context: stateContext(request)}
	remaining := contract.MaxProviderStateSize
	var tools, finished, done bool
	return func() (contract.StreamEvent, error) {
		if done {
			return contract.StreamEvent{Type: contract.EventDone}, nil
		}
		event, err := decoder.Next()
		if event.Type == contract.EventChunk && !finished && remaining >= 0 {
			// Match the choice and finish boundary used by keyScreen.
			for _, choice := range event.Chunk.Choices {
				if choice.Index != 0 {
					continue
				}
				finished = choice.FinishReason != nil
				tools = tools || len(choice.Delta.ToolCalls) > 0
				raw := choice.Delta.ReasoningDetails
				if len(raw) != 0 && string(raw) != "null" {
					var blocks []json.RawMessage
					remaining -= len(raw)
					if remaining < 0 || json.Unmarshal(raw, &blocks) != nil {
						// Losing even one block invalidates the entire sequence.
						state.Content = nil
						remaining = -1
					} else {
						state.Content = append(state.Content, blocks...)
					}
				}
				break
			}
		}
		if tools && len(state.Content) > 0 && (event.Type == contract.EventDone || (err == io.EOF && finished)) {
			state.Content = joinedDetails(state.Content, screen)
			if len(state.Content) == 0 {
				return event, err
			}
			if data, err := json.Marshal(state); err == nil && len(data) <= contract.MaxProviderStateSize {
				done = true
				return contract.StreamEvent{Type: contract.EventState, ProviderState: string(data)}, nil
			}
		}
		return event, err
	}
}

func replayOpenRouter(raw, model, contextHash string) []json.RawMessage {
	var state providerState
	if len(raw) > contract.MaxProviderStateSize || !readStrict(json.RawMessage(raw), &state) ||
		state.Provider != "openrouter" || state.Model != model || state.Context != contextHash {
		return nil
	}
	for _, block := range state.Content {
		if fields, _, _ := readDetail(block); fields == nil {
			return nil
		}
	}
	return state.Content
}

// Each block has one payload kind. Keep optional nulls and reject duplicate or unfamiliar fields.
func readDetail(block json.RawMessage) (map[string]json.RawMessage, string, string) {
	fields := strictObject(block)
	var kind string
	if json.Unmarshal(fields["type"], &kind) != nil {
		return nil, "", ""
	}
	payload := map[string]string{"reasoning.text": "text", "reasoning.summary": "summary", "reasoning.encrypted": "data"}[kind]
	if payload == "" {
		return nil, "", ""
	}
	for key, value := range fields {
		if key == "index" {
			var index uint64
			if string(value) == "null" || json.Unmarshal(value, &index) != nil {
				return nil, "", ""
			}
			continue
		}
		if key != "type" && key != "id" && key != "format" && key != payload && !(key == "signature" && payload == "text") {
			return nil, "", ""
		}
		if value[0] != '"' && string(value) != "null" {
			return nil, "", ""
		}
	}
	var text string
	if json.Unmarshal(fields[payload], &text) != nil || string(fields[payload]) == "null" {
		// A signature can arrive on its own at the end of a text block.
		if payload != "text" || len(fields["signature"]) == 0 || fields["signature"][0] != '"' {
			return nil, "", ""
		}
	}
	return fields, payload, text
}

// Join only adjacent deltas of the same indexed block. Screen across boundaries even when we cannot merge them.
func joinedDetails(blocks []json.RawMessage, screen *keyScreen) []json.RawMessage {
	var joined strings.Builder
	var current map[string]json.RawMessage
	var payload string
	start := 0
	out := blocks[:0]
	flush := func() bool {
		if current == nil {
			return true
		}
		if joined.Len() > start {
			value, err := json.Marshal(joined.String()[start:])
			if err != nil {
				return false
			}
			current[payload] = value
		}
		block, err := json.Marshal(current)
		if err != nil {
			return false
		}
		out = append(out, block)
		return true
	}
	for _, block := range blocks {
		fields, name, text := readDetail(block)
		if fields == nil {
			return nil
		}
		if name != payload || name == "data" || !mergeDetailMetadata(current, fields) {
			if !flush() {
				return nil
			}
			current, payload, start = fields, name, joined.Len()
		}
		joined.WriteString(text)
	}
	if screen.echoes(joined.String()) || screen.decodedEchoes(joined.String()) || !flush() {
		return nil
	}
	return out
}

func mergeDetailMetadata(current, next map[string]json.RawMessage) bool {
	// A signature closes the block unless the next piece repeats it.
	if signature := current["signature"]; signature != nil && string(signature) != "null" && !bytes.Equal(signature, next["signature"]) {
		return false
	}
	if current["index"] == nil || string(current["index"]) != string(next["index"]) {
		return false
	}
	keys := [...]string{"id", "format", "signature"}
	for _, key := range keys {
		a, b := current[key], next[key]
		if a != nil && b != nil && string(a) != "null" && string(b) != "null" && !bytes.Equal(a, b) {
			return false
		}
	}
	for _, key := range keys {
		if value := next[key]; value != nil && (current[key] == nil || string(current[key]) == "null") {
			current[key] = value
		}
	}
	return true
}
