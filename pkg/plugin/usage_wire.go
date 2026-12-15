package plugin

import (
	"bytes"
	"encoding/json"
	"math/big"
	"regexp"
	"strconv"
	"strings"
)

type usageCounts struct {
	input, read, write, output, reasoning, micro *int64
	cost                                         *string
}

type usageObject map[string]json.RawMessage

var usageKey = regexp.MustCompile(`^(prompt_tokens|completion_tokens|input_tokens|output_tokens|total_tokens|cached_tokens|cache_write_tokens|cache_write_tokens_details|ttl_30m_tokens|ttl_12h_tokens|reasoning_tokens|audio_tokens|accepted_prediction_tokens|rejected_prediction_tokens|cache_read_input_tokens|cache_creation_input_tokens|ephemeral_5m_input_tokens|ephemeral_1h_input_tokens|web_search_requests|web_fetch_requests|cost|upstream_inference_cost|upstream_inference_prompt_cost|upstream_inference_completions_cost|prompt_tokens_details|completion_tokens_details|input_tokens_details|output_tokens_details|cost_details|server_tool_use|cache_creation)$`)

// keep only fixed billing labels and counters. an unfamiliar modifier must
// survive as unknown without persisting arbitrary provider text.
func usageModifier(key string, raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) == nil {
		switch key {
		case "service_tier":
			switch value {
			case "standard", "default", "batch", "priority", "flex":
				return value
			}
		case "inference_geo":
			if value == "global" || value == "us" {
				return value
			}
		case "speed":
			if value == "standard" || value == "fast" {
				return value
			}
		}
	}
	return "unknown"
}

func (o usageObject) counters(depth int) map[string]any {
	result := make(map[string]any)
	for key, raw := range o {
		if depth == 0 && (key == "service_tier" || key == "inference_geo" || key == "speed") {
			result[key] = usageModifier(key, raw)
			continue
		}
		if !usageKey.MatchString(key) {
			continue
		}
		if depth < 4 && len(raw) > 0 && raw[0] == '{' {
			result[key] = o.nested(key).counters(depth + 1)
		} else {
			result[key] = o.number(key)
		}
	}
	return result
}

func safeUsage(d *json.Decoder, depth int) bool {
	if depth > 4 {
		return false
	}
	tok, err := d.Token()
	if err != nil {
		return false
	}
	if _, ok := tok.(json.Number); ok || tok == nil {
		return true
	}
	if tok != json.Delim('{') {
		return false
	}
	for d.More() {
		k, err := d.Token()
		key, ok := k.(string)
		if err != nil || !ok || !usageKey.MatchString(key) || !safeUsage(d, depth+1) {
			return false
		}
	}
	end, err := d.Token()
	return err == nil && end == json.Delim('}')
}

func (a *usageAttempt) evidence(raw json.RawMessage, obj usageObject) {
	if a.unsafe {
		return
	}
	var valid bool
	if a.wire == wireMessages || a.wire == wireResponses || a.provider == "openai" {
		var err error
		raw, err = json.Marshal(obj.counters(0))
		valid = err == nil
	} else if len(raw) <= 16384 {
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		valid = safeUsage(d, 0)
	}
	if !valid || len(a.raw)+len(raw)+2 > 16384 {
		a.unsafe = true
		a.raw = ""
		return
	}
	if a.raw == "" {
		a.raw = "[" + string(raw) + "]"
	} else {
		a.raw = strings.TrimSuffix(a.raw, "]") + "," + string(raw) + "]"
	}
}

func (o usageObject) number(key string) *int64 {
	const maxUsageCount = 1_000_000_000 // leave room for sums of many requests per hour
	v, err := strconv.ParseInt(string(o[key]), 10, 64)
	if err != nil || v < 0 || v > maxUsageCount {
		return nil
	}
	return &v
}

func (o usageObject) optionalCount(key string) *int64 {
	if _, ok := o[key]; !ok {
		return new(int64)
	}
	return o.number(key)
}

func (o usageObject) nested(key string) usageObject {
	var obj usageObject
	if raw := o[key]; len(raw) == 0 || string(raw) == "null" {
		return usageObject{}
	}
	if json.Unmarshal(o[key], &obj) != nil {
		return nil
	}
	return obj
}

func (a *usageAttempt) normalize(o usageObject) {
	var c usageCounts
	input, output := "prompt_tokens", "completion_tokens"
	if a.wire != wireCompletions {
		input, output = "input_tokens", "output_tokens"
	}
	c.output = o.number(output)
	if a.wire == wireMessages {
		c.input = o.number(input)
		if c.input != nil {
			c.read = o.optionalCount("cache_read_input_tokens")
			c.write = o.optionalCount("cache_creation_input_tokens")
		}
	} else {
		if details := o.nested(input + "_details"); details != nil {
			total := o.number(input)
			read, write := details.optionalCount("cached_tokens"), details.optionalCount("cache_write_tokens")
			if total != nil && read != nil && write != nil && *read <= *total && *write <= *total-*read {
				*total -= *read + *write
				c.input, c.read, c.write = total, read, write
			}
		}
		if r := o.nested(output + "_details").number("reasoning_tokens"); r != nil && c.output != nil && *r <= *c.output {
			c.reasoning = r
		}
	}
	if a.provider == "openrouter" {
		cost := string(o["cost"])
		// Bound decimal exponent work before constructing an exact rational.
		if len(cost) > 0 && len(cost) <= 64 && !strings.HasPrefix(cost, "-") {
			_, exp, has := strings.Cut(strings.ToLower(cost), "e")
			n, err := strconv.Atoi(exp)
			if !has || err == nil && n >= -100 && n <= 100 {
				if amount, ok := new(big.Rat).SetString(cost); ok && amount.Sign() >= 0 {
					c.cost = &cost
					amount.Mul(amount, big.NewRat(1_000_000, 1))
					if amount.Cmp(big.NewRat(1_000_000_000_000, 1)) <= 0 {
						amount.Add(amount, big.NewRat(1, 2))
						v := new(big.Int).Quo(amount.Num(), amount.Denom()).Int64()
						c.micro = &v
					}
				}
			}
		}
	}
	a.counts = c
}

type usageEnvelope struct {
	Model       string          `json:"model"`
	Usage       json.RawMessage `json:"usage"`
	ServiceTier json.RawMessage `json:"service_tier"`
}

// Observe the original SSE data before any wire adapter reduces it to
// browser-facing totals. Messages deltas replace only the fields they carry.
func (a *usageAttempt) observe(data []byte) {
	if len(data) == 0 || data[0] == '[' {
		return
	}
	var frame struct {
		usageEnvelope
		RemoteHost string          `json:"remote_host"`
		Type       string          `json:"type"`
		Response   usageEnvelope   `json:"response"`
		Message    json.RawMessage `json:"message"`
	}
	if json.Unmarshal(data, &frame) != nil {
		return
	}
	envelope := frame.usageEnvelope
	if a.provider == "ollama-local" && (strings.TrimSpace(frame.RemoteHost) != "" || ollamaCloudModel(envelope.Model)) {
		a.remoteOllama = true
	}
	switch a.wire {
	case wireMessages:
		if frame.Type == "message_start" && json.Unmarshal(frame.Message, &envelope) != nil {
			return
		}
	case wireResponses:
		envelope = frame.Response
		switch frame.Type {
		case "response.incomplete":
			a.incomplete = true
			a.status = "incomplete"
		case "response.failed":
			a.status = "error"
			a.terminal = true
		}
	}
	if validUsageModel(envelope.Model) {
		a.reported = envelope.Model
	}
	raw := envelope.Usage
	if len(raw) == 0 || raw[0] != '{' {
		return
	}
	var obj usageObject
	if json.Unmarshal(raw, &obj) != nil {
		return
	}
	if a.provider == "openai" && len(envelope.ServiceTier) > 0 {
		obj["service_tier"] = envelope.ServiceTier
	}
	a.evidence(raw, obj)
	if a.wire == wireMessages {
		if a.cumulative == nil {
			a.cumulative = usageObject{}
		}
		for _, key := range []string{"input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"} {
			if v, ok := obj[key]; ok {
				if len(v) > 20 {
					v = nil
				}
				a.cumulative[key] = v
			}
		}
		obj = a.cumulative
	}
	a.normalize(obj)
}

func validUsageModel(model string) bool {
	return len(model) > 0 && len(model) <= 512 && !strings.ContainsAny(model, "\x00\r\n\t ") && !strings.Contains(model, "://")
}
