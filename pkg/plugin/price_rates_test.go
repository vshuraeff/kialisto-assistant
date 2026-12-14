package plugin

import (
	"math"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func TestUsageTokenBilling(t *testing.T) {
	prices := parseUsagePricesForTest(t, `{"data":[
		{"id":"vendor/free","pricing":{"prompt":"0","completion":"0"}},
		{"id":"vendor/paid","pricing":{"prompt":"0.000001","completion":"0.000002"}},
		{"id":"vendor/request-fee","pricing":{"prompt":"0","completion":"0","request":"0.01"}}
	]}`)
	prices.overrides = map[priceKey]priceOverride{
		{"openai", "override"}: {rates: priceRates{Input: "0.000", Output: "0", CacheRead: "00", CacheWrite: "0"}},
	}
	for _, tt := range []struct {
		name, provider, requested, reported, source string
		microUSD                                    int64
		free                                        bool
	}{
		{name: "local", provider: "ollama-local", source: "local", free: true},
		{name: "plan", provider: "ollama-cloud", free: true},
		{name: "remote alias", provider: "ollama-local", source: "plan", free: true},
		{name: "free request", provider: "openrouter", requested: "vendor/model:free", reported: "vendor/model", free: true},
		{name: "free route", provider: "openrouter", reported: "vendor/model:free", source: "reported-zero", free: true},
		{name: "paid free route", provider: "openrouter", reported: "vendor/model:free", microUSD: 1},
		{name: "sub-micro charge", provider: "openrouter", reported: "vendor/model:free", source: "reported-positive"},
		{name: "admin zero", provider: "openai", requested: "override", free: true},
		{name: "catalog zero", provider: "openrouter", reported: "vendor/free", source: "reported-zero", free: true},
		{name: "catalog paid", provider: "openrouter", reported: "vendor/paid"},
		{name: "request fee", provider: "openrouter", reported: "vendor/request-fee"},
		{name: "unknown price", provider: "openai", requested: "unlisted"},
		{name: "reported zero alone", provider: "openrouter", requested: "unlisted", source: "reported-zero"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			model := usageModel{Provider: tt.provider, Requested: tt.requested, Reported: tt.reported}
			if got := prices.freeTokens(model, tt.source, tt.microUSD, 0, usagePriceQuote{}); got != tt.free {
				t.Errorf("free = %t, want %t", got, tt.free)
			}
		})
	}
}

func TestOllamaBilling(t *testing.T) {
	for _, tt := range []struct {
		provider, endpoint, requested, reported, stored, want string
	}{
		{"ollama-local", "http://localhost:11434/v1", "llama:latest", "", "none", "local"},
		{"ollama-local", "http://private:11434", "cloudy", "not-cloud-v2", "", "local"},
		{"ollama-local", "https://ollama.com.example.org", "x", "", "", "local"},
		{"ollama-local", "http://localhost:11434", "glm-5.3-flash:cloud", "glm-5.3-flash", "none", "plan"},
		{"ollama-local", "", "llama-CLOUD", "", "", "plan"},
		{"ollama-local", "", "alias", "llama:cloud", "none", "plan"},
		{"ollama-local", "https://OLLAMA.COM.:443/v1", "alias", "", "none", "plan"},
		{"ollama-local", "https://api.ollama.com", "alias", "", "", "plan"},
		{"ollama-local", "https://ollama.com", "alias", "", "local", "local"},
		{"ollama-local", "http://localhost:11434", "alias", "", "plan", "plan"},
		{"ollama-cloud", "", "openai/gpt-6.2-sol", "", "", "plan"},
		{"custom", "", "llama:cloud", "", "", "none"},
	} {
		u, err := url.Parse(tt.endpoint)
		if err != nil {
			t.Fatal(err)
		}
		prices := fixtureUsagePrices(t)
		prices.ollamaCloudHost = ollamaCloudHost(u)
		q := prices.quote(usagePriceInput{Provider: tt.provider, Requested: tt.requested, Reported: tt.reported, Billing: tt.stored})
		if q.Source != tt.want || (q.MicroUSD != nil) != (tt.want == "local") || q.MicroUSD != nil && *q.MicroUSD != 0 || tt.want == "plan" && q.Rates != nil {
			t.Errorf("%+v got %+v", tt, q)
		}
	}
}

func TestUsagePriceCatalogMapping(t *testing.T) {
	prices := fixtureUsagePrices(t)
	for _, tt := range []struct {
		provider, model, wantID, wantInput string
		tiered                             bool
	}{
		{"openai", "gpt-6.2-sol", "openai/gpt-6.2-sol", "2", true},
		{"openai", "openai/gpt-6.2-sol", "openai/gpt-6.2-sol", "2", true},
		{"openai", "gpt-6.2-sol-20261117", "openai/gpt-6.2-sol", "2", true},
		{"openai", "gpt-6.2-sol-2026-11-17", "openai/gpt-6.2-sol", "2", true},
		{"anthropic", "claude-opus-5-5", "anthropic/claude-opus-5.5", "4", false},
		{"anthropic", "claude-sonnet-4-5-20250929", "anthropic/claude-sonnet-4.5", "3", false},
		{"anthropic", "claude-4.5-sonnet-20250929", "anthropic/claude-sonnet-4.5", "3", false},
		{"openrouter", "openai/gpt-6.2-sol", "openai/gpt-6.2-sol", "2", true},
		{"openrouter", "openai/gpt-6.2-sol-20261117", "", "", false},
		{"openrouter", "openai/gpt-6.2-sol:batch", "", "", false},
		{"openai", "gpt-6.2-sol:batch", "", "", false},
		{"openai", "anthropic/claude-opus-5.5", "", "", false},
		{"openai", "claude-opus-5-5", "", "", false},
		{"custom", "openai/gpt-6.2-sol", "", "", false},
	} {
		t.Run(tt.provider+"/"+tt.model, func(t *testing.T) {
			quote, tiered := prices.basePrice(tt.provider, tt.model, false)
			if quote.CatalogID != tt.wantID || tiered != tt.tiered || quote.MicroUSD != nil {
				t.Fatalf("card = %+v, tiered = %t", quote, tiered)
			}
			if tt.wantID == "" {
				if quote.Source != "none" || quote.Rates != nil {
					t.Fatalf("unexpected rates for no match %+v", quote)
				}
			} else if quote.Source != "catalog" || quote.Rates == nil || quote.Rates.Input != tt.wantInput {
				t.Fatalf("unexpected matched rates %+v", quote)
			}
		})
	}
}

func TestUsagePriceCatalogRejectsOnlyUnusableFeed(t *testing.T) {
	prices := parseUsagePricesForTest(t, `{"data":[
		{"id":"openrouter/auto","pricing":{"prompt":"-1","completion":"-1"}},
		{"id":"openai/unsupported","pricing":{"prompt":42,"completion":"0"}},
		{"id":"openai/bad-rates","canonical_slug":"openai/ambiguous","pricing":{"prompt":"1e-100000","completion":"0"}},
		{"id":"openai/first","canonical_slug":"openai/ambiguous","pricing":{"prompt":"0.0000002500","completion":"0"}},
		{"id":"openai/second","canonical_slug":"openai/ambiguous","pricing":{"prompt":"2.500E-7","completion":"0"}},
		{"id":"anthropic/claude-4-5","pricing":{"prompt":"0","completion":"0"}},
		{"id":"anthropic/claude-4.5","pricing":{"prompt":"0","completion":"0"}},
		{"id":"openai/duplicate","pricing":{"prompt":"0","completion":"0"}},
		{"id":"openai/duplicate","pricing":{"prompt":"0","completion":"0"}}
	]}`)
	for _, tt := range []struct{ provider, model string }{
		{"openai", "ambiguous"}, {"openai", "duplicate"}, {"openai", "unsupported"},
		{"anthropic", "claude-4-5-2025-09-29"}, {"openrouter", "openrouter/auto"},
	} {
		if quote, _ := prices.basePrice(tt.provider, tt.model, false); quote.Source != "none" {
			t.Errorf("ambiguous or invalid price for %s/%s = %+v", tt.provider, tt.model, quote)
		}
	}
	for _, model := range []string{"first", "second"} {
		quote, _ := prices.basePrice("openai", model, false)
		if quote.Rates == nil || quote.Rates.Input != "0.25" || quote.Rates.Output != "0" {
			t.Fatalf("wrong decimals in %s card %+v", model, quote)
		}
	}
	for _, invalid := range []string{`{"data":[]}`, `{"data":{}}`, `{"data":[]`, `{"data":[{"id":"openai/unknown","pricing":{"prompt":"-1","completion":"0"}}]}`} {
		if catalog, err := parsePriceCatalog([]byte(invalid)); err == nil || catalog != nil {
			t.Errorf("accepted unusable feed %s", invalid)
		}
	}
}

func TestUsagePriceQuoteFixtureCacheAndReported(t *testing.T) {
	prices := fixtureUsagePrices(t)
	for _, tt := range []struct {
		fixture, provider, model, source string
		wire                             providerWire
		want                             int64
	}{
		{"anthropic-cache", "anthropic", "claude-opus-5-5", "catalog", wireMessages, 20_152},
		{"openrouter-chat", "openrouter", "openai/gpt-6.2-sol", "reported", wireCompletions, 950_000},
	} {
		t.Run(tt.fixture, func(t *testing.T) {
			data, err := os.ReadFile("testdata/usage/" + tt.fixture + ".json")
			if err != nil {
				t.Fatal(err)
			}
			attempt := usageAttempt{wire: tt.wire, provider: tt.provider}
			attempt.observe(data)
			c := attempt.counts
			in := usagePriceInput{Provider: tt.provider, Requested: tt.model, Reported: tt.model, Requests: 1,
				Input: c.input, Read: c.read, Write: c.write, Output: c.output, Reasoning: c.reasoning, ReportedMicroUSD: c.micro, Raw: attempt.raw}
			quote := prices.quote(in)
			assertUsagePrice(t, quote, tt.source, tt.want)
			if tt.wire == wireMessages {
				if quote.Rates.CacheWrite1h != "8" {
					t.Fatalf("cache lifetime rate missing in %+v", quote.Rates)
				}
				in.Raw = ""
				assertLowerBound(t, prices.quote(in), 18612)
			}
		})
	}
}

func TestUsagePriceCacheLifetime(t *testing.T) {
	prices := fixtureUsagePrices(t)
	a := usageAttempt{wire: wireMessages, provider: "anthropic"}
	a.observe([]byte(`{"type":"message_start","message":{"usage":{"input_tokens":10,"cache_creation_input_tokens":100,"output_tokens":1,"service_tier":"standard","cache_creation":{"ephemeral_5m_input_tokens":50,"ephemeral_1h_input_tokens":50}}}}`))
	a.observe([]byte(`{"type":"message_delta","usage":{"output_tokens":2,"inference_geo":"global"}}`))
	c := a.counts
	in := usagePriceInput{Provider: a.provider, Wire: a.wire, Requested: "claude-sonnet-5-5", Requests: 1, Input: c.input, Read: c.read, Write: c.write, Output: c.output, Raw: a.raw}
	assertUsagePrice(t, prices.quote(in), "catalog", 365)
	a.observe([]byte(`{"type":"message_delta","usage":{"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":100}}}`))
	in.Raw = a.raw
	assertUsagePrice(t, prices.quote(in), "catalog", 440)
	in.Raw = `[{"input_tokens":10}]`
	assertUsagePrice(t, prices.quote(in), "catalog", 290)
	in.Raw = `[{"cache_creation":{"ephemeral_5m_input_tokens":50,"ephemeral_1h_input_tokens":51}}]`
	assertLowerBound(t, prices.quote(in), 40)
	in.Raw = ""
	in.Wire = ""
	assertLowerBound(t, prices.quote(in), 40)
	in.Provider, in.Reported = "openrouter", "anthropic/claude-sonnet-5.5"
	in.Raw = `[{}]`
	assertLowerBound(t, prices.quote(in), 40)
}

func TestUsagePriceReasoningIncluded(t *testing.T) {
	data, err := os.ReadFile("testdata/usage/openai-responses-reasoning.json")
	if err != nil {
		t.Fatal(err)
	}
	a := usageAttempt{wire: wireResponses, provider: "openai"}
	a.observe([]byte(`{"type":"response.completed","response":` + string(data) + `}`))
	c := a.counts
	in := usagePriceInput{Provider: a.provider, Wire: a.wire, Requested: "gpt-6.2-sol", Requests: 1, Input: c.input, Read: c.read, Write: c.write, Output: c.output, Reasoning: c.reasoning, Raw: a.raw}
	assertUsagePrice(t, fixtureUsagePrices(t).quote(in), "catalog", 10512)
}

func TestUsagePriceQuotePrecedenceAndCoverage(t *testing.T) {
	prices := fixtureUsagePrices(t)
	prices.overrides = map[priceKey]priceOverride{
		{"openrouter", "alias"}: {rates: priceRates{Input: "0.25", Output: "0.25", CacheRead: "0", CacheWrite: "0"}},
	}
	in := usagePriceInput{
		Provider: "openrouter", Requested: "alias", Reported: "openai/gpt-6.2-sol", Requests: 1,
		Input: testPriceCount(1), Read: testPriceCount(0), Write: testPriceCount(0), Output: testPriceCount(1), Raw: `[{}]`,
	}
	assertUsagePrice(t, prices.quote(in), "admin", 1)
	in.ReportedMicroUSD = testPriceCount(0)
	in.Partial = true
	assertUsagePrice(t, prices.quote(in), "reported", 0)
	in.ReportedMicroUSD = nil
	assertLowerBound(t, prices.quote(in), 0)
	in.Partial = false
	in.Requested = "openai/gpt-6.2-sol"
	assertUsagePrice(t, prices.quote(in), "catalog", 12)
	in.Reported = ""
	assertUsagePrice(t, prices.quote(in), "none", 0)
	in.Reported, in.Read = in.Requested, nil
	assertUsagePrice(t, prices.quote(in), "none", 0)
	assertUsagePrice(t, (*usagePrices)(nil).quote(usagePriceInput{Provider: "ollama-local"}), "local", 0)
	assertUsagePrice(t, (*usagePrices)(nil).quote(in), "none", 0)
}

func TestUsagePriceQuoteTiersAndUTC(t *testing.T) {
	prices := fixtureUsagePrices(t)
	in := usagePriceInput{
		Provider: "openai", Requested: "gpt-6.2-sol", Requests: 1,
		Input: testPriceCount(271_996), Read: testPriceCount(3), Write: testPriceCount(1), Output: testPriceCount(2),
	}
	assertUsagePrice(t, prices.quote(in), "catalog", 544_015)
	in.Input = testPriceCount(271_997)
	quote := prices.quote(in)
	assertUsagePrice(t, quote, "catalog", 1_088_024)
	if quote.Rates.Input != "4" || quote.Rates.CacheRead != "0.2" {
		t.Fatalf("tier rates = %+v", quote.Rates)
	}
	in.Requests = 2
	assertUsagePrice(t, prices.quote(in), "none", 0)
	in.Input = testPriceCount(271_996)
	assertUsagePrice(t, prices.quote(in), "catalog", 544_015)

	prices = parseUsagePricesForTest(t, `{"data":[{"id":"openai/clock","pricing":{
		"prompt":"0.000001","completion":"0.000001","overrides":[
			{"min_prompt_tokens":0,"completion":"0.000002"},
			{"utc_start":1630,"utc_end":30,"utc_days":["monday"],"prompt":"0.000003"},
			{"utc_start":1630,"utc_end":30,"utc_days":["monday"],"prompt":"0.000004"},
			{"unsupported_condition":true,"prompt":"0.000100"}
		]
	}}]}`)
	in = usagePriceInput{
		Provider: "openai", Requested: "clock", Requests: 1,
		Input: testPriceCount(1), Read: testPriceCount(0), Write: testPriceCount(0), Output: testPriceCount(1),
	}
	for _, tt := range []struct {
		day, hour, min int
		want           int64
	}{
		{14, 0, 29, 6}, {14, 0, 30, 3}, {14, 16, 29, 3}, {14, 16, 30, 6}, {15, 0, 29, 3},
	} {
		in.StartedMS = time.Date(2026, time.December, tt.day, tt.hour, tt.min, 0, 0, time.UTC).UnixMilli()
		assertUsagePrice(t, prices.quote(in), "catalog", tt.want)
	}
	in.StartedMS = time.Date(2026, time.December, 14, 16, 0, 0, 0, time.UTC).UnixMilli()
	assertUsagePrice(t, prices.quote(in), "none", 0)
}

func TestUsagePriceQuoteChargesAndOverflow(t *testing.T) {
	prices := parseUsagePricesForTest(t, `{"data":[{"id":"openai/charges","pricing":{
		"prompt":"0.000001","completion":"0.000002","request":"0.000005","image":"0.01","web_search":"0.00001","internal_reasoning":"0.000008"
	}}]}`)
	in := usagePriceInput{Provider: "openai", Requested: "charges", Requests: 1,
		Input: testPriceCount(81), Read: testPriceCount(0), Write: testPriceCount(0),
		Output: testPriceCount(1035), Reasoning: testPriceCount(832), Raw: `[{"server_tool_use":{"web_search_requests":2}}]`,
	}
	assertUsagePrice(t, prices.quote(in), "catalog", 7168)
	in.Reasoning = nil
	assertLowerBound(t, prices.quote(in), 106)
	in.Reasoning, in.Input = testPriceCount(832), testPriceCount(math.MaxInt64)
	assertUsagePrice(t, prices.quote(in), "none", 0)
	in = usagePriceInput{Provider: "openai", Requested: "charges", Requests: 4,
		Input: testPriceCount(4), Read: testPriceCount(0), Write: testPriceCount(0), Output: testPriceCount(4), Reasoning: testPriceCount(0),
	}
	assertUsagePrice(t, prices.quote(in), "catalog", 32)
}

func assertLowerBound(t *testing.T, q usagePriceQuote, want int64) {
	t.Helper()
	if !q.incomplete || q.MicroUSD == nil || *q.MicroUSD != want {
		t.Fatalf("want lower bound %d, got %+v", want, q)
	}
}

func TestUsagePriceModifiers(t *testing.T) {
	prices := parseUsagePricesForTest(t, `{"data":[
		{"id":"anthropic/claude","pricing":{"prompt":"0.000002","completion":"0.00001","input_cache_write":"0.0000025","web_search":"0.01","web_fetch":"0.002"}},
		{"id":"anthropic/claude:fast","pricing":{"prompt":"0.000004","completion":"0.00002","input_cache_write":"0.000005"}},
		{"id":"anthropic/claude:batch","pricing":{"prompt":"0.000001","completion":"0.000005","input_cache_write":"0.00000125"}}
	]}`)
	a := usageAttempt{wire: wireMessages, provider: "anthropic"}
	a.observe([]byte(`{"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1,"cache_creation_input_tokens":10,"service_tier":"standard","speed":"standard","inference_geo":"us","server_tool_use":{"web_search_requests":1,"web_fetch_requests":0}}}}`))
	a.observe([]byte(`{"type":"message_delta","usage":{"output_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":10},"server_tool_use":{"web_search_requests":2,"web_fetch_requests":1}}}`))
	c := a.counts
	in := usagePriceInput{Provider: a.provider, Wire: a.wire, Requested: "claude", Requests: 1, Input: c.input, Read: c.read, Write: c.write, Output: c.output, Raw: a.raw}
	assertUsagePrice(t, prices.quote(in), "catalog", 22484)
	a.observe([]byte(`{"type":"message_delta","usage":{"inference_geo":"global","server_tool_use":{"web_fetch_requests":2}}}`))
	in.Raw = a.raw
	assertUsagePrice(t, prices.quote(in), "catalog", 24440)
	// A rollup keeps speed and geography across frames, but loses the write lifetime.
	fast := usageAttempt{wire: wireMessages, provider: "anthropic"}
	fast.observe([]byte(`{"type":"message_start","message":{"usage":{"speed":"fast"}}}`))
	fast.observe([]byte(`{"type":"message_delta","usage":{"inference_geo":"us"}}`))
	hour := in
	hour.Hourly, hour.Wire, hour.Raw, hour.Billing = true, "", "", fast.rollupRate()
	assertLowerBound(t, prices.quote(hour), 880)
	for _, tc := range []struct {
		modifier string
		want     int64
	}{
		{`"speed":"fast"`, 850}, {`"service_tier":"batch"`, 213},
		{`"service_tier":"priority"`, -1}, {`"service_tier":"private"`, -1},
		{`"speed":"private"`, -1}, {`"inference_geo":"private"`, -1},
	} {
		attempt := usageAttempt{wire: wireMessages, provider: "anthropic"}
		attempt.observe([]byte(`{"type":"message_delta","usage":{` + tc.modifier + `}}`))
		in.Raw = attempt.raw
		if strings.Contains(in.Raw, "private") {
			t.Fatal("stored arbitrary modifier text")
		}
		if tc.want < 0 {
			assertUsagePrice(t, prices.quote(in), "none", 0)
			hour.Billing = attempt.rollupRate()
			assertUsagePrice(t, prices.quote(hour), "none", 0)
		} else {
			assertUsagePrice(t, prices.quote(in), "catalog", tc.want)
		}
	}
	in.Raw = `[{"server_tool_use":{"web_search_requests":1,"web_fetch_requests":1}}]`
	prices = fixtureUsagePrices(t)
	in.Requested = "claude-sonnet-5-5"
	assertLowerBound(t, prices.quote(in), 10425)
	in.Raw = `[{"service_tier":"standard"},{"service_tier":"priority"}]`
	assertUsagePrice(t, prices.quote(in), "none", 0)
}

func TestUsagePriceResponseTier(t *testing.T) {
	prices := fixtureUsagePrices(t)
	for _, wire := range []providerWire{wireResponses, wireCompletions} {
		a := usageAttempt{provider: "openai", wire: wire}
		if wire == wireResponses {
			a.observe([]byte(`{"type":"response.completed","response":{"service_tier":"batch","usage":{"input_tokens":100,"output_tokens":20}}}`))
		} else {
			a.observe([]byte(`{"service_tier":"batch","usage":{"prompt_tokens":100,"completion_tokens":20}}`))
		}
		c := a.counts
		in := usagePriceInput{Provider: a.provider, Wire: wire, Requested: "gpt-6.2-sol", Requests: 1, Input: c.input, Read: c.read, Write: c.write, Output: c.output, Raw: a.raw}
		assertUsagePrice(t, prices.quote(in), "catalog", 200)
		in.Raw = `[{"service_tier":"flex"}]`
		assertUsagePrice(t, prices.quote(in), "none", 0)
		in.Raw = `[{"service_tier":"default"}]`
		assertUsagePrice(t, prices.quote(in), "catalog", 400)
	}
}

func fixtureUsagePrices(t *testing.T) *usagePrices {
	t.Helper()
	data, err := os.ReadFile("testdata/usage/openrouter-models.json")
	if err != nil {
		t.Fatal(err)
	}
	return parseUsagePricesForTest(t, string(data))
}

func parseUsagePricesForTest(t *testing.T, data string) *usagePrices {
	t.Helper()
	catalog, err := parsePriceCatalog([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	return &usagePrices{catalog: catalog}
}

func assertUsagePrice(t *testing.T, quote usagePriceQuote, source string, want int64) {
	t.Helper()
	if quote.Source != source {
		t.Fatalf("price source = %q, want %q", quote.Source, source)
	}
	if source == "none" {
		if quote.MicroUSD != nil || quote.Rates != nil || quote.CatalogID != "" {
			t.Fatalf("unknown price has values %+v", quote)
		}
		return
	}
	if quote.incomplete || quote.MicroUSD == nil || *quote.MicroUSD != want {
		t.Fatalf("price = %v, want %d", quote, want)
	}
}

func testPriceCount(value int64) *int64 {
	return &value
}
