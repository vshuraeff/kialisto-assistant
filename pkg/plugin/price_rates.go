package plugin

import (
	"encoding/json"
	"maps"
	"math/big"
	"net/url"
	"strings"
	"time"
)

type priceKey struct{ Provider, Model string }

type priceOverride struct {
	rates priceRates
	from  time.Time
}

type usagePrices struct {
	catalog         *priceCatalog
	installation    string
	overrides       map[priceKey]priceOverride
	ollamaCloudHost bool
}

type usagePriceInput struct {
	Wire                                                    providerWire
	Provider, Requested, Reported                           string
	StartedMS, Requests                                     int64
	Input, Read, Write, Output, Reasoning, ReportedMicroUSD *int64
	Raw                                                     string
	Partial                                                 bool
	Hourly                                                  bool
	Billing                                                 string
}

type usagePriceQuote struct {
	cacheUnknown bool
	incomplete   bool
	MicroUSD     *int64      `json:"microUSD"`
	Source       string      `json:"source"`
	CatalogID    string      `json:"catalogId,omitempty"`
	Rates        *priceRates `json:"rates,omitempty"`
}

type priceRates struct {
	Input        string `json:"input"`
	Output       string `json:"output"`
	CacheRead    string `json:"cacheRead"`
	CacheWrite   string `json:"cacheWrite"`
	CacheWrite1h string `json:"cacheWrite1h,omitempty"`
	Reasoning    string `json:"reasoning,omitempty"`
	RequestUSD   string `json:"requestUSD,omitempty"`
	ImageUSD     string `json:"imageUSD,omitempty"`
	WebSearchUSD string `json:"webSearchUSD,omitempty"`
	WebFetchUSD  string `json:"webFetchUSD,omitempty"`
}

func ollamaCloudHost(u *url.URL) bool {
	if u == nil {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	return host == "ollama.com" || strings.HasSuffix(host, ".ollama.com")
}

func ollamaCloudModel(model string) bool {
	id := strings.ToLower(strings.TrimSpace(model))
	return strings.HasSuffix(id, ":cloud") || strings.HasSuffix(id, "-cloud")
}

func ollamaBilling(provider, requested, reported string, remote bool) string {
	switch provider {
	case "ollama-cloud":
		return "plan"
	case "ollama-local":
		if remote || ollamaCloudModel(requested) || ollamaCloudModel(reported) {
			return "plan"
		}
		return "local"
	}
	return ""
}

func (p *usagePrices) basePrice(provider, model string, remote bool) (usagePriceQuote, bool) {
	billing := ""
	if remote {
		billing = "plan"
	}
	quote, entry := p.priceFor(provider, model, model, billing, time.Now().UnixMilli())
	return quote, entry != nil && len(entry.tiers) > 0
}

func (p *usagePrices) ollamaPriceSource(provider, requested, routed, billing string) string {
	// older ledger rows lack a host classification. use the configured host only for those rows.
	remote := billing == "plan" || billing != "local" && p != nil && p.ollamaCloudHost
	return ollamaBilling(provider, requested, routed, remote)
}

func (p *usagePrices) priceFor(provider, requested, routed, billing string, startedMS int64) (usagePriceQuote, *catalogPrice) {
	ollama := p.ollamaPriceSource(provider, requested, routed, billing)
	if ollama == "local" {
		return usagePriceQuote{Source: "local", Rates: &priceRates{Input: "0", Output: "0", CacheRead: "0", CacheWrite: "0"}}, nil
	}
	if p != nil {
		// An active alias override wins over a discount saved for the billed Anthropic model.
		override, ok := p.overrides[priceKey{provider, requested}]
		if provider == "anthropic" && routed != "" && routed != requested && (!ok || startedMS < override.from.UnixMilli()) {
			override, ok = p.overrides[priceKey{provider, routed}]
		}
		if ok && startedMS >= override.from.UnixMilli() {
			return usagePriceQuote{Source: "admin", Rates: &override.rates}, nil
		}
	}
	if ollama == "plan" {
		return usagePriceQuote{Source: "plan"}, nil
	}
	if p != nil {
		model := requested
		if provider == "openrouter" {
			model = routed
		}
		if entry := p.catalog.match(provider, model); entry != nil {
			rates := entry.rates.display()
			return usagePriceQuote{Source: "catalog", CatalogID: entry.id, Rates: &rates}, entry
		}
	}
	return usagePriceQuote{Source: "none"}, nil
}

func (p *usagePrices) freeTokens(model usageModel, source string, reportedMicroUSD int64, stamp int64, quote usagePriceQuote) bool {
	if source == "reported-positive" || reportedMicroUSD > 0 {
		return false
	}
	if p.ollamaPriceSource(model.Provider, model.Requested, model.Reported, source) != "" ||
		model.Provider == "openrouter" && (strings.HasSuffix(model.Requested, ":free") || strings.HasSuffix(model.Reported, ":free")) {
		return true
	}
	base, entry := p.priceFor(model.Provider, model.Requested, model.Reported, source, stamp)
	if base.Source == "admin" {
		rates := base.Rates
		for _, rate := range []string{rates.Input, rates.Output, rates.CacheRead, rates.CacheWrite, rates.CacheWrite1h,
			rates.Reasoning, rates.RequestUSD, rates.ImageUSD, rates.WebSearchUSD, rates.WebFetchUSD} {
			if strings.Trim(rate, "0.") != "" {
				return false
			}
		}
		return true
	}
	if entry == nil {
		return false
	}
	if quote.CatalogID != "" && quote.CatalogID != entry.id {
		entry = p.catalog.ids[quote.CatalogID]
	}
	for _, rate := range entry.rates {
		if rate != "0" {
			return false
		}
	}
	for _, tier := range entry.tiers {
		for _, rate := range tier.rates {
			if rate != "0" {
				return false
			}
		}
	}
	return true
}

func (p *usagePrices) quote(in usagePriceInput) usagePriceQuote {
	if in.ReportedMicroUSD != nil {
		return usagePriceQuote{Source: "reported", MicroUSD: in.ReportedMicroUSD}
	}
	quote, entry := p.priceFor(in.Provider, in.Requested, in.Reported, in.Billing, in.StartedMS)
	if quote.Source == "plan" {
		return quote
	}
	if quote.Source == "local" {
		quote.MicroUSD = new(int64)
		return quote
	}
	unknown := usagePriceQuote{Source: "none"}
	if quote.Rates == nil || in.Requests < 1 {
		return unknown
	}
	var evidence []usageObject
	if in.Raw != "" && json.Unmarshal([]byte(in.Raw), &evidence) != nil {
		return unknown
	}
	variant, us := priceModifiers(in.Provider, evidence)
	if in.Hourly && (in.Provider == "openai" || in.Provider == "anthropic") {
		variant, us = strings.CutSuffix(in.Billing, ":us")
		switch variant {
		case "", "none":
			// Legacy hours may include discounts. Even standard rates are not a lower bound.
			return unknown
		case "standard":
			variant = ""
		}
	}
	if variant != "" {
		if variant == "unknown" || entry == nil {
			return unknown
		}
		entry = p.catalog.ids[entry.id+":"+variant]
		if entry == nil {
			return unknown
		}
		quote.CatalogID = entry.id
	}
	if entry != nil && (variant != "" || len(entry.tiers) > 0) {
		rates, ok := entry.ratesAt(in)
		if !ok {
			return unknown
		}
		quote.Rates = &rates
	}
	rates := quote.Rates
	if entry != nil && strings.HasPrefix(entry.id, "anthropic/") && rates.CacheWrite1h == "" && rates.CacheWrite != "" {
		rates.CacheWrite = scaledRate(rates.Input, 125, 100)
		rates.CacheWrite1h = scaledRate(rates.Input, 2, 1)
	}
	if us {
		for _, rate := range []*string{&rates.Input, &rates.Output, &rates.CacheRead, &rates.CacheWrite, &rates.CacheWrite1h, &rates.Reasoning} {
			*rate = scaledRate(*rate, 11, 10)
		}
	}
	quote.incomplete = in.Partial
	quote.estimate(in, evidence)
	if quote.MicroUSD == nil {
		unknown.cacheUnknown = quote.cacheUnknown
		return unknown
	}
	return quote
}

func scaledRate(rate string, n, d int64) string {
	amount, ok := new(big.Rat).SetString(rate)
	if !ok {
		return ""
	}
	decimal := amount.Mul(amount, big.NewRat(n, d)).FloatString(len(rate) + 2)
	return strings.TrimRight(strings.TrimRight(decimal, "0"), ".")
}

// cost_source is already part of the hourly primary key. Keep the rate
// selection there so the rollup can discard the individual usage frames.
func (a *usageAttempt) rollupRate() string {
	var evidence []usageObject
	if a.raw == "" || json.Unmarshal([]byte(a.raw), &evidence) != nil {
		return "unknown"
	}
	variant, us := priceModifiers(a.provider, evidence)
	if variant == "" {
		variant = "standard"
	}
	if us {
		variant += ":us"
	}
	return variant
}

// each cumulative frame can omit fields supplied by an earlier one.
func priceModifiers(provider string, evidence []usageObject) (variant string, us bool) {
	if provider != "anthropic" && provider != "openai" {
		return "", false
	}
	latest := func(key string) string {
		for i := len(evidence) - 1; i >= 0; i-- {
			if raw, ok := evidence[i][key]; ok {
				return usageModifier(key, raw)
			}
		}
		return ""
	}
	tier := latest("service_tier")
	if provider == "openai" {
		switch tier {
		case "", "default", "standard":
			return "", false
		case "batch", "priority", "flex":
			return tier, false
		default:
			return "unknown", false
		}
	}
	switch tier {
	case "", "standard":
	case "batch", "priority":
		variant = tier
	default:
		return "unknown", false
	}
	switch latest("speed") {
	case "", "standard":
	case "fast":
		if variant != "" {
			return "unknown", false
		}
		variant = "fast"
	default:
		return "unknown", false
	}
	geo := latest("inference_geo")
	if geo == "unknown" {
		return "unknown", false
	}
	return variant, geo == "us"
}

func (in usagePriceInput) oneHourWrites(evidence []usageObject) (int64, bool) {
	if in.Requests != 1 {
		return 0, false
	}
	split := latestPriceEvidence(evidence, "cache_creation")
	if split == nil {
		split = latestPriceEvidence(evidence, "input_tokens_details", "cache_creation")
	}
	if split == nil {
		// direct messages requests use ephemeral cache control with the default
		// five-minute lifetime. hourly totals have no detail wire.
		return 0, in.Provider == "anthropic" && in.Wire == wireMessages
	}
	oneHour, fiveMinutes := split.number("ephemeral_1h_input_tokens"), split.number("ephemeral_5m_input_tokens")
	if oneHour == nil || fiveMinutes == nil || *oneHour > *in.Write || *fiveMinutes != *in.Write-*oneHour {
		return 0, false
	}
	return *oneHour, true
}

func (q *usagePriceQuote) estimate(in usagePriceInput, evidence []usageObject) {
	rates := q.Rates
	var total big.Rat
	known := false
	add := func(count *int64, rate string, units int64) {
		if count == nil || *count < 0 {
			q.incomplete = true
			return
		}
		if *count == 0 {
			return
		}
		amount, ok := new(big.Rat).SetString(rate)
		if !ok || amount.Sign() < 0 {
			q.incomplete = true
			return
		}
		amount.Mul(amount, big.NewRat(*count, 1)).Mul(amount, big.NewRat(units, 1))
		total.Add(&total, amount)
		known = true
	}
	add(in.Input, rates.Input, 1)
	add(in.Read, rates.CacheRead, 1)
	if in.Write != nil && *in.Write > 0 && rates.CacheWrite1h != "" && rates.CacheWrite1h != rates.CacheWrite {
		if oneHour, ok := in.oneHourWrites(evidence); ok {
			fiveMinutes := *in.Write - oneHour
			add(&fiveMinutes, rates.CacheWrite, 1)
			add(&oneHour, rates.CacheWrite1h, 1)
		} else {
			q.cacheUnknown, q.incomplete = true, true
		}
	} else {
		add(in.Write, rates.CacheWrite, 1)
	}
	if in.Output != nil && *in.Output > 0 && rates.Reasoning != "" && rates.Reasoning != "0" && rates.Reasoning != rates.Output {
		if in.Reasoning == nil || *in.Reasoning < 0 || *in.Reasoning > *in.Output {
			q.incomplete = true
		} else {
			ordinary := *in.Output - *in.Reasoning
			add(&ordinary, rates.Output, 1)
			add(in.Reasoning, rates.Reasoning, 1)
		}
	} else {
		add(in.Output, rates.Output, 1)
	}
	if rates.RequestUSD != "" {
		add(&in.Requests, rates.RequestUSD, 1_000_000)
	}
	// search and fetch counts may be updated in different cumulative frames.
	tools := usageObject{}
	for _, frame := range evidence {
		if raw, ok := frame["server_tool_use"]; ok && string(raw) != "null" {
			counts := frame.nested("server_tool_use")
			if counts == nil {
				q.incomplete = true
			}
			maps.Copy(tools, counts)
		}
	}
	add(tools.optionalCount("web_search_requests"), rates.WebSearchUSD, 1_000_000)
	add(tools.optionalCount("web_fetch_requests"), rates.WebFetchUSD, 1_000_000)
	if in.Provider == "openrouter" && rates.WebSearchUSD != "" && rates.WebSearchUSD != "0" && (len(evidence) == 0 || in.Requests > 1 ||
		strings.HasSuffix(in.Requested, ":online") && tools["web_search_requests"] == nil) {
		q.incomplete = true
	}
	if q.incomplete && !known {
		return
	}
	if !q.incomplete {
		total.Add(&total, big.NewRat(1, 2))
	}
	rounded := new(big.Int).Quo(total.Num(), total.Denom())
	if rounded.IsInt64() {
		micro := rounded.Int64()
		q.MicroUSD = &micro
	}
}

func latestPriceEvidence(evidence []usageObject, path ...string) usageObject {
	for i := len(evidence) - 1; i >= 0; i-- {
		obj := evidence[i]
		for _, key := range path {
			if _, ok := obj[key]; !ok {
				obj = nil
				break
			}
			obj = obj.nested(key)
		}
		if obj != nil {
			return obj
		}
	}
	return nil
}
