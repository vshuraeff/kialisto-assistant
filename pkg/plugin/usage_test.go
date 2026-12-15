package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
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
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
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

func TestUsageCountLimit(t *testing.T) {
	a := usageAttempt{wire: wireMessages, provider: "anthropic"}
	a.observe([]byte(`{"type":"message_start","message":{"usage":{"input_tokens":1000000000,"cache_read_input_tokens":1000000001,"cache_creation_input_tokens":9223372036854775807,"output_tokens":1000000001}}}`))
	if a.counts.input == nil || *a.counts.input != 1_000_000_000 {
		t.Fatal("lost the largest accepted count")
	}
	if a.counts.read != nil || a.counts.write != nil || a.counts.output != nil {
		t.Fatal("kept an oversized token count")
	}
	b := usageAttempt{wire: wireCompletions, provider: "openrouter"}
	b.observe([]byte(`{"usage":{"cost":1000000}}`))
	if b.counts.micro == nil || *b.counts.micro != 1_000_000_000_000 {
		t.Fatal("lost the largest accepted cost")
	}
	for _, cost := range []string{"1000000.0000001", "1000000.000001", "9e12"} {
		b.observe([]byte(`{"usage":{"cost":` + cost + `}}`))
		if b.counts.micro != nil || b.counts.cost == nil || *b.counts.cost != cost || !strings.Contains(b.raw, cost) {
			t.Fatal("oversized cost must remain evidence only")
		}
	}
}

func readUsageFixture(t *testing.T, db *store.Store, prices *usagePrices, c recordCaller, q usageQuery) usageReport {
	t.Helper()
	var report usageReport
	checkStore(t, db.Read(t.Context(), func(tx *store.Tx) error {
		var err error
		report, err = readUsageRows(tx.Context(), tx, prices, c, q)
		return err
	}))
	return report
}

func TestUsageRollup(t *testing.T) {
	f := newRecordFixture(t)
	db := f.app.records.db
	inspect := fixtureDB(t, f.app)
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
		checkStore(t, db.Write(ctx, func(tx *store.Tx) error {
			return a.insert(tx.Context(), tx, recordCaller{org: org, sub: "user:1"}, &usageTurn{purpose: "chat", conversation: "one"})
		}))
	}
	run := func() {
		t.Helper()
		checkStore(t, rollupUsage(ctx, db, 17, cutoff.Add(time.Minute)))
	}
	checkStore(t, db.Write(ctx, func(tx *store.Tx) error {
		for _, gap := range []store.UsageGap{
			{OrgID: 17, StartedMS: 1, EndedMS: 2},
			{OrgID: 18, StartedMS: 1, EndedMS: 2},
			{OrgID: 17, StartedMS: 3, EndedMS: cutoff.Add(time.Hour).UnixMilli()},
		} {
			if err := tx.PutUsageGap(gap); err != nil {
				return err
			}
		}
		return nil
	}))
	run()
	for _, gap := range []struct{ org, start, want int }{{17, 1, 0}, {18, 1, 1}, {17, 3, 1}} {
		var got int64
		checkStore(t, inspect.Model(&store.UsageGap{}).Where("org_id = ? AND started_ms = ?", gap.org, gap.start).Count(&got).Error)
		if got != int64(gap.want) {
			t.Errorf("gap org=%d start=%d count=%d", gap.org, gap.start, got)
		}
	}
	add(17, cutoff, true)
	add(18, cutoff.Add(-time.Minute), true)
	add(17, cutoff.Add(-time.Minute), false)
	run()
	run()
	add(17, cutoff.Add(-time.Second), true)
	run()
	var hour store.UsageHour
	checkStore(t, inspect.Where("org_id = ?", 17).Take(&hour).Error)
	var raw int64
	checkStore(t, inspect.Model(&store.UsageLedger{}).Where("org_id IN ?", []int64{17, 18}).Count(&raw).Error)
	report := readUsageFixture(t, db, nil, recordCaller{org: 17, sub: "user:1"}, usageQuery{from: cutoff.Add(-time.Hour).UnixMilli(), to: cutoff.Add(time.Hour).UnixMilli(), interval: usageHourMS})
	if report.Total.Requests != 3 || report.Total.Known["inputUncached"] != 2 || len(report.Series) != 2 || len(report.Conversations) != 1 {
		t.Fatalf("combined usage %v", report)
	}
	if hour.Requests != 2 || hour.InputUncached == nil || *hour.InputUncached != 7 || hour.NInput != 1 ||
		hour.CostUSDMicro == nil || *hour.CostUSDMicro != 20000 || hour.HourMS != cutoff.Add(-time.Hour).UnixMilli() || hour.Output != nil || raw != 2 {
		t.Fatalf("rollup %+v, detail rows %d", hour, raw)
	}
}

func TestUsageTokenBillingRollup(t *testing.T) {
	f := newRecordFixture(t)
	db := f.app.records.db
	ctx := t.Context()
	c := recordCaller{org: 171, sub: "user:1"}
	cutoff := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	stamp := cutoff.Add(-time.Hour)
	turn := &usageTurn{conversation: "one", purpose: "chat"}
	checkStore(t, db.Write(ctx, func(tx *store.Tx) error {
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
			if err := a.insert(tx.Context(), tx, c, turn); err != nil {
				return err
			}
		}
		return nil
	}))
	for _, interval := range []int64{usageHourMS, billDayMS} {
		report := readUsageFixture(t, db, nil, c, usageQuery{from: stamp.UnixMilli(), to: cutoff.UnixMilli(), interval: interval})
		if len(report.Series) != 1 || report.Total.Requests != 3 {
			t.Fatalf("billing usage after interval %d: %v", interval, report)
		}
		got := report.Series[0]
		want := [4]string{"34", "19", "8", "7"}
		for i, count := range [4]*string{got.InPaid, got.InFree, got.OutPaid, got.OutFree} {
			if count == nil || *count != want[i] {
				t.Errorf("interval %d count %d = %v, want %s", interval, i, count, want[i])
			}
		}
		if interval == usageHourMS {
			checkStore(t, rollupUsage(ctx, db, c.org, cutoff))
			var rolled int64
			checkStore(t, fixtureDB(t, f.app).Model(&store.UsageHour{}).Where("org_id = ?", c.org).Count(&rolled).Error)
			if rolled != 2 {
				t.Fatalf("got %d hourly rows, want 2", rolled)
			}
		}
	}
}

type busyMaintenance struct {
	rollups, writes []context.Context
	alwaysBusy      bool
}

func (b *busyMaintenance) RollupUsage(ctx context.Context, _, _ int64) (int, error) {
	b.rollups = append(b.rollups, ctx)
	if b.alwaysBusy || len(b.rollups) == 1 {
		return 0, store.ErrBusy
	}
	return 0, nil
}

func (b *busyMaintenance) Write(ctx context.Context, _ func(*store.Tx) error) error {
	b.writes = append(b.writes, ctx)
	if b.alwaysBusy || len(b.writes)%2 == 1 {
		return store.ErrBusy
	}
	return nil
}

func TestUsageMaintenanceRetry(t *testing.T) {
	for _, persistent := range []bool{false, true} {
		b := &busyMaintenance{alwaysBusy: persistent}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		start := time.Now()
		err := rollupUsage(ctx, b, 1, start)
		if len(b.rollups) != 2 || len(b.writes) != 4 || (err != nil) != persistent {
			t.Fatalf("persistent=%t rollup attempts=%d write attempts=%d failure=%s", persistent, len(b.rollups), len(b.writes), store.Class(err))
		}
		seen := make(map[context.Context]bool)
		for _, attempt := range append(b.rollups, b.writes...) {
			deadline, ok := attempt.Deadline()
			if seen[attempt] || !ok || deadline.Before(start.Add(5*time.Second)) || deadline.After(time.Now().Add(5*time.Second)) || attempt.Err() != context.Canceled {
				t.Fatal("each attempt needs a fresh five-second context and must release it")
			}
			seen[attempt] = true
		}
	}
}

func TestUsageCleanupRollbackAndLimit(t *testing.T) {
	f := newRecordFixture(t)
	db := f.app.records.db
	inspect := fixtureDB(t, f.app)
	ctx := t.Context()
	c := recordCaller{org: 17, sub: "user:1"}
	owner := store.LongKey(c.sub)
	archived := &store.Conversation{
		OrgID: c.org, OwnerSub: owner, Scope: "user",
		RecordMeta: store.RecordMeta{ID: store.ID(uuid.NewString()), CreatedUS: 1, UpdatedUS: 1},
		Title:      "Title", Mode: "chat", Entries: "[]",
	}
	checkStore(t, db.Write(ctx, func(tx *store.Tx) error {
		for i := range 257 {
			count := int64(1)
			a := usageAttempt{id: uuid.NewString(), started: time.Unix(2, 0), provider: "openai", raw: `[{"service_tier":"batch"}]`}
			if i == 0 {
				a.started, count = time.Unix(1, 0), math.MaxInt64
			}
			a.counts.input = &count
			if err := a.insert(tx.Context(), tx, c, &usageTurn{purpose: "chat"}); err != nil {
				return err
			}
		}
		if err := tx.InsertRecord(archived); err != nil {
			return err
		}
		digest := store.ChatDigest{OrgID: c.org, OwnerSub: owner, ConversationID: archived.ID, DeletedMS: 1}
		if err := tx.Archive(c.org, owner, digest, 1); err != nil {
			return err
		}
		return tx.PutUsageGap(store.UsageGap{OrgID: c.org, StartedMS: 1, EndedMS: 2})
	}))
	cutoff := time.Unix(3600, 0)
	func() {
		const offline = "kialisto_test_offline_hour"
		checkStore(t, inspect.Migrator().RenameTable(&store.UsageHour{}, offline))
		defer func() { checkStore(t, inspect.Migrator().RenameTable(offline, &store.UsageHour{})) }()
		if rollupUsage(ctx, db, c.org, cutoff) == nil {
			t.Fatal("expected a failed hour write")
		}
	}()
	var detail, hours, archives, digests, gaps int64
	checkStore(t, inspect.Model(&store.UsageLedger{}).Where("org_id = ?", c.org).Count(&detail).Error)
	checkStore(t, inspect.Model(&store.UsageHour{}).Where("org_id = ?", c.org).Count(&hours).Error)
	checkStore(t, inspect.Model(&store.Conversation{}).Where("org_id = ?", c.org).Count(&archives).Error)
	checkStore(t, inspect.Model(&store.ChatDigest{}).Where("org_id = ?", c.org).Count(&digests).Error)
	checkStore(t, inspect.Model(&store.UsageGap{}).Where("org_id = ?", c.org).Count(&gaps).Error)
	if detail != 257 || hours != 0 || archives != 0 || digests != 1 || gaps != 0 {
		t.Fatalf("after failure: detail=%d hours=%d archives=%d digests=%d gaps=%d", detail, hours, archives, digests, gaps)
	}
	expired, cancel := context.WithCancel(ctx)
	cancel()
	checkStore(t, rollupUsage(expired, db, c.org, cutoff))
	var hour store.UsageHour
	checkStore(t, inspect.Where("org_id = ? AND cost_source = ?", c.org, "batch").Take(&hour).Error)
	checkStore(t, inspect.Model(&store.UsageLedger{}).Where("org_id = ?", c.org).Count(&detail).Error)
	if hour.Requests != 256 || detail != 1 || hour.NInput != 1 || hour.InputUncached == nil || *hour.InputUncached != math.MaxInt64 {
		t.Fatalf("cleanup batch: rolled=%d detail=%d", hour.Requests, detail)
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
			db := f.app.records.db
			caller := recordCaller{org: 1, sub: "user:1"}
			checkStore(t, db.Write(t.Context(), func(tx *store.Tx) error {
				return a.insert(tx.Context(), tx, caller, &usageTurn{purpose: "chat", conversation: "one"})
			}))
			prices := &usagePrices{overrides: map[priceKey]priceOverride{{tc.provider, modelID}: {rates: priceRates{Input: "1", Output: "2"}}}}
			report := readUsageFixture(t, db, prices, caller, usageQuery{conversation: "one"})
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
	var row store.UsageLedger
	checkStore(t, fixtureDB(t, f.app).Where("purpose = ? AND instance_id = ?", "check", "ollama-local").Take(&row).Error)
	if row.CostSource != "plan" || row.Status != "ok" {
		t.Fatalf("saved check source=%q status=%q", row.CostSource, row.Status)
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
			var count int64
			checkStore(t, fixtureDB(t, f.app).Model(&store.UsageLedger{}).Count(&count).Error)
			if count != 0 {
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
	inspect := fixtureDB(t, f.app)
	var checks, cancelled int64
	checkStore(t, inspect.Model(&store.UsageLedger{}).Where("purpose = ? AND conversation_id = ?", "check", "").Count(&checks).Error)
	checkStore(t, inspect.Model(&store.UsageLedger{}).Where("status = ? AND partial = ?", "cancelled", true).Count(&cancelled).Error)
	if checks != 1 || cancelled != 1 {
		t.Fatal("missing check or cancellation")
	}
	var row store.UsageLedger
	checkStore(t, inspect.Where("org_id = ? AND owner_sub = ? AND purpose = ? AND status = ? AND input_uncached = ? AND output = ? AND reported_model = ?",
		1, "user:1", "summary", "ok", 9, 3, "routed").Take(&row).Error)
	if row.ConversationID != store.Label(label) || row.UsageJSON == nil || strings.Contains(*row.UsageJSON, "fixture") {
		t.Fatal("missing or unsafe usage")
	}
	f.app.usage = newUsageWriter(f.app.records, nil)
	// a duplicate ledger id makes the batch fail on every backend.
	batch := &usageBatch{ctx: t.Context(), org: row.OrgID, caller: make(chan recordCaller, 1), turn: &usageTurn{
		purpose: row.Purpose, conversation: label,
		attempts: []*usageAttempt{{id: string(row.RequestID), started: time.Unix(1, 0)}},
	}}
	f.app.usage.resolve(batch, recordCaller{org: row.OrgID, sub: string(row.OwnerSub)})
	f.app.usage.enqueue(batch)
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
	send(false)
	f.app.usage.close()
	result := expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")
	if gap, ok := result["usageGap"].(map[string]any); !ok || gap["endedMs"] == nil {
		t.Fatal("missing recovered status")
	}
	var gaps int64
	checkStore(t, inspect.Model(&store.UsageGap{}).Where("org_id = ? AND ended_ms >= started_ms", row.OrgID).Count(&gaps).Error)
	if gaps != 1 {
		t.Fatal("missing recovery interval")
	}
	checkStore(t, inspect.Model(&store.UsageGap{}).Where("org_id = ?", row.OrgID).Update("ended_ms", time.Now().Add(-25*time.Hour).UnixMilli()).Error)
	if expectRecord(t, f.app, c, "GET", "/v1/status", "", 200, "")["usageGap"] != nil {
		t.Error("expired gap still visible")
	}
}
