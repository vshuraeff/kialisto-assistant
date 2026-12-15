package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

type usageAttempt struct {
	id, provider, instance, requested, reported, status, raw string
	wire                                                     providerWire
	started                                                  time.Time
	duration                                                 int64
	counts                                                   usageCounts
	cumulative                                               usageObject
	unsafe, terminal, incomplete                             bool
	remoteOllama                                             bool
}
type usageBody struct {
	io.ReadCloser
	attempt *usageAttempt
}
type usageTurn struct {
	purpose, conversation    string
	savedCheck, remoteOllama bool
	attempts                 []*usageAttempt
}
type usageKeyContext struct{}

func (a *App) account(ctx context.Context, r *http.Request, purpose string) (context.Context, func()) {
	turn := &usageTurn{purpose: purpose}
	if purpose == "chat" {
		if r.Header.Get("X-Assistant-Purpose") == "summary" {
			turn.purpose = "summary"
		}
		if id, err := uuid.Parse(r.Header.Get("X-Assistant-Conversation")); err == nil {
			turn.conversation = id.String()
		}
	}
	// Verify while the signed identity is current, even for long streams.
	// The generation does not wait for signing keys or storage.
	writer := a.usage
	batch := &usageBatch{ctx: context.WithoutCancel(r.Context()), org: backend.PluginConfigFromContext(r.Context()).OrgID, turn: turn}
	if batch.org > 0 {
		batch.caller = make(chan recordCaller, 1)
		req := (&http.Request{Header: http.Header{}}).WithContext(batch.ctx)
		for _, name := range []string{pageLoginHeader, pageOrgHeader, "X-Grafana-Id"} {
			for _, value := range headerValues(r.Header, name) {
				req.Header.Add(name, value)
			}
		}
		go func() {
			// allow the shared fetch to finish on a cold cache, plus time to deliver its result.
			work, cancel := context.WithTimeout(req.Context(), signingKeyFetchTimeout+time.Second)
			defer cancel()
			c, err := a.records.identity.caller(req.WithContext(work))
			if err != nil {
				c = recordCaller{}
			}
			writer.resolve(batch, c)
		}()
	}
	return context.WithValue(ctx, usageKeyContext{}, turn), func() {
		if len(turn.attempts) == 0 {
			return
		}
		last := turn.attempts[len(turn.attempts)-1]
		last.duration = time.Since(last.started).Milliseconds()
		if !last.terminal {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				last.status = "timeout"
			} else if ctx.Err() != nil {
				last.status = "cancelled"
			}
		}
		if batch.org > 0 {
			writer.enqueue(batch)
		}
	}
}

// Only a dispatched generation has both an upstream call and an SSE response
// request. Discovery and capability probes share the same HTTP client.
func (m *modelEndpoint) beginUsage(ctx context.Context, accept string) *usageAttempt {
	turn, _ := ctx.Value(usageKeyContext{}).(*usageTurn)
	call, _ := ctx.Value(upstreamCallKey{}).(*upstreamCall)
	if turn == nil || call == nil || accept != "text/event-stream" {
		return nil
	}
	if n := len(turn.attempts); n > 0 {
		prev := turn.attempts[n-1]
		prev.duration = time.Since(prev.started).Milliseconds()
	}
	a := &usageAttempt{id: uuid.NewString(), provider: m.spec.id, instance: m.spec.id, wire: m.spec.wire, status: "error", started: time.Now()}
	if turn.purpose == "check" && !turn.savedCheck {
		a.instance = "draft"
	}
	if validUsageModel(call.model) && (m.key == "" || !strings.Contains(call.model, m.key)) {
		a.requested = call.model
	}
	if m.spec.id == "ollama-local" {
		a.remoteOllama = turn.remoteOllama || ollamaCloudHost(m.baseURL) || m.remoteOllamaModel(a.requested)
	}
	turn.attempts = append(turn.attempts, a)
	return a
}

func (a *usageAttempt) track(next func() (contract.StreamEvent, error)) func() (contract.StreamEvent, error) {
	a.status = "incomplete"
	// choice zero may finish before trailing usage. wait for a clean end.
	finished := false
	return func() (contract.StreamEvent, error) {
		e, err := next()
		switch {
		case e.Type == contract.EventError || e.Type == contract.EventMalformed || err != nil && !errors.Is(err, io.EOF):
			a.status = "error"
		case e.Type == contract.EventChunk && !finished:
			for _, choice := range e.Chunk.Choices {
				if choice.Index == 0 {
					finished = choice.FinishReason != nil && *choice.FinishReason != ""
					break
				}
			}
		case e.Type == contract.EventDone || finished && errors.Is(err, io.EOF) && a.status != "error":
			a.terminal = true
			if a.status != "error" && !a.incomplete {
				a.status = "ok"
			}
		}
		return e, err
	}
}

type usageBatch struct {
	ctx      context.Context
	caller   chan recordCaller
	overflow bool
	org      int64
	turn     *usageTurn
}

type usageWriter struct {
	store     *recordStore
	logger    log.Logger
	retention int
	queue     chan usageBatch
	done      chan struct{}
	mu        sync.Mutex
	gaps      map[int64]int64
	closed    bool
}

func newUsageWriter(store *recordStore, data json.RawMessage) *usageWriter {
	var settings struct {
		Days int `json:"usageRetentionDays"`
	}
	if json.Unmarshal(data, &settings) != nil || settings.Days < 1 || settings.Days > 36500 {
		settings.Days = 90
	}
	w := &usageWriter{store: store, logger: backend.Logger.With("component", "usage"), retention: settings.Days, queue: make(chan usageBatch, 64), done: make(chan struct{}), gaps: make(map[int64]int64)}
	go func() {
		defer close(w.done)
		for b := range w.queue {
			c := <-b.caller
			if w.accountable(b, c) && (c.keyProblem != nil || !w.write(b, c)) {
				w.mu.Lock()
				w.miss(b)
				w.mu.Unlock()
			}
		}
	}()
	return w
}

func (w *usageWriter) close() {
	w.mu.Lock()
	if !w.closed {
		w.closed = true
		close(w.queue)
	}
	w.mu.Unlock()
	<-w.done
}

// a signing-key outage counts as a miss, but never authorizes a ledger write.
func (w *usageWriter) accountable(b usageBatch, c recordCaller) bool {
	if c.org == b.org && (c.sub != "" || c.keyProblem != nil) {
		return true
	}
	w.logger.Warn("Assistant usage dropped", "reason", "unverified_subject", "attempts", len(b.turn.attempts))
	return false
}

// verification and queue overflow can arrive in either order. the second
// records the miss without blocking the turn or starting another worker.
func (w *usageWriter) resolve(b *usageBatch, c recordCaller) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !b.overflow {
		b.caller <- c
	} else if w.accountable(*b, c) {
		w.miss(*b)
	}
}

func (w *usageWriter) miss(b usageBatch) {
	start := b.turn.attempts[0].started.UnixMilli()
	if prev := w.gaps[b.org]; prev == 0 || start < prev {
		w.gaps[b.org] = start
	}
}

func (w *usageWriter) enqueue(b *usageBatch) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.closed {
		select {
		case w.queue <- *b:
			return
		default:
		}
	}
	select {
	case c := <-b.caller:
		if w.accountable(*b, c) {
			w.miss(*b)
		}
	default:
		b.overflow = true
	}
}

func (w *usageWriter) write(b usageBatch, c recordCaller) bool {
	ctx, cancel := context.WithTimeout(b.ctx, 2*time.Second)
	defer cancel()
	if w.store.ensureOpen(ctx) != nil {
		return false
	}
	db := w.store.db
	var start int64
	err := db.Write(ctx, func(tx *store.Tx) error {
		ctx := tx.Context()
		var pinned time.Time
		for _, a := range b.turn.attempts {
			if day := a.started.UTC().Truncate(24 * time.Hour); !day.Equal(pinned) {
				if err := w.store.snapshotPrices(ctx, tx, day); err != nil {
					return err
				}
				pinned = day
			}
			if err := a.insert(ctx, tx, c, b.turn); err != nil {
				return err
			}
		}
		w.mu.Lock()
		start = w.gaps[c.org]
		w.mu.Unlock()
		if start != 0 {
			return tx.PutUsageGap(store.UsageGap{OrgID: c.org, StartedMS: start, EndedMS: time.Now().UnixMilli()})
		}
		return nil
	})
	if err != nil {
		return false
	}
	if start != 0 {
		w.mu.Lock()
		if w.gaps[c.org] == start {
			delete(w.gaps, c.org)
		}
		w.mu.Unlock()
	}
	if err := rollupUsage(ctx, db, c.org, time.Now().UTC().AddDate(0, 0, -w.retention)); err != nil {
		warnRecordFailure("usage_rollup", store.Class(err))
	}
	return true
}

func (a *usageAttempt) insert(_ context.Context, tx *store.Tx, c recordCaller, turn *usageTurn) error {
	source := "none"
	if a.counts.micro != nil {
		source = "reported"
	} else if billing := ollamaBilling(a.provider, a.requested, a.reported, a.remoteOllama); billing != "" {
		source = billing
	} else if a.provider == "openai" || a.provider == "anthropic" {
		source = a.rollupRate()
	}
	var raw *string
	if a.raw != "" {
		raw = &a.raw
	}
	v := a.counts
	return tx.InsertUsage(store.UsageLedger{
		RequestID: store.ID(a.id), StartedMS: a.started.UnixMilli(), DurationMS: a.duration,
		OrgID: c.org, OwnerSub: store.LongKey(c.sub), ConversationID: store.Label(turn.conversation),
		UsageDimensions: store.UsageDimensions{
			ProviderKind: a.provider, InstanceID: a.instance, RequestedModel: a.requested, ReportedModel: a.reported,
			Wire: string(a.wire), Purpose: turn.purpose, Status: a.status, Partial: !a.terminal, CostSource: source,
		},
		UsageMeasures: store.UsageMeasures{
			InputUncached: v.input, CacheRead: v.read, CacheWrite: v.write, Output: v.output,
			Reasoning: v.reasoning, CostUSDMicro: v.micro,
		},
		UsageJSON: raw, ReportedCost: v.cost,
	})
}

func (w *usageWriter) gap(r *http.Request) *contract.UsageGap {
	org := backend.PluginConfigFromContext(r.Context()).OrgID
	w.mu.Lock()
	start := w.gaps[org]
	w.mu.Unlock()
	gap := &contract.UsageGap{StartedMS: start, Note: "Some usage may be missing. Times are approximate."}
	if start != 0 {
		return gap
	}
	w.store.mu.Lock()
	db := w.store.db
	w.store.mu.Unlock()
	if db == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(r.Context(), 250*time.Millisecond)
	defer cancel()
	err := db.Read(ctx, func(tx *store.Tx) error {
		row, found, err := tx.LatestUsageGap(org, time.Now().Add(-24*time.Hour).UnixMilli())
		if found {
			gap.StartedMS, gap.EndedMS = row.StartedMS, row.EndedMS
		} else {
			gap = nil
		}
		return err
	})
	if err != nil {
		return nil
	}
	return gap
}
