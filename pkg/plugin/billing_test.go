package plugin

import (
	"context"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

func TestBillingOptions(t *testing.T) {
	f := newRecordFixture(t)
	const path = "/v1/billing/anthropic/test"
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	expectRecord(t, f.app, admin, "POST", path, "{}", 400, contract.CodeInvalidRequest)
	expectRecord(t, f.app, f.caller(t, 1, "user:2", "other", "Editor"), "POST", path, "{}", 403, contract.CodeForbidden)
	admin.token = ""
	expectRecord(t, f.app, admin, "POST", path, "{}", 403, contract.CodeIdentityMissing)
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	if _, err := billingClient("fixture", true); err == nil {
		t.Fatal("ignored operator policy")
	}
	if newBillingJob(backend.AppInstanceSettings{JSONData: []byte(`{"anthropicBilling":{"keys":["a"]}}`)}) != nil {
		t.Fatal("started without admin key")
	}
	ambiguous := false
	api := anthropicBilling{get: func(ctx context.Context, path string, q url.Values, out any) error {
		switch path {
		case "workspaces":
			return json.Unmarshal([]byte(`{"data":[{"id":"w","name":"App"}],"has_more":false}`), out)
		case "api_keys":
			if q.Get("after_id") == "" {
				return json.Unmarshal([]byte(`{"data":[{"id":"a","name":"Production","partial_key_hint":"abc...1234","private":"omit"}],"last_id":"a","has_more":true}`), out)
			}
			if q.Get("after_id") != "a" {
				t.Fatal("wrong cursor")
			}
			hint := "not-redacted"
			if ambiguous {
				hint = "abc...1234"
			}
			return json.Unmarshal([]byte(`{"data":[{"id":"b","name":"Other","partial_key_hint":"`+hint+`"}],"has_more":false}`), out)
		}
		t.Fatal("unexpected path")
		return nil
	}}
	opts, err := api.options(t.Context(), "abc-test-1234")
	if err != nil || len(opts.Keys) != 2 || opts.Keys[1].Hint != "" || opts.Match != "a" || opts.Workspaces[0].Name != "App" {
		t.Fatal("wrong defaults")
	}
	ambiguous = true
	if v, err := api.options(t.Context(), "abc-test-1234"); err != nil || v.Match != "" {
		t.Fatal("ambiguous hint selected")
	}
}

const costFixture = `{"data":[{"starting_at":"2026-09-01T00:00:00Z","ending_at":"2026-09-02T00:00:00Z","group":{"model":"sonnet","api_key_id":"a","workspace_id":"w","service_tier":"standard","cost_type":"tokens","token_type":"input_tokens"},"cost":{"amount":"0.000001","list_amount":"0.000002","currency":"USD","requests":null}}],"has_more":true,"next_page":"cursor","data_refreshed_at":"2026-10-05T00:00:00Z"}`
const legacyFixture = `{"data":[{"starting_at":"2026-09-01T00:00:00Z","ending_at":"2026-09-02T00:00:00Z","results":[{"workspace_id":null,"model":"sonnet","currency":"USD","amount":"12.34","cost_type":"tokens","description":"token charges"},{"workspace_id":"other","amount":"50","currency":"USD"}]}],"has_more":false,"next_page":null}`

func TestBillingPages(t *testing.T) {
	from := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	scope := billingScope{Keys: []string{"a"}, Workspaces: []string{"w"}}
	calls := 0
	api := anthropicBilling{get: func(ctx context.Context, path string, q url.Values, out any) error {
		calls++
		if path != analyticsCost || q.Get("api_key_ids[]") != "a" || q.Get("workspace_ids[]") != "w" || len(q["group_by[]"]) != 6 || q.Get("time_bucket_width") != "1d" {
			t.Fatal("wrong query")
		}
		if calls == 2 && q.Get("page") == "cursor" {
			return decodeBilling(&http.Response{StatusCode: 410}, path, out)
		}
		if calls == 1 || calls == 3 {
			if q.Get("page") != "" || q.Get("ending_at") != "2026-10-02T00:00:00Z" {
				t.Fatal("wrong window")
			}
			return json.Unmarshal([]byte(costFixture), out)
		}
		if calls == 4 && q.Get("page") != "cursor" || calls == 5 && q.Get("starting_at") != "2026-10-02T00:00:00Z" {
			t.Fatal("wrong page")
		}
		return json.Unmarshal([]byte(`{"has_more":false,"data":[],"data_refreshed_at":"2026-10-04T00:00:00Z"}`), out)
	}}
	r, err := api.costs(t.Context(), scope, from, from.AddDate(0, 0, 35))
	if err != nil || calls != 5 || len(r.Rows) != 1 || r.Refreshed.Day() != 4 {
		t.Fatal("restart or split failed", err, calls)
	}
	for k, v := range r.Rows {
		if v.Amount != 1 || v.List != 2 || k.Tier != "standard" || k.Token != "input_tokens" {
			t.Fatal("lost precision or duplicated page")
		}
	}
	api.get = func(ctx context.Context, path string, q url.Values, out any) error {
		if path == analyticsCost {
			return decodeBilling(&http.Response{StatusCode: 400, Body: io.NopCloser(strings.NewReader(`{"error":{"message":"not available to organizations with HIPAA readiness"}}`))}, path, out)
		}
		if path == "workspaces" && q.Get("include_default") == "true" {
			return json.Unmarshal([]byte(`{"data":[{"id":"w","name":"Default"}],"has_more":false}`), out)
		}
		if path != legacyCost || q.Get("limit") != "31" {
			t.Fatal("wrong fallback")
		}
		return json.Unmarshal([]byte(legacyFixture), out)
	}
	if _, err := api.costs(t.Context(), scope, from, from.AddDate(0, 0, 1)); err != errWorkspaceOnly {
		t.Fatal("widened key selection")
	}
	scope.Keys = nil
	r, err = api.costs(t.Context(), scope, from, from.AddDate(0, 0, 1))
	if err != nil || !r.Legacy || len(r.Rows) != 1 {
		t.Fatal("fallback", err)
	}
	for k, v := range r.Rows {
		if k.Workspace != "w" || v.Amount != 12340000 {
			t.Fatal("wrong workspace")
		}
	}
	for _, bad := range []string{"1e3", "-1", "1.0000001", "NaN"} {
		if _, ok := billUnits(bad); ok {
			t.Fatal("accepted invalid amount")
		}
	}
}

type fakeBilling func(time.Time, time.Time) (billReport, error)

func (f fakeBilling) costs(_ context.Context, _ billingScope, from, to time.Time) (billReport, error) {
	return f(from, to)
}

func TestBillingLifecycle(t *testing.T) {
	f := newRecordFixture(t)
	app := f.app
	j := newBillingJob(backend.AppInstanceSettings{JSONData: []byte(`{"anthropicBilling":{"keys":["a"]}}`), DecryptedSecureJSONData: map[string]string{"anthropicAdminKey": "test-only"}})
	started := make(chan struct{})
	j.source = fakeBilling(func(from, to time.Time) (billReport, error) { close(started); return billReport{}, errBilling })
	app.billing = j
	caller := f.caller(t, 19, "user:19", "admin", "Admin")
	expectRecord(t, app, caller, "POST", "/v1/billing/anthropic/test", "{}", 400, contract.CodeInvalidRequest)
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("billing never started")
	}
	j.close()
	var state store.BillingSync
	checkStore(t, app.records.db.Read(t.Context(), func(tx *store.Tx) error {
		var err error
		state, err = tx.ReadBilling(19, store.Label(j.provider), j.scopeID, 0, 0, func(store.BillingCost) error { return nil })
		return err
	}))
	if state.NextMS == 0 {
		t.Fatal("missing billing claim for the request organization")
	}
}

func TestBillingSync(t *testing.T) {
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	f := newRecordFixture(t)
	testBillingStore(t, f.app)
}
func testBillingStore(t *testing.T, app *App) {
	ctx := t.Context()
	now := time.Date(2026, 10, 5, 0, 0, 0, 0, time.UTC)
	first := now.AddDate(0, 0, -5)
	calls := 0
	j := &billingJob{provider: "anthropic", scopeID: "a", source: fakeBilling(func(from, to time.Time) (billReport, error) {
		calls++
		if to.Sub(from) != 35*24*time.Hour {
			t.Fatal("wrong window")
		}
		r := billReport{Rows: map[billLine]billValue{}, Refreshed: now.Add(-time.Hour)}
		if calls == 2 {
			return r, errBilling
		}
		if calls == 3 {
			return r, nil
		}
		for i := range 5 {
			k := billLine{first.AddDate(0, 0, i).UnixMilli(), billGroup{Model: "sonnet", Key: "a"}}
			r.Rows[k] = billValue{80000000, 100000000}
		}
		return r, nil
	})}
	app.billing = j
	defer func() { app.billing = nil }()
	syncAt := func(org int64, at time.Time) time.Time {
		next, err := j.syncCosts(ctx, app.records, org, at)
		if err != nil {
			t.Fatal(err)
		}
		return next
	}
	next := syncAt(17, now)
	if delay := next.Sub(now); delay < 6*time.Hour || delay >= 6*time.Hour+10*time.Minute {
		t.Fatalf("unexpected billing sync delay %v", delay)
	}
	syncAt(17, now.Add(6*time.Hour-time.Second))
	if calls != 1 {
		t.Fatal("replica fetched twice")
	}
	read := func(org int64, admin bool, user string) *billingSummary {
		result, err := app.readUsage(ctx, recordCaller{org: org, admin: admin, sub: "user:1"}, usageQuery{admin: admin, user: user, from: first.UnixMilli(), to: now.UnixMilli(), interval: billDayMS})
		if err != nil {
			t.Fatal(err)
		}
		return result.Billing
	}
	b := read(17, true, "")
	if len(b.Rows) != 5 || b.Rows[0].Billed != nil || *b.Rows[1].Billed != "0.80000000" || len(b.Discounts) != 1 || b.Discounts[0].Percent != "20.00" {
		t.Fatal("wrong delay or discount", b)
	}
	if read(17, false, "") != nil || read(17, true, "one") != nil || len(read(18, true, "").Rows) != 0 {
		t.Fatal("billing leaked")
	}
	next = syncAt(17, next)
	if b = read(17, true, ""); b.Status != "failed" || len(b.Rows) != 5 {
		t.Fatal("failure lost history")
	}
	syncAt(17, next)
	if len(read(17, true, "").Rows) != 0 {
		t.Fatal("refetch retained stale charges")
	}
}

func TestBillingDifference(t *testing.T) {
	b := billingSummary{days: map[billingDay]*billingComparison{}, Checked: 10 * billDayMS, Refreshed: 9 * billDayMS}
	a := usageSample{usageModel: usageModel{Provider: "anthropic", Reported: "sonnet"}, stamp: 8*billDayMS + 1, requests: 1}
	estimate := int64(900000)
	a.values[estimatedSlot] = &estimate
	a.known[estimatedSlot] = 1
	b.estimate(&a)
	b.day(billingDay{8 * billDayMS, "sonnet"}).amount.SetInt64(80000000)
	a.stamp -= billDayMS
	a.incompletePrice = true
	b.estimate(&a)
	clipped := billingSummary{days: make(map[billingDay]*billingComparison), Checked: b.Checked, Refreshed: b.Refreshed}
	clipped.day(billingDay{7 * billDayMS, "sonnet"})
	clipped.day(billingDay{8 * billDayMS, "sonnet"})
	clipped.finish(nil, 7*billDayMS+usageHourMS, 9*billDayMS-usageHourMS)
	if len(clipped.Rows) != 0 {
		t.Fatal("compared partial days")
	}
	b.finish(nil, 7*billDayMS, 9*billDayMS)
	if len(b.Rows) != 2 || *b.Rows[0].Difference != "-0.10000000" || b.Rows[1].Unknown != 1 || b.Rows[1].Difference != nil {
		t.Fatal("incorrect conversion or partial comparison")
	}
}

func TestBillingDiscountAlias(t *testing.T) {
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	f := newRecordFixture(t)
	ctx := t.Context()
	db := f.app.records.db
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	caller := recordCaller{org: 1, sub: "user:1", admin: true}
	const model = "sonnet-20251201"
	const catalog = `{"data":[{"id":"anthropic/sonnet","pricing":{"prompt":"0.000003","completion":"0.000015","input_cache_read":"0.0000003","input_cache_write":"0.00000375"}}]}`
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 0, 3)
	setFixturePriceCatalog(t, f.app, func(row *store.PriceCatalog) {
		row.FetchedMS = 1
		row.ExpiresMS = time.Now().Add(time.Hour).UnixMilli()
		row.Payload = catalog
	})
	job := &billingJob{provider: "anthropic", scopeID: "test", source: fakeBilling(func(_, _ time.Time) (billReport, error) {
		r := billReport{Rows: map[billLine]billValue{}, Refreshed: end}
		for i := range 3 {
			r.Rows[billLine{start.AddDate(0, 0, i).UnixMilli(), billGroup{Model: model}}] = billValue{240000, 300000}
		}
		return r, nil
	})}
	if _, err := job.syncCosts(ctx, f.app.records, 1, end); err != nil {
		t.Fatal(err)
	}
	a := usageAttempt{id: "alias", provider: "anthropic", requested: "sonnet", reported: model, wire: wireMessages, started: start, terminal: true, status: "ok"}
	a.observe([]byte(`{"usage":{"input_tokens":1000,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}`))
	checkStore(t, db.Write(ctx, func(tx *store.Tx) error {
		return a.insert(tx.Context(), tx, caller, &usageTurn{purpose: "chat"})
	}))
	read := func(want string) *billingSummary {
		t.Helper()
		f.app.billing = job
		report, err := f.app.readUsage(ctx, caller, usageQuery{admin: true, from: start.UnixMilli(), to: end.UnixMilli(), interval: billDayMS})
		f.app.billing = nil
		if err != nil {
			t.Fatal(err)
		}
		b := report.Billing
		if len(b.Rows) != 3 {
			t.Fatalf("expected three billing days, got %d", len(b.Rows))
		}
		if row := b.Rows[2]; row.Model != model || row.Estimate != want {
			t.Fatalf("want %s for %s, got %s for %s", want, model, row.Estimate, row.Model)
		}
		return b
	}
	before := read("0.00300000")
	if len(before.Discounts) != 1 || before.Discounts[0].Model != model {
		t.Fatal("missing dated offer", before.Discounts)
	}
	d := before.Discounts[0]
	save := func(id, date string) {
		t.Helper()
		body := jsonBytes(t, map[string]any{"provider": "anthropic", "model": id, "rates": d.Rates, "appliesFrom": date})
		expectRecord(t, f.app, admin, "PUT", pricePath, string(body), 200, "")
	}
	save(d.Model, "2026-01-02")
	read("0.00300000")
	save(d.Model, "2026-01-01")
	after := read("0.00240000")
	if len(after.Discounts) != 1 || after.Discounts[0].Rates != nil ||
		after.Rows[2].Difference == nil || *after.Rows[2].Difference != "0.00000000" {
		t.Fatal("discount did not reconcile the alias")
	}
	d.Rates["input"] = "2"
	save("sonnet", "2026-01-02")
	read("0.00240000")
	save("sonnet", "2026-01-01")
	read("0.00200000")
}

func TestBillingDiscount(t *testing.T) {
	rates := catalogRates{"prompt": "3", "completion": "15", "input_cache_read": "0.3", "input_cache_write": "3.75"}
	prices := &usagePrices{catalog: &priceCatalog{ids: map[string]*catalogPrice{"anthropic/sonnet": {rates: rates}}}}
	ratios := []*big.Rat{big.NewRat(4, 5), big.NewRat(4, 5), big.NewRat(4, 5)}
	d, ok := steadyDiscount("sonnet", ratios, prices)
	if !ok || d.Rates["input"] != "2.400000000000" {
		t.Fatal("wrong discounted rate", d)
	}
	ratios[2] = big.NewRat(3, 4)
	if _, ok = steadyDiscount("sonnet", ratios, prices); ok {
		t.Fatal("inconsistent discount")
	}
}
