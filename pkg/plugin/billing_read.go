package plugin

import (
	"cmp"
	"context"
	"database/sql"
	"math/big"
	"slices"
)

const billDayMS = 24 * usageHourMS

type billingDay struct {
	Day   int64  `json:"day"`
	Model string `json:"model"`
}
type billingComparison struct {
	billingDay
	Billed                  *string `json:"billed"`
	Estimate                string  `json:"estimate"`
	Difference              *string `json:"difference"`
	Unknown                 int64   `json:"unknown"`
	amount, list, estimated big.Int
}
type billingDiscount struct {
	Model   string            `json:"model"`
	Percent string            `json:"percent"`
	Rates   map[string]string `json:"rates,omitempty"`
}
type billingSummary struct {
	Status    string               `json:"status"`
	Refreshed int64                `json:"refreshed"`
	Checked   int64                `json:"checked"`
	Legacy    bool                 `json:"legacy"`
	Rows      []*billingComparison `json:"rows,omitempty"`
	Discounts []billingDiscount    `json:"discounts,omitempty"`
	days      map[billingDay]*billingComparison
}

func (b *billingSummary) day(key billingDay) *billingComparison {
	if b.days[key] == nil {
		b.days[key] = &billingComparison{billingDay: key}
	}
	return b.days[key]
}

func (b *billingSummary) estimate(a *usageSample) {
	if b == nil || a.Provider != "anthropic" {
		return
	}
	row := b.day(billingDay{a.stamp / billDayMS * billDayMS, cmp.Or(a.Reported, a.Requested)})
	for _, i := range []int{reportedSlot, estimatedSlot} {
		row.estimated.Add(&row.estimated, big.NewInt(a.values[i].Int64))
	}
	row.Unknown += a.unpricedRequests()
}

func (j *billingJob) summary(ctx context.Context, tx *sql.Tx, org int64, q usageQuery) (*billingSummary, error) {
	b := &billingSummary{days: make(map[billingDay]*billingComparison)}
	err := tx.QueryRowContext(ctx, `SELECT checked_ms,refreshed_ms,status FROM sha_assistant_billing_sync WHERE org_id=$1 AND provider=$2 AND scope_id=$3`, org, j.provider, j.scopeID).Scan(&b.Checked, &b.Refreshed, &b.Status)
	if err == sql.ErrNoRows {
		b.Status = "running"
		return b, nil
	}
	if err != nil || b.Checked == 0 {
		return b, err
	}
	b.Legacy = b.Status == "legacy"
	rows, err := tx.QueryContext(ctx, `SELECT day_ms,model,amount,list_amount FROM sha_assistant_billing_cost WHERE org_id=$1 AND provider=$2 AND day_ms>=$3 AND day_ms<$4`, org, j.provider, q.from, q.to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var key billingDay
		var amount, list int64
		if err = rows.Scan(&key.Day, &key.Model, &amount, &list); err != nil {
			return nil, err
		}
		row := b.day(key)
		row.amount.Add(&row.amount, big.NewInt(amount))
		row.list.Add(&row.list, big.NewInt(list))
	}
	return b, rows.Err()
}

func billDollars(n *big.Int) *string {
	s := new(big.Rat).SetFrac(n, big.NewInt(100000000)).FloatString(8)
	return &s
}

func (b *billingSummary) finish(prices *usagePrices, from, to int64) {
	end := b.Checked / billDayMS * billDayMS
	through := min(b.Refreshed, end)
	if b.Legacy {
		through = end - billDayMS
	}
	ratios := map[string][]*big.Rat{}
	for _, row := range b.days {
		row.estimated.Mul(&row.estimated, big.NewInt(100))
		row.Estimate = *billDollars(&row.estimated)
		// A daily charge cannot be compared with a slice of that day.
		if row.Day < from || (row.Day < end && row.Day+billDayMS > to) {
			continue
		}
		if b.Checked > 0 && row.Day < end-35*billDayMS {
			continue
		}
		if row.Day+billDayMS <= through && b.Checked > 0 {
			row.Billed = billDollars(&row.amount)
			if row.Unknown == 0 {
				row.Difference = billDollars(new(big.Int).Sub(&row.amount, &row.estimated))
			}
			if row.list.Sign() > 0 && row.Model != "" {
				ratios[row.Model] = append(ratios[row.Model], new(big.Rat).SetFrac(&row.amount, &row.list))
			}
		}
		b.Rows = append(b.Rows, row)
	}
	slices.SortFunc(b.Rows, func(a, b *billingComparison) int {
		return cmp.Or(cmp.Compare(b.Day, a.Day), cmp.Compare(a.Model, b.Model))
	})
	if b.Status != "ready" {
		return
	}
	for model, days := range ratios {
		if discount, ok := steadyDiscount(model, days, prices); ok {
			b.Discounts = append(b.Discounts, discount)
		}
	}
	slices.SortFunc(b.Discounts, func(a, b billingDiscount) int { return cmp.Compare(a.Model, b.Model) })
}

// three completed days with the same percentage to two decimal places
func steadyDiscount(model string, days []*big.Rat, prices *usagePrices) (billingDiscount, bool) {
	if len(days) < 3 {
		return billingDiscount{}, false
	}
	// derive the proposed rates from the same rounded percentage shown on screen
	factor, ok := new(big.Rat).SetString(days[0].FloatString(4))
	if !ok || factor.Sign() <= 0 {
		return billingDiscount{}, false
	}
	for _, day := range days {
		if day.Sign() <= 0 || day.Cmp(big.NewRat(1, 1)) >= 0 || day.FloatString(4) != factor.FloatString(4) {
			return billingDiscount{}, false
		}
	}
	cut := new(big.Rat).Sub(big.NewRat(1, 1), factor)
	d := billingDiscount{Model: model, Percent: cut.Mul(cut, big.NewRat(100, 1)).FloatString(2)}
	if d.Percent == "0.00" {
		return d, false
	}
	quote, tiered := prices.basePrice("anthropic", model, false)
	if tiered || quote.Source != "catalog" || quote.Rates == nil {
		return d, true
	}
	r := quote.Rates
	rates := map[string]string{"input": r.Input, "output": r.Output, "cacheRead": r.CacheRead, "cacheWrite": r.CacheWrite}
	for key, value := range rates {
		n, ok := new(big.Rat).SetString(value)
		if !ok {
			return d, true
		}
		rates[key] = n.Mul(n, factor).FloatString(12)
		if !priceAmount.MatchString(rates[key]) {
			return d, true
		}
	}
	d.Rates = rates
	return d, true
}
