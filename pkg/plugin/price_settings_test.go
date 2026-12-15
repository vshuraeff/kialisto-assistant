package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

const pricePath = "/v1/usage/prices"
const overrideBody = `{"provider":"openai","model":"gpt-6.2-sol","rates":{"input":"1.5","output":"5","cacheRead":"0","cacheWrite":"2.5"}}`

func datedOverride(date string) string {
	return `{"appliesFrom":"` + date + `",` + overrideBody[1:]
}

func TestOllamaRemoteAlias(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/show" {
			t.Errorf("unexpected probe %s", r.URL.Path)
		}
		w.Write([]byte(`{"remote_host":"https://ollama.com","capabilities":["tools"]}`))
	}))
	t.Cleanup(server.Close)
	spec, _ := catalogSpec("ollama-local")
	m := newModelEndpoint(spec, providerSettings{Endpoint: server.URL + "/v1"}, "", time.Second)
	ctx := context.WithValue(t.Context(), usageKeyContext{}, &usageTurn{})
	ctx = context.WithValue(ctx, upstreamCallKey{}, &upstreamCall{model: "alias"})
	m.discoverOllamaPick(ctx, contract.Model{ID: "alias"})
	if !m.beginUsage(ctx, "text/event-stream").remoteOllama {
		t.Fatal("lost remote host from model metadata")
	}
}

func TestPriceSettings(t *testing.T) {
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	f := newRecordFixture(t)
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	other := f.caller(t, 2, "user:1", "admin", "Admin")
	for _, method := range []string{"GET", "PUT", "DELETE"} {
		for _, role := range []string{"Viewer", "Editor"} {
			member := f.caller(t, 1, "user:2", "member", role)
			expectRecord(t, f.app, member, method, pricePath, overrideBody, 403, contract.CodeForbidden)
		}
		unsigned := admin
		unsigned.token = ""
		expectRecord(t, f.app, unsigned, method, pricePath, overrideBody, 403, contract.CodeIdentityMissing)
	}
	for _, invalid := range []string{
		"{}", `{"enabled":true,"model":"x"}`,
		`{"enabled":false,"appliesFrom":"1970-01-01"}`,
		datedOverride(""), datedOverride("1969-12-31"), datedOverride("2025-02-29"),
		datedOverride("2023-01-01T01:00:00Z"), datedOverride("9999-12-31"),
		strings.Replace(overrideBody, "openai", "ollama-local", 1),
		strings.Replace(overrideBody, "openai", "other", 1),
		strings.Replace(overrideBody, "1.5", "-1", 1),
		strings.Replace(overrideBody, "1.5", "1e100", 1),
		strings.Replace(overrideBody, `"cacheRead":"0",`, "", 1),
		strings.Replace(overrideBody, `"cacheRead":"0"`, `"cacheRead":"0","requestUSD":"5"`, 1),
	} {
		expectRecord(t, f.app, admin, "PUT", pricePath, invalid, 400, contract.CodeInvalidRequest)
	}
	testPriceOverrides(t, f.app, admin, other)
}

func testPriceOverrides(t *testing.T, app *App, admin, other testCaller) {
	t.Helper()
	for _, caller := range []testCaller{admin, other} {
		expectRecord(t, app, caller, "PUT", pricePath, `{"enabled":false}`, 200, "")
	}
	reset := pricePath + "?provider=openai&model=gpt-6.2-sol"
	expectRecord(t, app, admin, "PUT", pricePath, overrideBody, 200, "")
	expectRecord(t, app, other, "DELETE", reset, "", 200, "")
	check := func(c testCaller, want string) {
		t.Helper()
		result := expectRecord(t, app, c, "GET", pricePath, "", 200, "")
		if result["enabled"] != false || result["refreshing"] != false {
			t.Fatal("disabled catalog in use")
		}
		for _, item := range result["items"].([]any) {
			row := item.(map[string]any)
			if row["provider"] == "openai" && row["model"] == "gpt-6.2-sol" {
				if row["appliesFrom"] != time.Now().UTC().Format(time.DateOnly) {
					t.Fatalf("unexpected default date: %+v", row)
				}
				if want == "" || row["source"] != "admin" || row["rates"].(map[string]any)["input"] != want {
					t.Fatalf("unexpected price: %+v", row)
				}
				return
			}
		}
		if want != "" {
			t.Fatal("missing override")
		}
	}
	check(admin, "1.5")
	check(other, "")
	expectRecord(t, app, admin, "PUT", pricePath, strings.Replace(overrideBody, "1.5", "0", 1), 200, "")
	check(admin, "0")
	expectRecord(t, app, admin, "DELETE", reset, "", 200, "")
	check(admin, "")
}

func TestPriceFeedAndReadTimeEstimates(t *testing.T) {
	data, err := os.ReadFile("testdata/usage/openrouter-models.json")
	if err != nil {
		t.Fatal(err)
	}
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RequestURI() != "/api/v1/models" || r.Method != http.MethodGet || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("unexpected public catalog request")
		}
		w.Header().Set("Cache-Control", "max-age=1")
		switch hits.Add(1) {
		case 1:
			w.Header().Set("ETag", `"first"`)
			w.Write([]byte(strings.Replace(string(data), `"id":`, `"description":"not needed for pricing","id":`, 1)))
		case 2:
			if r.Header.Get("If-None-Match") != `"first"` {
				t.Error("missing conditional request")
			}
			w.WriteHeader(http.StatusNotModified)
		case 3:
			w.Write([]byte(strings.Replace(string(data), "0.000002", "0.000007", 1)))
		case 4:
			w.Write([]byte(`{"data":[]}`))
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	t.Cleanup(server.Close)
	pointProvider(t, "openrouter", server.URL+"/api/v1")
	f := newRecordFixture(t)
	a := f.app
	admin := f.caller(t, 1, "user:1", "admin", "Admin")
	a.providers.saved["openai"] = providerSettings{DefaultModel: "gpt-6.2-sol"}
	get := func() map[string]any { return expectRecord(t, a, admin, "GET", pricePath, "", 200, "") }
	list := get()
	if list["enabled"] != true || list["refreshing"] != true {
		t.Fatal("first read did not schedule a public refresh")
	}
	for deadline := time.Now().Add(3 * time.Second); list["fetchedMs"] == float64(0) && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
		list = get()
	}
	row := list["items"].([]any)[0].(map[string]any)
	if hits.Load() != 1 || row["source"] != "catalog" || row["catalogId"] != "openai/gpt-6.2-sol" || row["tiered"] != true {
		t.Fatalf("unexpected catalog display %+v", list)
	}
	ctx := t.Context()
	for i := 0; i < 4; i++ {
		setFixturePriceCatalog(t, a, func(row *store.PriceCatalog) { row.ExpiresMS = 0 })
		next, err := a.records.refreshPriceCatalog(ctx)
		if i < 2 && (err != nil || time.Until(next) < minCatalogTTL-time.Second) || i >= 2 && err == nil {
			t.Fatalf("refresh %d: %v %v", i, next, err)
		}
	}
	if hits.Load() != 5 {
		t.Fatalf("got %d price requests", hits.Load())
	}
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", "https://example.invalid")
	if _, err := a.records.refreshPriceCatalog(ctx); err == nil || hits.Load() != 5 {
		t.Fatal("catalog bypassed operator origins")
	}

	// read a real ledger row in a new instance after a failed refresh
	app := f.open(t)
	defer app.Dispose()
	expectRecord(t, app, admin, "PUT", pricePath, `{"enabled":false}`, 200, "")
	spec, _ := catalogSpec("openrouter")
	app.providers.enabled = append(app.providers.enabled, &modelEndpoint{spec: spec})
	if list := expectRecord(t, app, admin, "GET", pricePath, "", 200, ""); list["enabled"] != true || list["connected"] != true {
		t.Fatal("connected openrouter should still use public prices")
	}
	var catalog store.PriceCatalog
	checkStore(t, a.records.db.Read(ctx, func(tx *store.Tx) error {
		var err error
		catalog, _, err = tx.PriceCatalog(store.ID(a.records.installation), true)
		return err
	}))
	var snapshots []store.PriceSnapshot
	checkStore(t, fixtureDB(t, a).Where("installation_id = ?", a.records.installation).Find(&snapshots).Error)
	if len(snapshots) != 1 || strings.Contains(snapshots[0].Payload, "description") ||
		!strings.Contains(catalog.Payload, `0.000007"`) {
		t.Fatal("refresh should replace the live catalog but retain the first snapshot")
	}
	testRepriceLedger(t, app, admin)
}

func setFixturePriceCatalog(t *testing.T, app *App, update func(*store.PriceCatalog)) {
	t.Helper()
	checkStore(t, app.records.db.Write(t.Context(), func(tx *store.Tx) error {
		id := store.ID(app.records.installation)
		row, _, err := tx.PriceCatalog(id, true)
		if err != nil {
			return err
		}
		old := row.FetchedMS
		row.InstallationID = id
		update(&row)
		ok, err := tx.PutPriceCatalog(row, old)
		if err == nil && !ok {
			return store.ErrInvalid
		}
		return err
	}))
}

func testRepriceLedger(t *testing.T, app *App, admin testCaller) {
	t.Helper()
	ctx := t.Context()
	db := app.records.db
	const chat = "abc00000-1234-4321-abcd-000000000001"
	const local = "abc00000-1234-4321-abcd-000000000002"
	const period = "?from=0&to=7200000&interval=hour"
	const me = "/v1/usage/me"
	const users = "/v1/usage/users"
	const lifetime = me + "/conversations/"
	caller := recordCaller{org: 1, sub: "user:1"}
	read := func(path string) usageReport {
		t.Helper()
		body := jsonBytes(t, expectRecord(t, app, admin, "GET", path, "", 200, ""))
		var result usageReport
		if err := json.Unmarshal(body, &result); err != nil || strings.Contains(string(body), "input_tokens") {
			t.Fatalf("bad usage response for %s: %v", path, err)
		}
		return result
	}
	write := func(a usageAttempt, fixture, conversation string) error {
		if fixture != "" {
			raw, err := os.ReadFile("testdata/usage/" + fixture + ".json")
			if err != nil {
				return err
			}
			a.observe(raw)
		}
		return db.Write(ctx, func(tx *store.Tx) error {
			return a.insert(tx.Context(), tx, caller, &usageTurn{purpose: "chat", conversation: conversation})
		})
	}
	insert := func(a usageAttempt, fixture, conversation string) {
		t.Helper()
		checkStore(t, write(a, fixture, conversation))
	}

	a := usageAttempt{id: "price-test", provider: "openai", requested: "gpt-6.2-sol", wire: wireResponses, started: time.Unix(1, 0), terminal: true, status: "ok"}
	if app.records.cfg.Kind != store.Memory {
		// a request committed after the price lookup belongs to the next report.
		var before usageReport
		checkStore(t, db.Read(ctx, func(tx *store.Tx) error {
			prices, err := app.usagePrices(tx.Context(), tx, caller.org)
			if err != nil {
				return err
			}
			written := make(chan error, 1)
			go func() { written <- write(a, "openai-responses-completed", chat) }()
			if err := <-written; err != nil {
				return err
			}
			before, err = readUsageRows(tx.Context(), tx, prices, caller, usageQuery{conversation: chat})
			return err
		}))
		if before.Total.Requests != 0 {
			t.Fatalf("usage changed within the pricing snapshot: %+v", before.Total)
		}
	} else {
		insert(a, "openai-responses-completed", chat)
	}
	check := func(source, input, amount string) {
		t.Helper()
		for _, path := range []string{me + period, users + period, users + "/" + usageUserID(1, caller.sub) + period, lifetime + chat} {
			report := read(path)
			total := report.Total
			cost := total.Values["estimatedMicroUSD"]
			if cost == nil || *cost != amount || total.Known["estimatedMicroUSD"] != 1 || total.Unpriced != 0 || total.Free || total.Values["reportedMicroUSD"] != nil {
				t.Fatalf("%s unexpected estimate %+v", path, total)
			}
			if path == lifetime+chat {
				continue
			}
			if len(report.Breakdown) != 1 || len(report.Breakdown[0].Prices) != 1 || report.Breakdown[0].PriceSource != source {
				t.Fatalf("%s missing %s price", path, source)
			}
			price := report.Breakdown[0].Prices[0]
			if price.Requests != 1 || price.Source != source || price.Rates == nil || price.Rates.Input != input ||
				(source == "catalog") != (price.CatalogID == "openai/gpt-6.2-sol") {
				t.Fatalf("%s unexpected model price %+v", path, price)
			}
		}
	}
	check("catalog", "2", "184")
	expectRecord(t, app, admin, "PUT", pricePath, overrideBody, 200, "")
	check("catalog", "2", "184")
	expectRecord(t, app, admin, "PUT", pricePath, datedOverride("1970-01-01"), 200, "")
	check("admin", "1.5", "111")
	expectRecord(t, app, admin, "DELETE", pricePath+"?provider=openai&model=gpt-6.2-sol", "", 200, "")
	check("catalog", "2", "184")
	var ledger store.UsageLedger
	checkStore(t, fixtureDB(t, app).Take(&ledger, "org_id = ? AND request_id = ?", 1, "price-test").Error)
	if ledger.CostUSDMicro != nil {
		t.Fatal("price change rewrote the ledger")
	}

	// two requests at the base rate share one hour. a later request uses a higher tier.
	a.id = "same-rate"
	insert(a, "openai-responses-completed", chat)
	checkStore(t, rollupUsage(ctx, db, 1, time.Unix(3600, 0)))
	a.id, a.started = "higher-tier", time.Unix(3601, 0)
	a.observe([]byte(`{"type":"response.completed","response":{"model":"gpt-6.3-astra","usage":{"input_tokens":272001,"output_tokens":11,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0}}}}`))
	insert(a, "", chat)
	b := usageAttempt{started: a.started, status: "ok", terminal: true, id: "cache", provider: "anthropic", requested: "claude-opus-5-5", wire: wireMessages}
	insert(b, "anthropic-cache", chat)
	b.id, b.provider, b.requested, b.wire = "reported", "openrouter", "openai/gpt-6.2-sol", wireCompletions
	insert(b, "openrouter-chat", chat)
	b.id, b.provider = "local", "ollama-local"
	insert(b, "", local)
	b.id, b.provider = "missing", "custom"
	insert(b, "openai-chat", chat)
	page := read(me + period)
	sum := page.Total
	if sum.Requests != 7 || sum.Unpriced != 1 || sum.Free || sum.Known["estimatedMicroUSD"] != 5 ||
		*sum.Values["estimatedMicroUSD"] != "1108689" || *sum.Values["reportedMicroUSD"] != "950000" || len(page.Breakdown) != 5 {
		t.Fatalf("wrong combined costs %+v", sum)
	}
	for _, group := range page.Breakdown {
		switch group.Model.Provider {
		case "openai":
			if len(group.Prices) != 2 || group.PriceSource != "catalog" {
				t.Fatalf("lost tiers %+v", group)
			}
			for _, price := range group.Prices {
				if price.Rates == nil || price.Requests != map[string]int64{"2": 2, "4": 1}[price.Rates.Input] {
					t.Fatalf("wrong tier count %+v", price)
				}
			}
		case "openrouter":
			if group.PriceSource != "reported" || group.Total.Values["estimatedMicroUSD"] != nil {
				t.Fatal("estimated a reported charge")
			}
		case "custom":
			if group.PriceSource != "none" || group.Total.Unpriced != 1 || group.Total.Free {
				t.Fatal("missing price counted as free")
			}
		case "ollama-local":
			if group.PriceSource != "local" || !group.Total.Free {
				t.Fatal("local price missing")
			}
		}
	}
	if total := read(lifetime + local).Total; !total.Free || total.Unpriced != 0 || *total.Values["estimatedMicroUSD"] != "0" {
		t.Fatalf("local chat %+v", total)
	}
	if read(lifetime + chat).Total.Free {
		t.Fatal("non-local chat counted as free")
	}

	// simulate incomplete coverage even though current rollups group by cost source.
	const firstHour = me + "?from=0&to=3600000"
	fixture := fixtureDB(t, app)
	checkStore(t, fixture.Model(&store.UsageHour{}).Where("org_id = ?", 1).Update("n_input", 1).Error)
	if total := read(firstHour).Total; total.Unpriced != 2 || total.Values["estimatedMicroUSD"] != nil {
		t.Fatal("estimated a group with incomplete input")
	}
	checkStore(t, fixture.Model(&store.UsageHour{}).Where("org_id = ?", 1).
		Updates(map[string]any{"n_input": 2, "n_cost": 1, "cost_usd_micro": 23}).Error)
	mixed := read(firstHour)
	if mixed.Total.Unpriced != 1 || mixed.Total.Values["estimatedMicroUSD"] != nil ||
		*mixed.Total.Values["reportedMicroUSD"] != "23" || mixed.Breakdown[0].PriceSource != "mixed" || len(mixed.Breakdown[0].Prices) != 2 {
		t.Fatalf("estimated a partially reported hour %+v", mixed.Total)
	}

	const cloudPeriod = me + "?from=7200000&to=10800000"
	b = usageAttempt{id: "cloud", provider: "ollama-local", requested: "glm-5.3-flash:cloud", wire: wireCompletions, started: time.Unix(7201, 0), status: "ok", terminal: true}
	b.observe([]byte(`{"model":"plain","usage":{"prompt_tokens":10,"completion_tokens":2}}`))
	insert(b, "", chat)
	b.id, b.requested = "remote", "alias"
	b.observe([]byte(`{"remote_host":"https://ollama.com","model":"plain"}`))
	insert(b, "", chat)
	checkPlan := func(want int64) {
		t.Helper()
		report := read(cloudPeriod)
		total := report.Total
		if total.Requests != 2 || total.Free || total.OllamaPlanRequests != want || total.Unpriced != want || len(report.Breakdown) != 2 {
			t.Fatalf("wrong plan totals %+v", total)
		}
		for _, g := range report.Breakdown {
			if g.Total.Free || g.Total.Unpriced == 1 && (g.PriceSource != "plan" || g.Total.Values["estimatedMicroUSD"] != nil || g.Prices[0].Rates != nil) {
				t.Fatalf("wrong cloud price %+v", g)
			}
		}
		if cost := total.Values["estimatedMicroUSD"]; want == 2 && cost != nil || want == 0 && (cost == nil || *cost != "50") {
			t.Fatalf("wrong cloud estimate %+v", total)
		}
		var list priceList
		body := jsonBytes(t, expectRecord(t, app, admin, "GET", pricePath, "", 200, ""))
		if err := json.Unmarshal(body, &list); err != nil {
			t.Fatal(err)
		}
		var found int
		for _, item := range list.Items {
			if item.Provider == "ollama-local" && (item.Model == "glm-5.3-flash:cloud" || item.Model == "alias") {
				found++
				if want == 2 && (item.Source != "plan" || item.Rates != nil) || want == 0 && (item.Source != "admin" || item.Rates == nil) {
					t.Fatalf("wrong price setting %+v", item)
				}
			}
		}
		if found != 2 {
			t.Fatalf("found %d cloud models in settings", found)
		}
	}
	checkPlan(2)
	for _, model := range []string{"glm-5.3-flash:cloud", "alias"} {
		body := strings.NewReplacer("openai", "ollama-local", "gpt-6.2-sol", model).Replace(datedOverride("1970-01-01"))
		expectRecord(t, app, admin, "PUT", pricePath, body, 200, "")
	}
	checkPlan(0)
	checkStore(t, rollupUsage(ctx, db, 1, time.Unix(10800, 0)))
	checkPlan(0)
	for _, model := range []string{"glm-5.3-flash:cloud", "alias"} {
		expectRecord(t, app, admin, "DELETE", pricePath+"?provider=ollama-local&model="+model, "", 200, "")
	}
	checkPlan(2)
	testProviderCosts(t, app, insert, read)
	testMixedClaudeChat(t, insert, read)
	testRollupModifiers(t, app, insert, read)
	testDailyPrices(t, app, admin, caller, read)
}

func testRollupModifiers(t *testing.T, app *App, insert func(usageAttempt, string, string), read func(string) usageReport) {
	t.Helper()
	const chat = "abc00000-1234-4321-abcd-000000000101"
	const period = "?from=28800000&to=32400000"
	for _, tier := range []string{"default", "batch", "priority"} {
		a := usageAttempt{id: "tier-" + tier, provider: "openai", requested: "gpt-6.2-sol", wire: wireResponses, started: time.Unix(28801, 0), status: "ok", terminal: true}
		a.observe([]byte(`{"type":"response.completed","response":{"service_tier":"` + tier + `","usage":{"input_tokens":100,"output_tokens":20,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0}}}}`))
		insert(a, "", chat)
	}
	for i, modifier := range []string{`"inference_geo":"global"`, `"inference_geo":"us"`, `"speed":"fast"`} {
		a := usageAttempt{id: fmt.Sprintf("claude-rate-%d", i), provider: "anthropic", requested: "claude-sonnet-5-5", wire: wireMessages, started: time.Unix(28801, 0), status: "ok", terminal: true}
		a.observe([]byte(`{"usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,` + modifier + `}}`))
		insert(a, "", chat)
	}
	check := func(amount string, unpriced int64) {
		t.Helper()
		for _, path := range []string{"/v1/usage/me" + period, "/v1/usage/users" + period, "/v1/usage/me/conversations/" + chat} {
			sum := read(path).Total
			if sum.Requests != 6 || sum.Unpriced != unpriced || sum.CatalogRequests != 6-unpriced {
				t.Fatalf("%s want %d unpriced out of six, got %+v", path, unpriced, sum)
			}
			if cost := sum.Values["estimatedMicroUSD"]; cost == nil || *cost != amount {
				t.Fatalf("%s wrong estimate, want %s microUSD", path, amount)
			}
		}
	}
	db := fixtureDB(t, app)
	// the writer must preserve the tier and region before rollup discards the evidence.
	var classified int64
	checkStore(t, db.Model(&store.UsageLedger{}).Where("org_id = ? AND conversation_id = ? AND request_id IN ? AND cost_source <> ?", 1, chat,
		[]string{"tier-batch", "claude-rate-1"}, "none").Count(&classified).Error)
	if classified != 2 {
		t.Fatal("missing price modifiers in the ledger")
	}
	// standard + batch + global + US. priority and fast lack catalog rates.
	check("1440", 2)
	checkStore(t, rollupUsage(t.Context(), app.records.db, 1, time.Unix(32400, 0)))
	check("1440", 2)
	// an hour without the rate class cannot distinguish discounted batch from standard.
	checkStore(t, db.Model(&store.UsageHour{}).Where("org_id = ? AND conversation_id = ? AND cost_source = ?", 1, chat, "batch").
		Update("cost_source", "none").Error)
	check("1240", 3)
}

func testDailyPrices(t *testing.T, app *App, admin testCaller, caller recordCaller, read func(string) usageReport) {
	t.Helper()
	const chat = "abc00000-1234-4321-abcd-000000000088"
	const day = 24 * usageHourMS
	db := app.records.db
	writer := usageWriter{store: app.records, retention: 36500}
	write := func(ms, fetched int64, rate int) {
		t.Helper()
		catalog := fmt.Sprintf(`{"data":[{"id":"openai/gpt-6.2-sol","pricing":{"prompt":"0.00000%d","completion":"0.00001"}}]}`, rate)
		setFixturePriceCatalog(t, app, func(row *store.PriceCatalog) {
			row.FetchedMS, row.Payload = fetched, catalog
		})
		a := &usageAttempt{id: fmt.Sprint(ms), provider: "openai", requested: "gpt-6.2-sol", wire: wireResponses, started: time.UnixMilli(ms), terminal: true, status: "ok"}
		a.observe([]byte(`{"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":0,"input_tokens_details":{"cached_tokens":0}}}}`))
		turn := &usageTurn{purpose: "chat", conversation: chat, attempts: []*usageAttempt{a}}
		if !writer.write(usageBatch{ctx: t.Context(), turn: turn}, caller) {
			t.Fatal("write usage with daily snapshot")
		}
	}
	write(2*day-1, day, 3)
	write(2*day, 2*day-1, 5)
	write(2*day+1, 2*day, 8)
	check := func(want string) {
		t.Helper()
		for _, path := range []string{"/v1/usage/me?from=86400000&to=259200000", "/v1/usage/me/conversations/" + chat} {
			total := read(path).Total
			if cost := total.Values["estimatedMicroUSD"]; cost == nil || *cost != want || total.Requests != 3 || total.Unpriced != 0 {
				t.Fatalf("%s want %s micro-USD, got %+v", path, want, total)
			}
		}
	}
	check("130")
	checkStore(t, rollupUsage(t.Context(), db, 1, time.UnixMilli(2*day)))
	check("130")
	expectRecord(t, app, admin, "PUT", pricePath, datedOverride("1970-01-03"), 200, "")
	check("60")
	expectRecord(t, app, admin, "DELETE", pricePath+"?provider=openai&model=gpt-6.2-sol", "", 200, "")
	check("130")

	// a late write cannot pin tomorrow's prices for a day with no refresh.
	write(3*day+1, 4*day, 9)
	total := read("/v1/usage/me?from=259200000&to=345600000").Total
	if cost := total.Values["estimatedMicroUSD"]; cost == nil || *cost != "50" {
		t.Fatalf("missing day did not use the preceding snapshot: %+v", total)
	}
}

// reconstruct the four-request chat totals with two already priced rows
// and two cache writes from before usage evidence was retained.
func testMixedClaudeChat(t *testing.T, insert func(usageAttempt, string, string), read func(string) usageReport) {
	t.Helper()
	const chat = "abc00000-1234-4321-abcd-000000000099"
	for i, counts := range [][4]int64{
		{20000, 8000, 0, 560}, {7300, 21700, 0, 600},
		{7098, 0, 19956, 727}, {0, 30124, 50, 101},
	} {
		a := usageAttempt{provider: "anthropic", requested: "claude-sonnet-5-5", wire: wireMessages, id: fmt.Sprintf("claude-mixed-%d", i), started: time.Unix(25201+int64(i), 0), terminal: true, status: "ok"}
		a.counts = usageCounts{input: &counts[0], read: &counts[1], write: &counts[2], output: &counts[3]}
		insert(a, "", chat)
	}
	for _, path := range []string{"/v1/usage/me?from=25200000&to=28800000", "/v1/usage/me/conversations/" + chat} {
		sum := read(path).Total
		if sum.Requests != 4 || sum.CatalogRequests != 4 || sum.Unpriced != 0 || sum.UnknownCacheRequests != 0 || sum.Known["estimatedMicroUSD"] != 4 {
			t.Fatalf("%s missing chat prices: %+v", path, sum)
		}
		for key, want := range map[string]string{"inputUncached": "34398", "cacheRead": "59824", "cacheWrite": "20006", "output": "1988", "estimatedMicroUSD": "144673"} {
			if v := sum.Values[key]; v == nil || *v != want {
				t.Fatalf("%s wrong %s, want %s", path, key, want)
			}
		}
	}
}

// the four reported ledger rows, reconstructed with synthetic stream metadata.
func testProviderCosts(t *testing.T, app *App, insert func(usageAttempt, string, string), read func(string) usageReport) {
	t.Helper()
	db := fixtureDB(t, app)
	for i, row := range []struct {
		input, read, write, output int
		want                       string
	}{
		{7098, 0, 19956, 727, "71356"},
		{626, 0, 29933, 15, "76235"},
		{626, 29933, 212, 457, "9345"},
		{626, 30145, 1107, 125, "8284"},
	} {
		hour := int64(3+i) * 3600
		chat := fmt.Sprintf("abc00000-1234-4321-abcd-00000000001%d", i)
		a := usageAttempt{id: chat, started: time.Unix(hour+1, 0), status: "ok", terminal: true}
		var marker string
		if i == 0 {
			a.provider, a.requested, a.wire = "anthropic", "claude-sonnet-5-5", wireMessages
			a.observe([]byte(`{"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":7098,"cache_creation_input_tokens":19956,"cache_read_input_tokens":0,"output_tokens":1,"cache_creation":{"ephemeral_5m_input_tokens":19956,"ephemeral_1h_input_tokens":0,"extension":"private"},"service_tier":"standard"}}}`))
			a.observe([]byte(`{"type":"message_delta","usage":{"output_tokens":727,"inference_geo":"global","extra":123}}`))
			marker = "ephemeral_5m_input_tokens"
		} else {
			a.provider, a.requested, a.wire = "openai", "gpt-6.2-sol", wireResponses
			a.observe([]byte(fmt.Sprintf(`{"type":"response.completed","response":{"model":"gpt-6.2-sol","usage":{"input_tokens":%d,"input_tokens_details":{"cached_tokens":%d,"cache_write_tokens":%d,"cache_write_tokens_details":{"ttl_30m_tokens":%d,"ttl_12h_tokens":0}},"output_tokens":%d,"output_tokens_details":{"reasoning_tokens":0},"extension":"private"}}}`, row.input+row.read+row.write, row.read, row.write, row.write, row.output)))
			marker = "ttl_30m_tokens"
		}
		insert(a, "", chat)
		var ledger store.UsageLedger
		checkStore(t, db.Take(&ledger, "org_id = ? AND request_id = ?", 1, chat).Error)
		if ledger.UsageJSON == nil {
			t.Fatalf("row %d missing stored evidence", i)
		}
		raw := *ledger.UsageJSON
		if !strings.Contains(raw, marker) || strings.Contains(raw, "private") || strings.Contains(raw, "extra") || i == 0 && !strings.Contains(raw, `"service_tier":"standard"`) {
			t.Fatalf("row %d lost numeric evidence or stored metadata", i)
		}
		check := func() {
			t.Helper()
			report := read(fmt.Sprintf("/v1/usage/me?from=%d&to=%d", hour*1000, (hour+3600)*1000))
			if len(report.Breakdown) != 1 || report.Breakdown[0].PriceSource != "catalog" || len(report.Breakdown[0].Prices) != 1 || report.Breakdown[0].Prices[0].Source != "catalog" {
				t.Fatalf("row %d missing catalog attribution: %+v", i, report.Breakdown)
			}
			for _, total := range []usageSum{report.Total, read("/v1/usage/me/conversations/" + chat).Total} {
				if cost := total.Values["estimatedMicroUSD"]; cost == nil || *cost != row.want || total.CatalogRequests != 1 || total.Unpriced != 0 {
					t.Fatalf("row %d wrong estimate: %+v", i, total)
				}
				for key, want := range map[string]int{"inputUncached": row.input, "cacheRead": row.read, "cacheWrite": row.write, "output": row.output} {
					if v := total.Values[key]; v == nil || *v != fmt.Sprint(want) {
						t.Fatalf("row %d wrong %s", i, key)
					}
				}
			}
		}
		check()
		// a request can lack saved usage evidence.
		checkStore(t, db.Model(&ledger).Update("usage_json", nil).Error)
		check()
		if i == 0 {
			bad := `[{"cache_creation":{"ephemeral_5m_input_tokens":1,"ephemeral_1h_input_tokens":35}}]`
			checkStore(t, db.Model(&ledger).Update("usage_json", bad).Error)
			total := read("/v1/usage/me/conversations/" + chat).Total
			if total.Unpriced != 1 || total.UnknownCacheRequests != 1 || total.CatalogRequests != 1 || total.Values["estimatedMicroUSD"] == nil || *total.Values["estimatedMicroUSD"] != "21466" {
				t.Fatalf("unexplained cache mismatch: %+v", total)
			}
		}
	}
}
