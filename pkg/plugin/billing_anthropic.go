package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const adminOrigin = "https://api.anthropic.com"
const analyticsCost = "analytics/cost"
const legacyCost = "cost_report"

var (
	errBilling       = errors.New("billing data unavailable")
	errExpiredPage   = errors.New("expired billing cursor")
	errLegacy        = errors.New("analytics unavailable")
	errWorkspaceOnly = errors.New("legacy billing requires whole workspaces")
	billDecimal      = regexp.MustCompile(`^[0-9]{1,10}(\.[0-9]{1,6})?$`)
)

type billingScope struct {
	Keys             []string `json:"keys"`
	Workspaces       []string `json:"workspaces"`
	defaultWorkspace string
}

func (s billingScope) valid() bool {
	if len(s.Keys)+len(s.Workspaces) == 0 || len(s.Keys) > 100 || len(s.Workspaces) > 100 {
		return false
	}
	for _, id := range slices.Concat(s.Keys, s.Workspaces) {
		if id == "" || len(id) > 128 || strings.TrimSpace(id) != id {
			return false
		}
	}
	return true
}

type billGroup struct {
	Model     string `json:"model"`
	Key       string `json:"api_key_id"`
	Workspace string `json:"workspace_id"`
	Tier      string `json:"service_tier"`
	Kind      string `json:"cost_type"`
	Token     string `json:"token_type"`
}
type billLine struct {
	Day int64
	billGroup
}

// amounts are millionths of a cent, preserving all six decimal places
type billValue struct{ Amount, List int64 }
type billReport struct {
	Rows      map[billLine]billValue
	Refreshed time.Time
	Legacy    bool
}
type billingSource interface {
	costs(context.Context, billingScope, time.Time, time.Time) (billReport, error)
}

type anthropicBilling struct {
	get func(context.Context, string, url.Values, any) error
}

func billingClient(key string, beta bool) (*netpolicy.Client, error) {
	if key == "" || len(key) > 4096 {
		return nil, errBilling
	}
	headers := map[string]string{"X-Api-Key": key, "Anthropic-Version": "2026-10-21"}
	if beta {
		headers["Anthropic-Beta"] = "analytics-usage-cost-2026-08-24"
	}
	cfg := netpolicy.Config{Kind: netpolicy.Model, Endpoint: adminOrigin, SecretHeaders: headers, Timeout: 20 * time.Second, MaxResponseBytes: 8 << 20}
	if raw := strings.TrimSpace(os.Getenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS")); raw != "" {
		for origin := range strings.SplitSeq(raw, ",") {
			cfg.AllowedOrigins = append(cfg.AllowedOrigins, strings.TrimSpace(origin))
		}
	}
	return netpolicy.New(cfg)
}

func anthropicAdmin(key string) anthropicBilling {
	return anthropicBilling{get: func(ctx context.Context, path string, q url.Values, out any) error {
		client, err := billingClient(key, path == analyticsCost)
		if err != nil {
			return errBilling
		}
		defer client.CloseIdleConnections()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, adminOrigin+"/v1/organizations/"+path+"?"+q.Encode(), nil)
		if err != nil {
			return errBilling
		}
		resp, err := client.Do(req)
		if err != nil {
			return errBilling
		}
		defer resp.Body.Close()
		if err := decodeBilling(resp, path, out); err != nil {
			return err
		}
		// do not expose a credential echoed in a provider-controlled name or dimension
		data, err := json.Marshal(out)
		if err != nil || strings.Contains(string(data), key) {
			return errBilling
		}
		return nil
	}}
}

func decodeBilling(resp *http.Response, path string, out any) error {
	switch resp.StatusCode {
	case http.StatusGone:
		return errExpiredPage
	case http.StatusOK:
		data, err := io.ReadAll(resp.Body)
		if err == nil && json.Unmarshal(data, out) == nil {
			return nil
		}
	case http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound:
		var body struct{ Error struct{ Message string } }
		if path == analyticsCost && json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&body) == nil {
			msg := strings.ToLower(body.Error.Message)
			if strings.Contains(msg, "hipaa") || strings.Contains(msg, "not available") || strings.Contains(msg, "not enabled") {
				return errLegacy
			}
		}
	}
	return errBilling
}

type costFields struct {
	Amount   string `json:"amount"`
	List     string `json:"list_amount"`
	Currency string `json:"currency"`
}
type costBucket struct {
	Start   time.Time  `json:"starting_at"`
	End     time.Time  `json:"ending_at"`
	Group   *billGroup `json:"group"`
	Cost    costFields `json:"cost"`
	Results []struct {
		billGroup
		costFields
	} `json:"results"`
}
type costPage struct {
	Data      []costBucket    `json:"data"`
	More      *bool           `json:"has_more"`
	Next      string          `json:"next_page"`
	Refreshed json.RawMessage `json:"data_refreshed_at"`
}

func (a anthropicBilling) costs(ctx context.Context, s billingScope, from, to time.Time) (billReport, error) {
	if !s.valid() || !from.Before(to) {
		return billReport{}, errBilling
	}
	report, err := a.fetch(ctx, s, from, to, analyticsCost)
	if err != errLegacy {
		return report, err
	}
	// the legacy endpoint cannot isolate keys, even within one workspace
	if len(s.Keys) > 0 {
		return billReport{}, errWorkspaceOnly
	}
	// legacy reports encode the default workspace as null
	var page struct {
		Data []billingOption
		More *bool `json:"has_more"`
	}
	q := url.Values{"include_default": {"true"}, "ids[]": s.Workspaces, "limit": {"100"}}
	if err := a.get(ctx, "workspaces", q, &page); err != nil || page.More == nil || *page.More || len(page.Data) != len(s.Workspaces) {
		return billReport{}, errBilling
	}
	for _, workspace := range page.Data {
		if workspace.Name == "Default" {
			s.defaultWorkspace = workspace.ID
		}
	}
	return a.fetch(ctx, s, from, to, legacyCost)
}

func (a anthropicBilling) fetch(ctx context.Context, s billingScope, from, to time.Time, path string) (billReport, error) {
	for attempt := 0; attempt < 2; attempt++ {
		report := billReport{Rows: make(map[billLine]billValue), Legacy: path == legacyCost}
		var err error
		for start := from; start.Before(to); {
			end := start.AddDate(0, 0, 31)
			if end.After(to) {
				end = to
			}
			err = a.window(ctx, s, start, end, path, &report)
			if err != nil {
				break
			}
			start = end
		}
		if err == nil {
			return report, nil
		}
		if err != errExpiredPage {
			return billReport{}, err
		}
	}
	return billReport{}, errBilling
}

func (a anthropicBilling) window(ctx context.Context, s billingScope, from, to time.Time, path string, r *billReport) error {
	q := url.Values{"starting_at": {from.Format(time.RFC3339)}, "ending_at": {to.Format(time.RFC3339)}, "group_by[]": {"workspace_id", "description"}, "limit": {"31"}}
	if !r.Legacy {
		q["group_by[]"] = []string{"model", "api_key_id", "workspace_id", "service_tier", "cost_type", "token_type"}
		q["api_key_ids[]"] = s.Keys
		q["workspace_ids[]"] = s.Workspaces
		q.Set("time_bucket_width", "1d")
		q.Set("limit", "1000")
	}
	for i := 0; i < 100; i++ {
		var p costPage
		if err := a.get(ctx, path, q, &p); err != nil {
			return err
		}
		if p.More == nil || p.Data == nil {
			return errBilling
		}
		if !r.Legacy {
			var stamp time.Time
			if json.Unmarshal(p.Refreshed, &stamp) != nil || stamp.IsZero() && len(p.Data) > 0 {
				return errBilling
			}
			if !stamp.IsZero() && (r.Refreshed.IsZero() || stamp.Before(r.Refreshed)) {
				r.Refreshed = stamp
			}
		}
		for _, b := range p.Data {
			if b.Start.Before(from) || b.End.After(to) || b.Start.UTC().Truncate(24*time.Hour) != b.Start.UTC() || b.End.Sub(b.Start) != 24*time.Hour {
				return errBilling
			}
			if r.Legacy {
				if b.Results == nil {
					return errBilling
				}
				for _, result := range b.Results {
					if result.Workspace == "" {
						result.Workspace = s.defaultWorkspace
					}
					if slices.Contains(s.Workspaces, result.Workspace) {
						if err := r.add(b.Start, result.billGroup, result.costFields); err != nil {
							return err
						}
					}
				}
			} else {
				if b.Group == nil || len(s.Keys) > 0 && !slices.Contains(s.Keys, b.Group.Key) || len(s.Workspaces) > 0 && !slices.Contains(s.Workspaces, b.Group.Workspace) {
					return errBilling
				}
				if err := r.add(b.Start, *b.Group, b.Cost); err != nil {
					return err
				}
			}
		}
		if !*p.More {
			return nil
		}
		if p.Next == "" || p.Next == q.Get("page") || len(p.Next) > 4096 {
			return errBilling
		}
		q.Set("page", p.Next)
	}
	return errBilling
}

func billUnits(v string) (int64, bool) {
	if !billDecimal.MatchString(v) {
		return 0, false
	}
	n, valid := new(big.Rat).SetString(v)
	if !valid {
		return 0, false
	}
	n.Mul(n, big.NewRat(1000000, 1))
	return n.Num().Int64(), n.IsInt() && n.Num().IsInt64()
}

func (r *billReport) add(start time.Time, g billGroup, c costFields) error {
	for _, v := range []string{g.Model, g.Key, g.Workspace, g.Tier, g.Kind, g.Token} {
		if len(v) > 256 || hasHiddenCharacters(v) {
			return errBilling
		}
	}
	k := billLine{start.UnixMilli(), g}
	old := r.Rows[k]
	amount, ok := billUnits(c.Amount)
	list, listed := billUnits(c.List)
	if !ok || !r.Legacy && !listed || c.Currency != "USD" || old.Amount+amount < 0 || old.List+list < 0 || len(r.Rows) >= 100000 {
		return errBilling
	}
	r.Rows[k] = billValue{old.Amount + amount, old.List + list}
	return nil
}
