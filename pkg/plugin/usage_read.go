package plugin

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"math/big"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func (app *App) registerUsage(mux *http.ServeMux) {
	s := app.records
	for _, path := range []string{"me", "me/conversations/{conversation}", "users", "users/{user}"} {
		admin := strings.HasPrefix(path, "users")
		mux.HandleFunc("GET /v1/usage/"+path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			caller, err := s.identity.caller(r)
			if err != nil {
				writeError(w, recordError(err))
				return
			}
			if caller.sub == "" {
				writeError(w, caller.privateProblem())
				return
			}
			if admin && !caller.admin {
				writeError(w, &contract.Error{Code: contract.CodeForbidden, Message: "Only organization administrators can view other users’ usage."})
				return
			}
			q, ok := parseUsageQuery(r, admin)
			if !ok {
				writeError(w, &contract.Error{Code: contract.CodeInvalidRequest, Message: "Choose whole hours in UTC and a valid user or chat."})
				return
			}
			if problem := s.ensureOpen(r.Context()); problem != nil {
				writeError(w, recordError(problem))
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
			defer cancel()
			result, err := app.readUsage(ctx, caller, q)
			if err != nil {
				writeError(w, recordError(err))
				return
			}
			if len(result.Conversations) > 0 {
				if err := s.labelUsage(ctx, caller, q, result.Conversations); err != nil {
					writeError(w, recordError(err))
					return
				}
			}
			writeJSON(w, http.StatusOK, result)
		})
	}
}

type usageQuery struct {
	billing                    *billingSummary
	chatTotals                 map[string]*usageSum
	admin                      bool
	user, conversation, cursor string
	from, to, interval         int64
}

const usageHourMS = 3600000

func parseUsageQuery(r *http.Request, admin bool) (usageQuery, bool) {
	v := r.URL.Query()
	q := usageQuery{admin: admin, user: r.PathValue("user"), conversation: r.PathValue("conversation"), cursor: v.Get("cursor"), interval: 24 * usageHourMS}
	if q.conversation != "" {
		id, err := uuid.Parse(q.conversation)
		return q, err == nil && id.String() == q.conversation && len(v) == 0
	}
	if q.user != "" {
		if b, err := hex.DecodeString(q.user); err != nil || len(b) != 16 {
			return q, false
		}
	}
	if len(q.cursor) > 64 {
		return q, false
	}
	parse := func(k string) int64 {
		if len(v[k]) != 1 {
			return -1
		}
		ms, err := strconv.ParseInt(v.Get(k), 10, 64)
		if err != nil || ms < 0 || ms%usageHourMS != 0 {
			return -1
		}
		return ms
	}
	q.from, q.to = parse("from"), parse("to")
	switch v.Get("interval") {
	case "hour":
		q.interval = usageHourMS
	case "day", "":
	default:
		return q, false
	}
	return q, q.from >= 0 && q.to > q.from && q.to-q.from <= 366*q.interval
}

func usageUserID(org int64, sub string) string {
	hash := sha256.Sum256([]byte(strconv.FormatInt(org, 10) + "/" + sub))
	return hex.EncodeToString(hash[:16])
}

type usageModel struct {
	Provider  string `json:"provider"`
	Instance  string `json:"instance"`
	Requested string `json:"requestedModel"`
	Reported  string `json:"reportedModel"`
}
type usageSample struct {
	usageModel
	detailWire                           providerWire
	cacheUnknown                         bool
	incompletePrice                      bool
	billing                              string
	owner, conversation, purpose, status string
	stamp, requests, partial             int64
	values                               [7]sql.NullInt64
	known                                [7]int64
}

const (
	reportedSlot  = 5
	estimatedSlot = 6
)

func (a *usageSample) measure(i int) *int64 {
	if a.known[i] != a.requests || !a.values[i].Valid {
		return nil
	}
	return &a.values[i].Int64
}

func (a *usageSample) price(prices *usagePrices, raw string) usagePriceQuote {
	// an hourly sum with any reported charges cannot be priced a second time.
	if a.known[reportedSlot] > 0 {
		a.billing = "reported"
		return usagePriceQuote{Source: "reported"}
	}
	q := prices.quote(usagePriceInput{
		Wire: a.detailWire, Hourly: a.detailWire == "",
		Provider: a.Provider, Requested: a.Requested, Reported: a.Reported, Billing: a.billing,
		StartedMS: a.stamp, Requests: a.requests, Partial: a.partial != 0, Raw: raw,
		Input: a.measure(0), Read: a.measure(1), Write: a.measure(2), Output: a.measure(3), Reasoning: a.measure(4),
	})
	a.billing = q.Source
	a.cacheUnknown = q.cacheUnknown
	a.incompletePrice = q.incomplete
	if q.MicroUSD != nil {
		a.values[estimatedSlot] = sql.NullInt64{Int64: *q.MicroUSD, Valid: true}
		a.known[estimatedSlot] = a.requests
	}
	return q
}

var usageNames = [...]string{"inputUncached", "cacheRead", "cacheWrite", "output", "reasoning", "reportedMicroUSD", "estimatedMicroUSD"}

type usageSum struct {
	Requests             int64              `json:"requests"`
	SummaryRequests      int64              `json:"summaryRequests,omitempty"`
	Status               map[string]int64   `json:"status"`
	Partial              int64              `json:"partialRequests"`
	Unpriced             int64              `json:"unpricedRequests"`
	Free                 bool               `json:"free"`
	OllamaPlanRequests   int64              `json:"ollamaPlanRequests"`
	CatalogRequests      int64              `json:"catalogRequests,omitempty"`
	AdminRequests        int64              `json:"adminRequests,omitempty"`
	UnknownCacheRequests int64              `json:"unknownCacheRequests,omitempty"`
	Known                map[string]int64   `json:"known"`
	Values               map[string]*string `json:"values"`
	sums                 [7]big.Int
}

func (s *usageSum) init() {
	if s.Status == nil {
		s.Status = make(map[string]int64)
		s.Known = make(map[string]int64)
		s.Values = make(map[string]*string)
	}
}

func (a *usageSample) unpricedRequests() int64 {
	n := a.requests - a.known[reportedSlot]
	if !a.incompletePrice {
		n -= a.known[estimatedSlot]
	}
	return n
}

func (s *usageSum) add(row *usageSample) {
	s.init()
	s.Free = (s.Requests == 0 || s.Free) && row.billing == "local"
	switch row.billing {
	case "plan":
		s.OllamaPlanRequests += row.requests
	case "catalog":
		s.CatalogRequests += row.requests
	case "admin":
		s.AdminRequests += row.requests
	}
	if row.cacheUnknown {
		s.UnknownCacheRequests += row.requests
	}
	s.Requests += row.requests
	if row.purpose == "summary" {
		s.SummaryRequests += row.requests
	}
	s.Status[row.status] += row.requests
	s.Partial += row.partial * row.requests
	s.Unpriced += row.unpricedRequests()
	for i, name := range usageNames {
		s.Known[name] += row.known[i]
		if row.known[i] > 0 {
			s.sums[i].Add(&s.sums[i], big.NewInt(row.values[i].Int64))
		}
	}
}

func (s *usageSum) finish() {
	s.init()
	for i, name := range usageNames {
		if s.Known[name] > 0 {
			v := s.sums[i].String()
			s.Values[name] = &v
		} else {
			s.Values[name] = nil
		}
	}
}

type usageGroup struct {
	PriceSource  string            `json:"priceSource,omitempty"`
	Prices       []usageModelPrice `json:"prices,omitempty"`
	Provider     string            `json:"provider,omitempty"`
	Model        *usageModel       `json:"model,omitempty"`
	User         string            `json:"userId,omitempty"`
	Conversation string            `json:"conversationId,omitempty"`
	Start        *int64            `json:"startMs,omitempty"`
	Total        usageSum          `json:"total"`
	Title        string            `json:"title,omitempty"`
	Record       *usageRecord      `json:"record,omitempty"`
	Deleted      *digestLabel      `json:"deleted,omitempty"`
	owner        string
}

type usageSeries struct {
	Start   int64    `json:"startMs"`
	Total   usageSum `json:"total"`
	InPaid  *string  `json:"inPaid"`
	InFree  *string  `json:"inFree"`
	OutPaid *string  `json:"outPaid"`
	OutFree *string  `json:"outFree"`
	paid    usageTokens
	free    usageTokens
}

type usageTokens struct {
	in, out big.Int
	known   [4]bool
	present bool
}

func (s *usageTokens) add(row *usageSample) {
	s.present = true
	for i := range s.known {
		if row.known[i] > 0 {
			s.known[i] = true
			if i == 3 {
				s.out.Add(&s.out, big.NewInt(row.values[i].Int64))
			} else {
				s.in.Add(&s.in, big.NewInt(row.values[i].Int64))
			}
		}
	}
}

func (s *usageTokens) counts() (in, out *string) {
	if !s.present || s.known[0] && s.known[1] && s.known[2] {
		v := s.in.String()
		in = &v
	}
	if !s.present || s.known[3] {
		v := s.out.String()
		out = &v
	}
	return in, out
}

type usageModelPrice struct {
	Source    string      `json:"source"`
	Requests  int64       `json:"requests"`
	CatalogID string      `json:"catalogId,omitempty"`
	Rates     *priceRates `json:"rates,omitempty"`
}

func (g *usageGroup) addPrice(q usagePriceQuote, requests int64) {
	if g.PriceSource == "" {
		g.PriceSource = q.Source
	} else if g.PriceSource != q.Source {
		g.PriceSource = "mixed"
	}
	for i := range g.Prices {
		p := &g.Prices[i]
		if p.Source == q.Source && p.CatalogID == q.CatalogID &&
			(p.Rates == q.Rates || p.Rates != nil && q.Rates != nil && *p.Rates == *q.Rates) {
			p.Requests += requests
			return
		}
	}
	g.Prices = append(g.Prices, usageModelPrice{q.Source, requests, q.CatalogID, q.Rates})
}

type usageReport struct {
	Billing       *billingSummary `json:"anthropicBilling,omitempty"`
	Total         usageSum        `json:"total"`
	Conversation  string          `json:"conversationId,omitempty"`
	Series        []*usageSeries  `json:"series"`
	Providers     []*usageGroup   `json:"providers"`
	Breakdown     []*usageGroup   `json:"breakdown"`
	Users         []*usageGroup   `json:"users,omitempty"`
	Conversations []*usageGroup   `json:"conversations,omitempty"`
	Next          string          `json:"nextCursor,omitempty"`
}

func (app *App) readUsage(ctx context.Context, c recordCaller, q usageQuery) (usageReport, error) {
	tx, err := app.records.usageSnapshot(ctx)
	if err != nil {
		return usageReport{}, err
	}
	defer tx.Rollback()
	prices, err := app.usagePrices(ctx, tx, c.org)
	if err != nil {
		return usageReport{}, err
	}
	if app.billing != nil && c.admin && q.admin && q.user == "" {
		q.billing, err = app.billing.summary(ctx, tx, c.org, q)
		if err != nil {
			return usageReport{}, err
		}
	}
	result, err := readUsageRows(ctx, tx, prices, c, q)
	if err == nil && q.billing != nil {
		q.billing.finish(prices, q.from, q.to)
		result.Billing = q.billing
	}
	return result, err
}

type dailyPrices struct {
	day     int64
	catalog *priceCatalog
}

// fetch only snapshots used by this report. a chat may span years with
// just a handful of requests. older rows use the earliest available day.
func priceHistory(ctx context.Context, tx *sql.Tx, installation, query string, args []any) ([]dailyPrices, error) {
	id := "$" + strconv.Itoa(len(args)+1)
	rows, err := tx.QueryContext(ctx, `WITH days AS (
		SELECT DISTINCT (started_ms / 86400000) * 86400000 AS day_ms FROM (`+query+`) AS usage_rows
		WHERE COALESCE(cost_usd_micro,0)=0
	) SELECT day_ms,payload FROM sha_assistant_price_snapshot
	WHERE installation_id=`+id+` AND day_ms IN (
		SELECT COALESCE(
			(SELECT max(s.day_ms) FROM sha_assistant_price_snapshot s WHERE s.installation_id=`+id+` AND s.day_ms<=days.day_ms),
			(SELECT min(s.day_ms) FROM sha_assistant_price_snapshot s WHERE s.installation_id=`+id+`)
		) FROM days
	) ORDER BY day_ms`, append(args, installation)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var history []dailyPrices
	var last []byte
	for rows.Next() {
		var day int64
		var raw []byte
		if err := rows.Scan(&day, &raw); err != nil {
			return nil, err
		}
		if bytes.Equal(last, raw) {
			continue
		}
		catalog, err := parsePriceCatalog(raw)
		if err != nil {
			return nil, err
		}
		history = append(history, dailyPrices{day, catalog})
		last = raw
	}
	return history, rows.Err()
}

func readUsageRows(ctx context.Context, tx *sql.Tx, prices *usagePrices, c recordCaller, q usageQuery) (usageReport, error) {
	result := usageReport{Conversation: q.conversation, Series: []*usageSeries{}, Breakdown: []*usageGroup{}, Providers: []*usageGroup{}}
	where := " WHERE org_id=$1"
	args := []any{c.org}
	if !q.admin {
		where += " AND owner_sub=$2"
		args = append(args, c.sub)
	}
	if q.conversation != "" {
		where += " AND conversation_id=$3"
		args = append(args, q.conversation)
	}
	// history needs lifetime totals for just the current page of deleted chats.
	if len(q.chatTotals) > 0 {
		var params []string
		for id := range q.chatTotals {
			args = append(args, id)
			params = append(params, "$"+strconv.Itoa(len(args)))
		}
		where += " AND conversation_id IN (" + strings.Join(params, ",") + ")"
	}
	window := q.conversation == "" && len(q.chatTotals) == 0
	part := func(raw bool) string {
		stamp, table, counts := "hour_ms", "hour", usageCoverage
		n, evidence, source := "requests", "'',''", "cost_source"
		if raw {
			stamp, table, n = "started_ms", "ledger", "1"
			evidence = "wire,coalesce(usage_json,'')"
			source = ledgerCostSource
			var flags []string
			for _, name := range strings.Split(usageMeasures, ",") {
				flags = append(flags, "CASE WHEN "+name+" IS NULL THEN 0 ELSE 1 END")
			}
			counts = strings.Join(flags, ",")
		}
		sqlText := "SELECT " + stamp + ",owner_sub,conversation_id,provider_kind,instance_id,requested_model,reported_model,purpose,status,partial," + source + "," + n + "," + usageMeasures + "," + counts + "," + evidence + " FROM sha_assistant_usage_" + table + where
		if window {
			sqlText += " AND " + stamp + ">=$" + strconv.Itoa(len(args)+1) + " AND " + stamp + "<$" + strconv.Itoa(len(args)+2)
		}
		return sqlText
	}
	// one statement sees either side of a concurrent rollup, never both.
	query := part(true) + " UNION ALL " + part(false)
	if window {
		args = append(args, q.from, q.to)
	}
	var history []dailyPrices
	if prices != nil && prices.catalog != nil {
		var err error
		// Keep the current catalog for billing offers while pricing each row at its historical rate.
		historical := *prices
		prices = &historical
		history, err = priceHistory(ctx, tx, prices.installation, query, args)
		if err != nil {
			return result, err
		}
	}
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	series := map[int64]*usageSeries{}
	providers := map[string]*usageGroup{}
	models := map[usageModel]*usageGroup{}
	list := map[string]*usageGroup{}
	const pageSize = 50
	var ids []string
	more := false
	allUsers := q.admin && q.user == ""
	for rows.Next() {
		var a usageSample
		var raw string
		v, k := &a.values, &a.known
		if err := rows.Scan(&a.stamp, &a.owner, &a.conversation, &a.Provider, &a.Instance, &a.Requested, &a.Reported, &a.purpose, &a.status, &a.partial, &a.billing, &a.requests,
			&v[0], &v[1], &v[2], &v[3], &v[4], &v[5], &k[0], &k[1], &k[2], &k[3], &k[4], &k[5], &a.detailWire, &raw); err != nil {
			return result, err
		}
		var id string
		if q.admin {
			id = usageUserID(c.org, a.owner)
			if q.user != "" && q.user != id {
				continue
			}
		}
		if len(history) > 0 {
			i := sort.Search(len(history), func(i int) bool { return history[i].day > a.stamp })
			prices.catalog = history[max(0, i-1)].catalog
		}
		source := a.billing
		quote := a.price(prices, raw)
		q.billing.estimate(&a)
		if len(q.chatTotals) > 0 {
			q.chatTotals[a.conversation].add(&a)
			continue
		}
		result.Total.add(&a)
		if q.conversation != "" {
			continue
		}
		start := a.stamp / q.interval * q.interval
		bucket := series[start]
		if bucket == nil {
			bucket = &usageSeries{Start: start}
			series[start] = bucket
		}
		bucket.Total.add(&a)
		if prices.freeTokens(a.usageModel, source, v[reportedSlot].Int64, a.stamp, quote) {
			bucket.free.add(&a)
		} else {
			bucket.paid.add(&a)
		}
		if models[a.usageModel] == nil {
			if len(models) >= 2000 {
				return result, &contract.Error{Code: contract.CodePayloadTooLarge, Message: "Choose a shorter period to see fewer models."}
			}
			model := a.usageModel
			models[model] = &usageGroup{Model: &model}
		}
		group := models[a.usageModel]
		group.Total.add(&a)
		if n := k[reportedSlot]; n > 0 && n < a.requests {
			group.addPrice(quote, n)
			group.addPrice(usagePriceQuote{Source: "none"}, a.requests-n)
		} else {
			group.addPrice(quote, a.requests)
		}
		if providers[a.Provider] == nil {
			providers[a.Provider] = &usageGroup{Provider: a.Provider}
		}
		providers[a.Provider].Total.add(&a)
		// a conversation list always has a single owner, including on the admin route.
		if !allUsers {
			id = a.conversation
		}
		if id > q.cursor {
			if list[id] == nil {
				index, _ := slices.BinarySearch(ids, id)
				if len(ids) == pageSize {
					more = true
					if index == pageSize {
						continue
					}
					delete(list, ids[pageSize-1])
					ids = ids[:pageSize-1]
				}
				ids = slices.Insert(ids, index, id)
				g := &usageGroup{}
				if allUsers {
					g.User = id
				} else {
					g.Conversation = id
					g.owner = a.owner
				}
				list[id] = g
			}
			list[id].Total.add(&a)
		}
	}
	if err := rows.Err(); err != nil {
		return result, err
	}
	for _, total := range q.chatTotals {
		total.finish()
	}
	result.Total.finish()
	for _, g := range series {
		g.Total.finish()
		g.InPaid, g.OutPaid = g.paid.counts()
		g.InFree, g.OutFree = g.free.counts()
		result.Series = append(result.Series, g)
	}
	slices.SortFunc(result.Series, func(a, b *usageSeries) int { return cmp.Compare(a.Start, b.Start) })
	for _, g := range providers {
		g.Total.finish()
		result.Providers = append(result.Providers, g)
	}
	slices.SortFunc(result.Providers, func(a, b *usageGroup) int { return strings.Compare(a.Provider, b.Provider) })
	for _, g := range models {
		g.Total.finish()
		result.Breakdown = append(result.Breakdown, g)
	}
	slices.SortFunc(result.Breakdown, func(a, b *usageGroup) int {
		x, y := a.Model, b.Model
		return slices.Compare([]string{x.Provider, x.Instance, x.Requested, x.Reported}, []string{y.Provider, y.Instance, y.Requested, y.Reported})
	})
	if more {
		result.Next = ids[len(ids)-1]
	}
	for _, id := range ids {
		g := list[id]
		g.Total.finish()
		if allUsers {
			result.Users = append(result.Users, g)
		} else {
			result.Conversations = append(result.Conversations, g)
		}
	}
	return result, nil
}
