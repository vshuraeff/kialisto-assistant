package plugin

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

type priceList struct {
	Connected  bool                     `json:"connected"`
	Enabled    bool                     `json:"enabled"`
	FetchedMS  int64                    `json:"fetchedMs"`
	Refreshing bool                     `json:"refreshing"`
	Items      contract.List[priceItem] `json:"items"`
}

type priceItem struct {
	Provider    string      `json:"provider"`
	Model       string      `json:"model"`
	Source      string      `json:"source"`
	CatalogID   string      `json:"catalogId,omitempty"`
	Rates       *priceRates `json:"rates,omitempty"`
	Tiered      bool        `json:"tiered,omitempty"`
	AppliesFrom string      `json:"appliesFrom,omitempty"`
}

type priceChange struct {
	Enabled     *bool   `json:"enabled,omitempty"`
	Provider    string  `json:"provider,omitempty"`
	Model       string  `json:"model,omitempty"`
	AppliesFrom *string `json:"appliesFrom,omitempty"`
	Rates       *struct {
		Input      string `json:"input"`
		Output     string `json:"output"`
		CacheRead  string `json:"cacheRead"`
		CacheWrite string `json:"cacheWrite"`
	} `json:"rates,omitempty"`
}

var priceAmount = regexp.MustCompile(`^[0-9]{1,9}(\.[0-9]{1,12})?$`)
var errPriceChange = &contract.Error{Code: contract.CodeInvalidRequest, Message: "Choose a provider and a model and enter four nonnegative prices per million tokens."}

func priceModel(provider, model string) bool {
	_, known := catalogSpec(provider)
	return known && validUsageModel(model) && !hasHiddenCharacters(model)
}

func (p priceChange) Validate() error {
	if p.Enabled != nil {
		if p.Rates != nil || p.Model != "" || p.Provider != "" || p.AppliesFrom != nil {
			return errPriceChange
		}
		return nil
	}
	if !priceModel(p.Provider, p.Model) || p.Rates == nil {
		return errPriceChange
	}
	if p.AppliesFrom != nil {
		from, err := time.Parse(time.DateOnly, *p.AppliesFrom)
		if err != nil || from.UnixMilli() < 0 || from.After(time.Now()) {
			return errPriceChange
		}
	}
	for _, rate := range []string{p.Rates.Input, p.Rates.Output, p.Rates.CacheRead, p.Rates.CacheWrite} {
		if !priceAmount.MatchString(rate) {
			return errPriceChange
		}
	}
	return nil
}

func (a *App) priceSettings(w http.ResponseWriter, r *http.Request) {
	caller, err := a.records.identity.caller(r)
	if err != nil {
		writeError(w, recordError(err))
		return
	}
	if !caller.admin {
		writeError(w, &contract.Error{Code: contract.CodeForbidden, Message: "Only an organization administrator can manage prices."})
		return
	}
	if caller.sub == "" {
		writeError(w, caller.privateProblem())
		return
	}
	if problem := a.records.ensureOpen(r.Context()); problem != nil {
		writeError(w, problem)
		return
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		list, err := a.listPrices(r.Context(), caller.org)
		if err != nil {
			writeError(w, recordError(err))
			return
		}
		writeJSON(w, http.StatusOK, list)
		return
	}
	if err := a.changePrice(r, caller.org); err != nil {
		writeError(w, recordError(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *App) usesOllamaCloudHost() bool {
	u, err := url.Parse(strings.TrimSpace(a.providers.saved["ollama-local"].Endpoint))
	return err == nil && ollamaCloudHost(u)
}

func (a *App) changePrice(r *http.Request, org int64) error {
	s := a.records
	ctx := r.Context()
	if r.Method == http.MethodDelete {
		q := r.URL.Query()
		provider, model := q.Get("provider"), q.Get("model")
		if len(q) != 2 || len(q["provider"]) != 1 || len(q["model"]) != 1 || !priceModel(provider, model) {
			return errPriceChange
		}
		_, err := s.db.ExecContext(ctx, "DELETE FROM sha_assistant_price_override WHERE org_id=$1 AND provider=$2 AND model=$3", org, provider, model)
		return err
	}
	var change priceChange
	if err := contract.DecodeRequest(r.Body, 4096, &change); err != nil {
		return errPriceChange
	}
	if change.Enabled != nil {
		enabled := 0
		if *change.Enabled {
			enabled = 1
		}
		_, err := s.db.ExecContext(ctx, `INSERT INTO sha_assistant_price_settings (org_id,enabled) VALUES ($1,$2)
			ON CONFLICT(org_id) DO UPDATE SET enabled=excluded.enabled`, org, enabled)
		return err
	}
	if change.Provider == "ollama-local" && !ollamaCloudModel(change.Model) && !a.usesOllamaCloudHost() {
		// a plain alias can still refer to a remote model on a local server.
		recent, err := a.recentPriceModels(ctx, s.db, org)
		if err != nil {
			return err
		}
		if !recent[priceKey{change.Provider, change.Model}] {
			var existing bool
			if err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sha_assistant_price_override
				WHERE org_id=$1 AND provider=$2 AND model=$3)`, org, change.Provider, change.Model).Scan(&existing); err != nil {
				return err
			}
			if !existing {
				return errPriceChange
			}
		}
	}
	rates, err := json.Marshal(change.Rates)
	if err != nil {
		return err
	}
	from := time.Now().UTC().Format(time.DateOnly)
	if change.AppliesFrom != nil {
		from = *change.AppliesFrom
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO sha_assistant_price_override (org_id,provider,model,rates,applies_from) VALUES ($1,$2,$3,$4,$5)
		ON CONFLICT(org_id,provider,model) DO UPDATE SET rates=excluded.rates,applies_from=excluded.applies_from`,
		org, change.Provider, change.Model, string(rates), from)
	return err
}

// load once per usage snapshot, before opening the detail and hourly cursors
func (a *App) usagePrices(ctx context.Context, tx *sql.Tx, org int64) (*usagePrices, error) {
	return a.readPrices(ctx, tx, org, &priceList{})
}

func (a *App) readPrices(ctx context.Context, tx *sql.Tx, org int64, list *priceList) (*usagePrices, error) {
	catalog, err := a.readCatalogPrices(ctx, tx, org, list)
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, "SELECT provider,model,rates,applies_from FROM sha_assistant_price_override WHERE org_id=$1", org)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	prices := &usagePrices{catalog: catalog, installation: a.records.installation, overrides: make(map[priceKey]priceOverride), ollamaCloudHost: a.usesOllamaCloudHost()}
	for rows.Next() {
		var key priceKey
		var raw []byte
		var date string
		if err := rows.Scan(&key.Provider, &key.Model, &raw, &date); err != nil {
			return nil, err
		}
		var rates priceRates
		if err := json.Unmarshal(raw, &rates); err != nil {
			return nil, err
		}
		from, err := time.Parse(time.DateOnly, date)
		if err != nil {
			return nil, err
		}
		prices.overrides[key] = priceOverride{rates, from}
	}
	return prices, rows.Err()
}

func (s *recordStore) usageSnapshot(ctx context.Context) (*sql.Tx, error) {
	var opts *sql.TxOptions
	if _, pg := s.recordDriver.(*postgresRecords); pg {
		opts = &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead}
	}
	return s.db.BeginTx(ctx, opts)
}

func (a *App) listPrices(ctx context.Context, org int64) (*priceList, error) {
	tx, err := a.records.usageSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	list := &priceList{Items: contract.List[priceItem]{}}
	prices, err := a.readPrices(ctx, tx, org, list)
	if err != nil {
		return nil, err
	}
	models, err := a.recentPriceModels(ctx, tx, org)
	if err != nil {
		return nil, err
	}
	add := func(key priceKey) {
		if _, exists := models[key]; !exists {
			models[key] = false
		}
	}
	for key := range prices.overrides {
		models[key] = key.Provider == "ollama-local"
	}
	for provider, saved := range a.providers.saved {
		add(priceKey{provider, strings.TrimSpace(saved.DefaultModel)})
		for _, model := range saved.Models {
			add(priceKey{provider, strings.TrimSpace(model)})
		}
	}
	for key, remote := range models {
		if !priceModel(key.Provider, key.Model) {
			continue
		}
		if endpoint := a.providers.find(key.Provider); endpoint != nil && endpoint.echoesKey(key.Model) {
			continue
		}
		base, tiered := prices.basePrice(key.Provider, key.Model, remote)
		var date string
		if base.Source == "admin" {
			date = prices.overrides[key].from.Format(time.DateOnly)
		}
		list.Items = append(list.Items, priceItem{key.Provider, key.Model, base.Source, base.CatalogID, base.Rates, tiered, date})
	}
	slices.SortFunc(list.Items, func(a, b priceItem) int {
		return cmp.Or(strings.Compare(a.Provider, b.Provider), strings.Compare(a.Model, b.Model))
	})
	return list, nil
}

// the latest dispatch distinguishes remote aliases from models served locally.
func (a *App) recentPriceModels(ctx context.Context, db interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, org int64) (map[priceKey]bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT provider_kind,requested_model,reported_model,cost_source FROM (
		SELECT provider_kind,requested_model,reported_model,cost_source,started_ms AS stamp,request_id FROM sha_assistant_usage_ledger WHERE org_id=$1
		UNION ALL
		SELECT provider_kind,requested_model,reported_model,cost_source,hour_ms AS stamp,'' FROM sha_assistant_usage_hour WHERE org_id=$1
	) AS history ORDER BY stamp DESC,request_id DESC LIMIT 500`, org)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	models := make(map[priceKey]bool)
	for rows.Next() {
		var key priceKey
		var reported, source string
		if err := rows.Scan(&key.Provider, &key.Model, &reported, &source); err != nil {
			return nil, err
		}
		if _, exists := models[key]; !exists {
			models[key] = key.Provider == "ollama-local" && (source == "plan" || ollamaCloudModel(reported))
		}
	}
	if m := a.providers.find("ollama-local"); m != nil {
		m.discoveryMu.Lock()
		for id, pick := range m.ollamaPicks {
			if pick.remote && m.now().Before(pick.expires) {
				models[priceKey{"ollama-local", id}] = true
			}
		}
		m.discoveryMu.Unlock()
	}
	return models, rows.Err()
}
