package plugin

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type priceCatalog struct {
	ids   map[string]*catalogPrice
	slugs map[string]*catalogPrice
}

type catalogPrice struct {
	id    string
	rates catalogRates
	tiers []priceTier
}

type catalogRates map[string]string

type priceTier struct {
	rates     catalogRates
	minPrompt *int64
	start     *int
	end       *int
	days      map[string]bool
}

var (
	priceDecimal = regexp.MustCompile(`^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$`)
	catalogID    = regexp.MustCompile(`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`)
	snapshotDate = regexp.MustCompile(`-(?:[0-9]{8}|[0-9]{4}-[0-9]{2}-[0-9]{2})$`)

	// the catalog publishes token prices per token and fixed charges per unit.
	catalogPriceScales = map[string]int{
		"prompt": 6, "completion": 6, "input_cache_read": 6, "input_cache_write": 6,
		"input_cache_write_1h": 6, "internal_reasoning": 6,
		"request": 0, "image": 0, "web_search": 0, "web_fetch": 0,
	}
)

type catalogModelPrice struct {
	ID      string                     `json:"id"`
	Slug    string                     `json:"canonical_slug,omitempty"`
	Pricing map[string]json.RawMessage `json:"pricing"`
}

// retain only the fields needed to resolve prices in daily snapshots.
type catalogPrices struct {
	Data []catalogModelPrice `json:"data"`
}

func decodePriceCatalog(data []byte) (*catalogPrices, error) {
	var models struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(data, &models); err != nil {
		return nil, fmt.Errorf("decode OpenRouter price catalog: %w", err)
	}
	prices := &catalogPrices{}
	for _, raw := range models.Data {
		var model catalogModelPrice
		if json.Unmarshal(raw, &model) == nil && validUsageModel(model.ID) {
			prices.Data = append(prices.Data, model)
		}
	}
	return prices, nil
}

func parsePriceCatalog(data []byte) (*priceCatalog, error) {
	prices, err := decodePriceCatalog(data)
	if err != nil {
		return nil, err
	}
	return prices.catalog()
}

func (prices *catalogPrices) catalog() (*priceCatalog, error) {
	catalog := &priceCatalog{ids: map[string]*catalogPrice{}, slugs: map[string]*catalogPrice{}}
	for _, model := range prices.Data {
		base, variant, specialized := strings.Cut(model.ID, ":")
		if !catalogID.MatchString(base) || base == "openrouter/auto" || base == "openrouter/free" {
			continue
		}
		if specialized && variant != "batch" && variant != "priority" && variant != "flex" && variant != "fast" {
			continue
		}
		entry := parseCatalogPrice(model.ID, model.Pricing)
		indexCatalogPrice(catalog.ids, model.ID, entry)
		if specialized {
			// variants can share a canonical slug with the standard model.
			continue
		}
		vendor, _, _ := strings.Cut(model.ID, "/")
		if validUsageModel(model.Slug) && catalogID.MatchString(model.Slug) && strings.HasPrefix(model.Slug, vendor+"/") {
			indexCatalogPrice(catalog.slugs, model.Slug, entry)
		}
	}
	for id, entry := range catalog.ids {
		if entry != nil && !strings.ContainsRune(id, ':') {
			return catalog, nil
		}
	}
	return nil, errors.New("OpenRouter price catalog has no usable model prices")
}

func indexCatalogPrice(index map[string]*catalogPrice, key string, entry *catalogPrice) {
	if _, exists := index[key]; exists {
		entry = nil
	}
	index[key] = entry
}

func parseCatalogPrice(id string, pricing map[string]json.RawMessage) *catalogPrice {
	rates, ok := normalizeCatalogRates(pricing)
	if !ok || rates["prompt"] == "" || rates["completion"] == "" {
		return nil
	}
	entry := &catalogPrice{id: id, rates: rates}
	if raw, ok := pricing["overrides"]; ok {
		var tiers []map[string]json.RawMessage
		if json.Unmarshal(raw, &tiers) != nil {
			return nil
		}
		for _, fields := range tiers {
			tier, ok := parsePriceTier(fields)
			if !ok {
				return nil
			}
			if len(tier.rates) != 0 {
				entry.tiers = append(entry.tiers, tier)
			}
		}
	}
	return entry
}

func normalizeCatalogRates(fields map[string]json.RawMessage) (catalogRates, bool) {
	rates := make(catalogRates)
	for key, scale := range catalogPriceScales {
		raw, ok := fields[key]
		if !ok || string(raw) == "null" {
			continue
		}
		var value string
		if json.Unmarshal(raw, &value) != nil || len(value) > 64 {
			return nil, false
		}
		parts := priceDecimal.FindStringSubmatch(value)
		if parts == nil {
			return nil, false
		}
		exp := 0
		if parts[3] != "" {
			var err error
			exp, err = strconv.Atoi(parts[3])
			if err != nil || exp < -100 || exp > 100 {
				return nil, false
			}
		}
		amount, ok := new(big.Rat).SetString(value)
		if !ok {
			return nil, false
		}
		if scale == 6 {
			amount.Mul(amount, big.NewRat(1_000_000, 1))
		}
		decimal := amount.FloatString(max(0, len(parts[2])-exp-scale))
		if strings.Contains(decimal, ".") {
			decimal = strings.TrimRight(strings.TrimRight(decimal, "0"), ".")
		}
		rates[key] = decimal
	}
	return rates, true
}

func parsePriceTier(fields map[string]json.RawMessage) (priceTier, bool) {
	for key := range fields {
		switch key {
		case "min_prompt_tokens", "utc_start", "utc_end", "utc_days":
		default:
			if _, ok := catalogPriceScales[key]; !ok {
				// unknown override conditions must not be treated as unconditional rates.
				return priceTier{}, true
			}
		}
	}
	var tier priceTier
	for key, raw := range fields {
		switch key {
		case "min_prompt_tokens":
			if json.Unmarshal(raw, &tier.minPrompt) != nil || tier.minPrompt == nil || *tier.minPrompt < 0 {
				return priceTier{}, false
			}
		case "utc_start", "utc_end":
			var hhmm *int
			if json.Unmarshal(raw, &hhmm) != nil || hhmm == nil || *hhmm < 0 || *hhmm/100 > 23 || *hhmm%100 > 59 {
				return priceTier{}, false
			}
			if key == "utc_start" {
				tier.start = hhmm
			} else {
				tier.end = hhmm
			}
		case "utc_days":
			var days []string
			if json.Unmarshal(raw, &days) != nil || len(days) == 0 {
				return priceTier{}, false
			}
			tier.days = make(map[string]bool, len(days))
			for _, day := range days {
				switch day {
				case "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday":
					tier.days[day] = true
				default:
					return priceTier{}, false
				}
			}
		}
	}
	if (tier.start == nil) != (tier.end == nil) {
		return priceTier{}, false
	}
	var ok bool
	tier.rates, ok = normalizeCatalogRates(fields)
	return tier, ok
}

func (rates catalogRates) display() priceRates {
	return priceRates{
		Input: rates["prompt"], Output: rates["completion"],
		CacheRead: rates["input_cache_read"], CacheWrite: rates["input_cache_write"],
		CacheWrite1h: rates["input_cache_write_1h"], Reasoning: rates["internal_reasoning"],
		RequestUSD: rates["request"], ImageUSD: rates["image"], WebSearchUSD: rates["web_search"], WebFetchUSD: rates["web_fetch"],
	}
}

func (entry *catalogPrice) ratesAt(in usagePriceInput) (priceRates, bool) {
	started := time.UnixMilli(in.StartedMS).UTC()
	hhmm := started.Hour()*100 + started.Minute()
	rates := maps.Clone(entry.rates)
	for _, tier := range entry.tiers {
		if tier.minPrompt != nil {
			if in.Input == nil || in.Read == nil || in.Write == nil {
				return priceRates{}, false
			}
			limit := *tier.minPrompt
			if *in.Input <= limit && *in.Read <= limit-*in.Input && *in.Write <= limit-*in.Input-*in.Read {
				continue
			}
		}
		if tier.days != nil && !tier.days[strings.ToLower(started.Weekday().String())] {
			continue
		}
		if tier.start != nil {
			start, end := *tier.start, *tier.end
			// a single request preserved only as an hour may straddle a price boundary.
			if start != end && in.Raw == "" && in.StartedMS%3_600_000 == 0 &&
				(start/100 == started.Hour() && start%100 != 0 || end/100 == started.Hour() && end%100 != 0) {
				return priceRates{}, false
			}
			if start < end && (hhmm < start || hhmm >= end) || start > end && hhmm < start && hhmm >= end {
				continue
			}
		}
		// a total below the threshold excludes every request. above it, the
		// individual prompt lengths are needed to apportion a multi-request hour.
		if tier.minPrompt != nil && in.Requests > 1 {
			return priceRates{}, false
		}
		maps.Copy(rates, tier.rates)
	}
	return rates.display(), true
}

func (c *priceCatalog) match(provider, model string) *catalogPrice {
	if c == nil || !validUsageModel(model) || strings.ContainsRune(model, ':') {
		return nil
	}
	if provider == "openrouter" {
		return c.ids[model]
	}
	if provider != "openai" && provider != "anthropic" {
		return nil
	}
	prefix := provider + "/"
	if strings.ContainsRune(model, '/') {
		if !strings.HasPrefix(model, prefix) {
			return nil
		}
		model = strings.TrimPrefix(model, prefix)
	}
	if entry, ok := c.ids[prefix+model]; ok {
		return entry
	}
	if entry, ok := c.slugs[prefix+model]; ok {
		return entry
	}
	stem, date := splitSnapshot(model)
	normalized := []byte(stem)
	for i := 1; i+1 < len(normalized); i++ {
		if normalized[i] == '-' && '0' <= normalized[i-1] && normalized[i-1] <= '9' &&
			'0' <= normalized[i+1] && normalized[i+1] <= '9' {
			normalized[i] = '.'
		}
	}
	if entry, ok := c.ids[prefix+string(normalized)+date]; ok {
		return entry
	}
	if date != "" {
		undated, ok := c.ids[prefix+string(normalized)]
		original, exists := c.ids[prefix+stem]
		if ok && exists && string(normalized) != stem {
			return nil
		}
		if ok {
			return undated
		}
		return original
	}
	return nil
}

func splitSnapshot(model string) (string, string) {
	if loc := snapshotDate.FindStringIndex(model); loc != nil {
		suffix := model[loc[0]+1:]
		layout := "2006-01-02"
		if len(suffix) == 8 {
			layout = "20060102"
		}
		if _, err := time.Parse(layout, suffix); err == nil {
			return model[:loc[0]], model[loc[0]:]
		}
	}
	return model, ""
}
