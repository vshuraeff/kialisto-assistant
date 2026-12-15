package plugin

import (
	"cmp"
	"context"
	"crypto/sha256"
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
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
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
	values                               [7]*int64
	known                                [7]int64
}

const (
	reportedSlot  = 5
	estimatedSlot = 6
)

func (a *usageSample) measure(i int) *int64 {
	if a.known[i] != a.requests {
		return nil
	}
	return a.values[i]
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
		a.values[estimatedSlot] = q.MicroUSD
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
		if value := row.values[i]; row.known[i] > 0 && value != nil {
			s.sums[i].Add(&s.sums[i], big.NewInt(*value))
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
		if value := row.values[i]; row.known[i] > 0 && value != nil {
			s.known[i] = true
			if i == 3 {
				s.out.Add(&s.out, big.NewInt(*value))
			} else {
				s.in.Add(&s.in, big.NewInt(*value))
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
	var result usageReport
	err := app.records.db.Read(ctx, func(tx *store.Tx) error {
		ctx := tx.Context()
		prices, err := app.usagePrices(ctx, tx, c.org)
		if err != nil {
			return err
		}
		if app.billing != nil && c.admin && q.admin && q.user == "" {
			q.billing, err = app.billing.summary(ctx, tx, c.org, q)
			if err != nil {
				return err
			}
		}
		result, err = readUsageRows(ctx, tx, prices, c, q)
		if err != nil {
			return err
		}
		if q.billing != nil {
			q.billing.finish(prices, q.from, q.to)
			result.Billing = q.billing
		}
		return labelUsage(tx, c, q, result.Conversations)
	})
	return result, err
}

type dailyPrices struct {
	day     int64
	catalog *priceCatalog
}

func priceHistory(tx *store.Tx, installation store.ID, filter store.UsageFilter) ([]dailyPrices, error) {
	var history []dailyPrices
	var last string
	err := tx.PriceHistory(installation, filter, func(row store.PriceSnapshot) error {
		if last == row.Payload {
			return nil
		}
		catalog, err := parsePriceCatalog([]byte(row.Payload))
		if err != nil {
			return err
		}
		history = append(history, dailyPrices{row.DayMS, catalog})
		last = row.Payload
		return nil
	})
	return history, err
}

func readUsageRows(_ context.Context, tx *store.Tx, prices *usagePrices, c recordCaller, q usageQuery) (usageReport, error) {
	result := usageReport{Conversation: q.conversation, Series: []*usageSeries{}, Breakdown: []*usageGroup{}, Providers: []*usageGroup{}}
	filter := store.UsageFilter{OrgID: c.org, FromMS: q.from, ToMS: q.to}
	if !q.admin {
		filter.OwnerSub = store.LongKey(c.sub)
	}
	if q.conversation != "" {
		filter.ConversationIDs = []store.Label{store.Label(q.conversation)}
	} else if len(q.chatTotals) > 0 {
		for id := range q.chatTotals {
			filter.ConversationIDs = append(filter.ConversationIDs, store.Label(id))
		}
	}
	var history []dailyPrices
	if prices != nil && prices.catalog != nil {
		var err error
		history, err = priceHistory(tx, store.ID(prices.installation), filter)
		if err != nil {
			return result, err
		}
		// keep the current catalog for billing offers.
		historical := *prices
		prices = &historical
	}
	series := map[int64]*usageSeries{}
	providers := map[string]*usageGroup{}
	models := map[usageModel]*usageGroup{}
	list := map[string]*usageGroup{}
	const pageSize = 50
	var ids []string
	more := false
	allUsers := q.admin && q.user == ""
	err := tx.StreamUsage(filter, func(row store.UsageRow) error {
		a := usageSample{
			usageModel:   usageModel{Provider: row.ProviderKind, Instance: row.InstanceID, Requested: row.RequestedModel, Reported: row.ReportedModel},
			owner:        string(row.OwnerSub),
			conversation: string(row.ConversationID),
			purpose:      row.Purpose,
			status:       row.Status,
			stamp:        row.StartedMS,
			requests:     row.Requests,
			billing:      row.CostSource,
			values:       [7]*int64{row.InputUncached, row.CacheRead, row.CacheWrite, row.Output, row.Reasoning, row.CostUSDMicro},
			known:        [7]int64{row.NInput, row.NRead, row.NWrite, row.NOutput, row.NReasoning, row.NCost},
		}
		if row.Partial {
			a.partial = 1
		}
		var raw string
		if row.Detail {
			a.detailWire = providerWire(row.Wire)
			if row.UsageJSON != nil {
				raw = *row.UsageJSON
			}
		}
		var id string
		if q.admin {
			id = usageUserID(c.org, a.owner)
			if q.user != "" && q.user != id {
				return nil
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
			return nil
		}
		result.Total.add(&a)
		if q.conversation != "" {
			return nil
		}
		start := a.stamp / q.interval * q.interval
		bucket := series[start]
		if bucket == nil {
			bucket = &usageSeries{Start: start}
			series[start] = bucket
		}
		bucket.Total.add(&a)
		var reported int64
		if row.CostUSDMicro != nil {
			reported = *row.CostUSDMicro
		}
		if prices.freeTokens(a.usageModel, source, reported, a.stamp, quote) {
			bucket.free.add(&a)
		} else {
			bucket.paid.add(&a)
		}
		if models[a.usageModel] == nil {
			if len(models) >= 2000 {
				return &contract.Error{Code: contract.CodePayloadTooLarge, Message: "Choose a shorter period to see fewer models."}
			}
			model := a.usageModel
			models[model] = &usageGroup{Model: &model}
		}
		group := models[a.usageModel]
		group.Total.add(&a)
		if n := a.known[reportedSlot]; n > 0 && n < a.requests {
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
						return nil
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
		return nil
	})
	if err != nil {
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
