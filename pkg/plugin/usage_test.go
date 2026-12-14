package plugin

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestUsageWire(t *testing.T) {
	for _, tc := range []struct {
		name, provider string
		wire           providerWire
		want           [6]int64
	}{
		{"openai-chat", "ollama-local", wireCompletions, [6]int64{19, 0, 0, 10, 0, -1}},
		{"openrouter-chat", "openrouter", wireCompletions, [6]int64{94, 0, 100, 2, 0, 950000}},
		{"openai-responses-completed", "openai", wireResponses, [6]int64{37, 0, 0, 11, 0, -1}},
		{"openai-responses-reasoning", "openai", wireResponses, [6]int64{81, 0, 0, 1035, 832, -1}},
		{"anthropic-stream", "anthropic", wireMessages, [6]int64{10682, 0, 0, 510, -1, -1}},
		{"anthropic-cache", "anthropic", wireMessages, [6]int64{2048, 1800, 248, 503, -1, -1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data, err := os.ReadFile("testdata/usage/" + tc.name + ".json")
			if err != nil {
				t.Fatal(err)
			}
			a := usageAttempt{wire: tc.wire, provider: tc.provider}
			if tc.name == "openai-responses-reasoning" {
				data = append(append([]byte(`{"type":"response.completed","response":`), data...), '}')
			}
			if data[0] == '[' {
				var frames []json.RawMessage
				if err := json.Unmarshal(data, &frames); err != nil {
					t.Fatal(err)
				}
				for _, frame := range frames {
					a.observe(frame)
				}
			} else {
				a.observe(data)
			}
			c := a.counts
			for i, value := range []*int64{c.input, c.read, c.write, c.output, c.reasoning, c.micro} {
				got := int64(-1)
				if value != nil {
					got = *value
				}
				if got != tc.want[i] {
					t.Errorf("measure %d got %d want %d", i, got, tc.want[i])
				}
			}
			if !json.Valid([]byte(a.raw)) {
				t.Fatal("lost raw usage")
			}
		})
	}
	a := usageAttempt{wire: wireMessages}
	a.observe([]byte(`{"type":"message_start","message":{"usage":{"input_tokens":8,"output_tokens":2}}}`))
	a.observe([]byte(`{"type":"message_delta","usage":{"output_tokens":4}}`))
	if *a.counts.input != 8 || *a.counts.output != 4 {
		t.Fatal("delta replaced omitted fields")
	}
	response := usageAttempt{wire: wireResponses, provider: "openai"}
	response.observe([]byte(`{"type":"response.completed","response":{"usage":{"input_tokens":320,"input_tokens_details":{"cached_tokens":100},"output_tokens":30,"output_tokens_details":{"reasoning_tokens":20}}}}`))
	c := response.counts
	if *c.input != 220 || *c.read != 100 || *c.write != 0 || *c.output != 30 || *c.reasoning != 20 {
		t.Fatal("responses without explicit cache writes")
	}
	b := usageAttempt{wire: wireCompletions, provider: "openrouter"}
	b.observe([]byte(`{"usage":{"prompt_tokens":1,"prompt_tokens_details":{"cached_tokens":2},"completion_tokens":-1,"cost":0.0000005,"text":"private"}}`))
	if b.raw != "" || b.counts.input != nil || b.counts.output != nil || *b.counts.micro != 1 {
		t.Fatal("invalid or unsafe usage")
	}
	b.observe([]byte(`{"usage":{"cost":0,"prompt_tokens":9223372036854775808}}`))
	if b.counts.input != nil || *b.counts.micro != 0 {
		t.Fatal("overflow or zero cost")
	}
}

func testUsageRollup(t *testing.T, db *sql.DB, pg bool) {
	t.Helper()
	testUsageTokenBillingRollup(t, db, pg)
	ctx := t.Context()
	cutoff := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	add := func(org int64, stamp time.Time, known bool) {
		t.Helper()
		a := usageAttempt{id: uuid.NewString(), started: stamp, wire: wireCompletions, provider: "openrouter", instance: "openrouter", status: "ok", terminal: true}
		if known {
			a.observe([]byte(`{"usage":{"prompt_tokens":7,"cost":0.01}}`))
		} else {
			a.observe([]byte(`{"usage":{"cost":0.01}}`))
		}
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if err := a.insert(ctx, tx, recordCaller{org: org, sub: "user:1"}, &usageTurn{purpose: "chat", conversation: "one"}); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	run := func() {
		if err := rollupUsage(ctx, db, pg, 17, cutoff.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.ExecContext(ctx, "INSERT INTO sha_assistant_usage_gap VALUES (17,1,2),(18,1,2),(17,3,$1)", cutoff.Add(time.Hour).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	run()
	for _, gap := range []struct{ org, start, want int }{{17, 1, 0}, {18, 1, 1}, {17, 3, 1}} {
		var got int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM sha_assistant_usage_gap WHERE org_id=$1 AND started_ms=$2", gap.org, gap.start).Scan(&got); err != nil || got != gap.want {
			t.Errorf("gap org=%d start=%d count=%d err=%v", gap.org, gap.start, got, err)
		}
	}
	add(17, cutoff, true)
	add(18, cutoff.Add(-time.Minute), true)
	add(17, cutoff.Add(-time.Minute), false)
	run()
	run()
	add(17, cutoff.Add(-time.Second), true)
	run()
	var requests, input, known, cost, hour, raw int64
	var output sql.NullInt64
	if err := db.QueryRow("SELECT requests,input_uncached,n_input,cost_usd_micro,hour_ms,output FROM sha_assistant_usage_hour WHERE org_id=17").Scan(&requests, &input, &known, &cost, &hour, &output); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow("SELECT count(*) FROM sha_assistant_usage_ledger WHERE org_id IN (17,18)").Scan(&raw); err != nil {
		t.Fatal(err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	report, err := readUsageRows(ctx, tx, nil, recordCaller{org: 17, sub: "user:1"}, usageQuery{from: cutoff.Add(-time.Hour).UnixMilli(), to: cutoff.Add(time.Hour).UnixMilli(), interval: usageHourMS})
	if err != nil || report.Total.Requests != 3 || report.Total.Known["inputUncached"] != 2 || len(report.Series) != 2 || len(report.Conversations) != 1 {
		t.Fatalf("combined usage %v %v", report, err)
	}
	if requests != 2 || input != 7 || known != 1 || cost != 20000 || hour != cutoff.Add(-time.Hour).UnixMilli() || output.Valid || raw != 2 {
		t.Fatalf("rollup %d %d %d %d %d %v %d", requests, input, known, cost, hour, output, raw)
	}
}

func testUsageTokenBillingRollup(t *testing.T, db *sql.DB, pg bool) {
	t.Helper()
	ctx := t.Context()
	c := recordCaller{org: 171, sub: "user:1"}
	cutoff := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	stamp := cutoff.Add(-time.Hour)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	turn := &usageTurn{conversation: "one", purpose: "chat"}
	for _, raw := range []string{
		`{"usage":{"prompt_tokens":19,"completion_tokens":7,"cost":0e-8}}`,
		`{"usage":{"prompt_tokens":11,"completion_tokens":3,"cost":0.00000001}}`,
		`{"usage":{"prompt_tokens":23,"completion_tokens":5,"cost":0.01}}`,
	} {
		a := usageAttempt{
			id: uuid.NewString(), started: stamp, wire: wireCompletions, provider: "openrouter",
			requested: "vendor/model:free", status: "ok", terminal: true,
		}
		a.observe([]byte(raw))
		if err := a.insert(ctx, tx, c, turn); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	for _, interval := range []int64{usageHourMS, billDayMS} {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		report, err := readUsageRows(ctx, tx, nil, c, usageQuery{from: stamp.UnixMilli(), to: cutoff.UnixMilli(), interval: interval})
		if rollbackErr := tx.Rollback(); rollbackErr != nil {
			t.Fatal(rollbackErr)
		}
		if err != nil || len(report.Series) != 1 || report.Total.Requests != 3 {
			t.Fatalf("billing usage after interval %d: %v %v", interval, report, err)
		}
		got := report.Series[0]
		want := [4]string{"34", "19", "8", "7"}
		for i, count := range [4]*string{got.InPaid, got.InFree, got.OutPaid, got.OutFree} {
			if count == nil || *count != want[i] {
				t.Errorf("interval %d count %d = %v, want %s", interval, i, count, want[i])
			}
		}
		if interval == usageHourMS {
			if err := rollupUsage(ctx, db, pg, c.org, cutoff); err != nil {
				t.Fatal(err)
			}
			var rolled int64
			if err := db.QueryRowContext(ctx, "SELECT count(*) FROM sha_assistant_usage_hour WHERE org_id=$1", c.org).Scan(&rolled); err != nil || rolled != 2 {
				t.Fatalf("got %d hourly rows, want 2: %v", rolled, err)
			}
		}
	}
}

func TestUsageSQLite(t *testing.T) {
	f := newRecordFixture(t)
	db := f.app.records.db
	testUsageRollup(t, db, false)
	for _, table := range usageTables {
		if _, err := db.Exec("DROP TABLE " + table.name); err != nil {
			t.Fatal(err)
		}
	}
	dropTestSchemaAfterV4(t, db)
	if _, err := db.Exec("PRAGMA user_version=3"); err != nil {
		t.Fatal(err)
	}
	if err := migrateRecords(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, db, "PRAGMA user_version") != recordsSchemaVersion {
		t.Fatal("upgrade failed")
	}
}

func TestUsageCleanupRollbackAndLimit(t *testing.T) {
	db := newRecordFixture(t).app.records.db
	ctx := t.Context()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	c := recordCaller{org: 17, sub: "user:1"}
	for range 257 {
		a := usageAttempt{id: uuid.NewString(), started: time.Unix(1, 0), provider: "openai", raw: `[{"service_tier":"batch"}]`}
		if err := a.insert(ctx, tx, c, &usageTurn{purpose: "chat"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tx.ExecContext(ctx, "UPDATE sha_assistant_usage_ledger SET cost_source='none' WHERE org_id=$1", c.org); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO sha_assistant_chat_digest ("+chatDigestColumns+") VALUES (?, ?, 'cleanup', 1, 'Title', '', '', '')", c.org, c.sub); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("CREATE TRIGGER fail_delete BEFORE DELETE ON sha_assistant_usage_ledger BEGIN SELECT RAISE(ABORT,'test'); END"); err != nil {
		t.Fatal(err)
	}
	if rollupUsage(ctx, db, false, c.org, time.Now()) == nil {
		t.Fatal("expected delete failure")
	}
	if sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_hour") != 0 ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_ledger WHERE cost_source='none'") != 257 ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_chat_digest") != 1 {
		t.Fatal("partial rollup committed")
	}
	if _, err := db.Exec("DROP TRIGGER fail_delete"); err != nil {
		t.Fatal(err)
	}
	if err := rollupUsage(ctx, db, false, c.org, time.Now()); err != nil {
		t.Fatal(err)
	}
	if sqliteInt(t, db, "SELECT requests FROM sha_assistant_usage_hour WHERE cost_source='batch'") != 256 ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_ledger") != 1 ||
		sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_ledger WHERE cost_source='none'") != 1 {
		t.Fatal("cleanup exceeded or missed the batch limit")
	}
	if sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_chat_digest") != 1 {
		t.Fatal("cleanup removed an archived summary")
	}
}

func TestUsageStreamEnd(t *testing.T) {
	f := newRecordFixture(t)
	const usage = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":9,\"prompt_tokens_details\":{\"cached_tokens\":0},\"completion_tokens\":3}}\n\n"
	for _, tc := range []struct {
		name, provider, body string
		complete             bool
	}{
		{"no done", "custom", textChunk + finishChunk + usage, true},
		{"done", "custom", textChunk + finishChunk + usage + done, true},
		{"truncated", "custom", textChunk + usage, false},
		{"other choice", "custom", textChunk + sse(`{"choices":[{"index":1,"finish_reason":"stop"}]}`) + usage, false},
		{"cancel after finish", "custom", textChunk + finishChunk, false},
		{"malformed after finish", "custom", textChunk + finishChunk + "data: {\n\n", false},
		{"messages without stop marker", "anthropic", sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "end_turn")), true},
		{"responses truncated", "openai", sse(`{"type":"response.created","response":{"id":"resp_text"}}`), false},
		{"responses", "openai", responsesText(modelID, "hello"), true},
		{"messages", "anthropic", sse(startEvent, textStart, textDelta, blockStop, fmt.Sprintf(stopWith, "end_turn"), messageStop), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec, ok := catalogSpec(tc.provider)
			if !ok {
				t.Fatal(tc.provider)
			}
			m := &modelEndpoint{spec: spec}
			a := &usageAttempt{id: uuid.NewString(), wire: spec.wire, provider: tc.provider, requested: modelID, started: time.Now()}
			var input io.Reader = strings.NewReader(tc.body)
			if tc.name == "cancel after finish" {
				input = io.MultiReader(input, iotest.ErrReader(context.Canceled))
			}
			body := &usageBody{ReadCloser: io.NopCloser(input), attempt: a}
			m.streamChat(t.Context(), httptest.NewRecorder(), m.chatStream(body, contract.ChatRequest{Model: modelID}))
			if a.terminal != tc.complete || (a.status == "ok") != tc.complete {
				t.Errorf("terminal=%t status=%s", a.terminal, a.status)
			}
			if tc.name != "no done" {
				return
			}
			tx, err := f.app.records.db.BeginTx(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			caller := recordCaller{org: 1, sub: "user:1"}
			if err := a.insert(t.Context(), tx, caller, &usageTurn{purpose: "chat", conversation: "one"}); err != nil {
				t.Fatal(err)
			}
			prices := &usagePrices{overrides: map[priceKey]priceOverride{{tc.provider, modelID}: {rates: priceRates{Input: "1", Output: "2"}}}}
			report, err := readUsageRows(t.Context(), tx, prices, caller, usageQuery{conversation: "one"})
			if err != nil {
				t.Fatal(err)
			}
			total := report.Total
			if amount := total.Values["estimatedMicroUSD"]; total.Partial != 0 || amount == nil || *amount != "15" {
				t.Fatalf("partial=%d estimate=%v", total.Partial, amount)
			}
		})
	}
}

func TestUsageSavedOllamaCheck(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Admin")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			listOf(catalog)(w)
		case "/api/show":
			io.WriteString(w, `{"remote_host":"https://ollama.com","capabilities":["completion","tools"]}`)
		case "/v1/chat/completions":
			eventStream(w, textChunk+finishChunk)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	}))
	t.Cleanup(server.Close)
	settings := pluginSettings{Providers: map[string]providerSettings{"ollama-local": {Enabled: true, Endpoint: server.URL + "/v1", DefaultModel: modelID}}}
	f.app.providers.dispose()
	f.app.providers = newProviderSet(backend.AppInstanceSettings{JSONData: jsonBytes(t, settings)})
	expectRecord(t, f.app, c, "POST", "/v1/providers/test", `{"provider":"ollama-local","model":"fixture-model"}`, 200, "")
	f.app.usage.close()
	var source, status string
	if err := f.app.records.db.QueryRow("SELECT cost_source,status FROM sha_assistant_usage_ledger WHERE purpose='check' AND instance_id='ollama-local'").Scan(&source, &status); err != nil || source != "plan" || status != "ok" {
		t.Fatalf("saved check source=%q status=%q err=%v", source, status, err)
	}
}

func TestUsageKeyGap(t *testing.T) {
	for _, tc := range []struct {
		name    string
		wantGap bool
	}{{"key service unavailable", true}, {"verification timeout", true}, {"missing token", false}, {"invalid token", false}} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRecordFixture(t)
			c := f.caller(t, 1, "user:1", "owner", "Admin")
			v := &f.app.records.identity
			switch tc.name {
			case "key service unavailable":
				v.failure = "remote_unavailable"
				v.nextRefresh = time.Now().Add(time.Minute)
			case "verification timeout":
				// stand in for a shared key fetch that outlives the accounting waiter
				v.fetching = make(chan struct{})
			case "missing token":
				c.token = ""
			case "invalid token":
				c.token = "invalid"
			}
			req := httptest.NewRequestWithContext(backend.WithPluginContext(t.Context(), c.pluginContext()), "POST", "/v1/chat", nil)
			req.Header = http.Header(c.headers())
			ctx, finish := f.app.account(req.Context(), req, "chat")
			turn := ctx.Value(usageKeyContext{}).(*usageTurn)
			turn.attempts = []*usageAttempt{{id: uuid.NewString(), started: time.Now()}}
			finish()
			f.app.usage.close()
			// a status read after service recovery must still show any missed batch
			v.fetching = nil
			v.nextRefresh = time.Time{}
			c = f.caller(t, 1, "user:1", "owner", "Admin")
			status := expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")
			gap, open := status["usageGap"].(map[string]any)
			if open != tc.wantGap || gap["endedMs"] != nil {
				t.Errorf("unexpected usage gap: %v", gap)
			}
			if sqliteInt(t, f.app.records.db, "SELECT count(*) FROM sha_assistant_usage_ledger") != 0 {
				t.Fatal("wrote unattributed usage")
			}
		})
	}
}

func TestUsageUnverified(t *testing.T) {
	f := newRecordFixture(t)
	batch := func() *usageBatch {
		return &usageBatch{ctx: t.Context(), caller: make(chan recordCaller, 1), org: 1, turn: &usageTurn{attempts: []*usageAttempt{{started: time.Now()}}}}
	}
	w := f.app.usage
	capture := &warningCapture{Logger: w.logger}
	w.logger = capture
	b := batch()
	w.enqueue(b)
	w.resolve(b, recordCaller{})
	w.close()
	if len(capture.messages) != 1 || fmt.Sprint(capture.messages[0]) != "[Assistant usage dropped reason unverified_subject attempts 1]" {
		t.Fatalf("unexpected drop log %v", capture.messages)
	}
	if w.gaps[1] != 0 {
		t.Fatal("unverified request opened gap")
	}
	for _, c := range []recordCaller{{}, {org: 1}, {org: 2, sub: "user:1"}, {org: 1, sub: "user:1"}, {org: 1, keyProblem: errKeyFetch}, {org: 2, keyProblem: errKeyFetch}} {
		for _, early := range []bool{true, false} {
			// no receiver, so every submission takes the overflow path
			full := &usageWriter{logger: w.logger, queue: make(chan usageBatch), gaps: map[int64]int64{}}
			b := batch()
			if early {
				full.resolve(b, c)
			}
			full.enqueue(b)
			if !early {
				full.resolve(b, c)
			}
			if (full.gaps[1] != 0) != (c.org == 1 && (c.sub != "" || c.keyProblem != nil)) {
				t.Fatalf("wrong overflow gap, caller org=%d early=%v", c.org, early)
			}
		}
	}
}

func TestUsageProxy(t *testing.T) {
	f := newRecordFixture(t)
	c := f.caller(t, 1, "user:1", "owner", "Admin")
	fake := newFakeProvider(t, listOf(catalog), func(w http.ResponseWriter, body []byte) {
		if strings.Contains(string(body), "summary") {
			t.Error("forwarded accounting label")
		}
		eventStream(w, textChunk+finishChunk+"data: {\"choices\":[],\"model\":\"routed\",\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":3}}\n\n"+done)
	})
	settings := pluginSettings{Providers: map[string]providerSettings{"custom": {Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: modelID}}}
	f.app.providers.dispose()
	f.app.providers = newProviderSet(backend.AppInstanceSettings{JSONData: jsonBytes(t, settings)})
	label := uuid.NewString()
	send := func(stop bool) {
		headers := c.headers()
		headers["X-Assistant-Purpose"] = []string{"summary"}
		headers["X-Assistant-Conversation"] = []string{label}
		req := &backend.CallResourceRequest{PluginContext: c.pluginContext(), Method: "POST", Path: "v1/chat", URL: "/v1/chat", Headers: headers, Body: []byte(chatInput)}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		if err := f.app.CallResource(ctx, req, backend.CallResourceResponseSenderFunc(func(res *backend.CallResourceResponse) error {
			if stop {
				cancel()
			}
			if res.Status != 0 && res.Status != 200 {
				t.Errorf("chat failed %d", res.Status)
			}
			return nil
		})); err != nil {
			t.Fatal(err)
		}
		cancel()
	}
	send(false)
	send(true)
	expectRecord(t, f.app, c, "POST", "/v1/providers/test", `{"provider":"custom","model":"fixture-model"}`, 200, "")
	f.app.usage.close()
	db := f.app.records.db
	if sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_ledger WHERE purpose='check' AND conversation_id=''") != 1 || sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_ledger WHERE status='cancelled' AND partial=1") != 1 {
		t.Fatal("missing check or cancellation")
	}
	var got, raw string
	if err := db.QueryRow("SELECT conversation_id,usage_json FROM sha_assistant_usage_ledger WHERE org_id=1 AND owner_sub='user:1' AND purpose='summary' AND status='ok' AND input_uncached=9 AND output=3 AND reported_model='routed'").Scan(&got, &raw); err != nil || got != label || strings.Contains(raw, "fixture") {
		t.Fatalf("missing or unsafe usage %v", err)
	}
	if _, err := db.Exec("ALTER TABLE sha_assistant_usage_ledger RENAME TO offline"); err != nil {
		t.Fatal(err)
	}
	f.app.usage = newUsageWriter(f.app.records, nil)
	send(false)
	deadline := time.Now().Add(2 * time.Second)
	for {
		result := expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")
		if result["usageGap"] != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("missing outage")
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := db.Exec("ALTER TABLE offline RENAME TO sha_assistant_usage_ledger"); err != nil {
		t.Fatal(err)
	}
	send(false)
	f.app.usage.close()
	if _, err := db.Exec("UPDATE sha_assistant_usage_gap SET started_ms=1"); err != nil {
		t.Fatal(err)
	}
	result := expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")
	if gap, ok := result["usageGap"].(map[string]any); !ok || gap["endedMs"] == nil {
		t.Fatal("missing recovered status")
	}
	if sqliteInt(t, db, "SELECT count(*) FROM sha_assistant_usage_gap WHERE org_id=1 AND ended_ms>=started_ms") != 1 {
		t.Fatal("missing recovery interval")
	}
	if _, err := db.Exec("UPDATE sha_assistant_usage_gap SET ended_ms=?", time.Now().Add(-25*time.Hour).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")["usageGap"] != nil {
		t.Error("expired gap still visible")
	}
}
