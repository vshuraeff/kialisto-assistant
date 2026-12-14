package plugin

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"
)

// the public feed belongs to the installation. each grafana app instance
// starts its timer on the first enabled price read, never on chat dispatch.
type priceFeed struct {
	ctx     context.Context
	cancel  context.CancelFunc
	mu      sync.Mutex
	done    chan struct{}
	next    time.Time
	version int64
	catalog *priceCatalog
}

func (f *priceFeed) close() {
	if f.cancel == nil {
		return
	}
	f.cancel()
	f.mu.Lock()
	done := f.done
	f.mu.Unlock()
	if done != nil {
		<-done
	}
}

const priceEnabledSQL = "SELECT COALESCE((SELECT enabled FROM sha_assistant_price_settings WHERE org_id=$1),1)"

func (a *App) openRouterConnected() bool {
	endpoint := a.providers.find("openrouter")
	return endpoint != nil && endpoint.problem == nil
}

func (a *App) schedulePrices(org, expires int64) bool {
	f := &a.prices
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ctx == nil || f.ctx.Err() != nil {
		return false
	}
	if f.done == nil {
		f.done = make(chan struct{})
		f.next = time.UnixMilli(expires)
		go a.refreshPrices(org)
	}
	return !time.Now().Before(f.next)
}

func (a *App) refreshPrices(org int64) {
	f := &a.prices
	defer func() {
		f.mu.Lock()
		close(f.done)
		f.done = nil
		f.mu.Unlock()
	}()
	for {
		f.mu.Lock()
		wait := time.Until(f.next)
		f.mu.Unlock()
		select {
		case <-f.ctx.Done():
			return
		case <-time.After(min(wait, maxCatalogTTL)):
		}
		ctx, cancel := context.WithTimeout(f.ctx, discoveryTimeout)
		var enabled int
		err := a.records.db.QueryRowContext(ctx, priceEnabledSQL, org).Scan(&enabled)
		var next time.Time
		useCatalog := enabled != 0 || a.openRouterConnected()
		if err == nil && useCatalog {
			next, err = a.records.refreshPriceCatalog(ctx)
		}
		cancel()
		if err != nil {
			next = time.Now().Add(failedRefreshRetry)
		} else if !useCatalog {
			return
		}
		f.mu.Lock()
		f.next = next
		f.mu.Unlock()
	}
}

func (s *recordStore) refreshPriceCatalog(ctx context.Context) (time.Time, error) {
	var old, expires int64
	var validators catalogValidators
	err := s.db.QueryRowContext(ctx, `SELECT fetched_ms,expires_ms,etag,modified FROM sha_assistant_price_catalog
		WHERE installation_id=$1`, s.installation).Scan(&old, &expires, &validators.etag, &validators.lastModified)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, err
	}
	// another replica may already have refreshed the shared copy
	if until := time.UnixMilli(expires); time.Now().Before(until) {
		return until, nil
	}
	spec, _ := catalogSpec("openrouter")
	spec.keyRequired = false
	endpoint := newModelEndpoint(spec, providerSettings{}, "", discoveryTimeout)
	if endpoint.problem != nil {
		return time.Time{}, endpoint.problem
	}
	defer endpoint.client.CloseIdleConnections()
	req, problem := endpoint.newRequest(ctx, http.MethodGet, "models", nil, "application/json", nil)
	if problem != nil {
		return time.Time{}, problem
	}
	validators.apply(req.Header)
	start := time.Now()
	resp, err := endpoint.client.Do(req)
	if err != nil {
		return time.Time{}, err
	}
	defer resp.Body.Close()
	now := time.Now()
	policy := readCatalogPolicy(resp.Header, start, now, remoteCatalogTTL)
	if policy.noStore {
		return now.Add(remoteCatalogTTL), nil
	}
	next := policy.staleAt()
	if next.Before(now.Add(minCatalogTTL)) {
		next = now.Add(minCatalogTTL)
	}
	v := policy.validators()
	var statement string
	args := []any{s.installation, now.UnixMilli(), next.UnixMilli()}
	switch {
	case resp.StatusCode == http.StatusNotModified && validators != (catalogValidators{}):
		if v.etag == "" {
			v.etag = validators.etag
		}
		if v.lastModified == "" {
			v.lastModified = validators.lastModified
		}
		statement = `UPDATE sha_assistant_price_catalog SET fetched_ms=$2,expires_ms=$3,etag=$4,modified=$5
			WHERE installation_id=$1 AND fetched_ms=$6`
		args = append(args, v.etag, v.lastModified, old)
	case resp.StatusCode == http.StatusOK:
		data, readErr := io.ReadAll(io.LimitReader(resp.Body, discoveryBodyLimit+1))
		if readErr != nil || len(data) > discoveryBodyLimit {
			return time.Time{}, errors.New("invalid price catalog size")
		}
		prices, err := decodePriceCatalog(data)
		if err != nil {
			return time.Time{}, err
		}
		if _, err := prices.catalog(); err != nil {
			return time.Time{}, err
		}
		data, err = json.Marshal(prices)
		if err != nil {
			return time.Time{}, err
		}
		statement = `INSERT INTO sha_assistant_price_catalog (installation_id,fetched_ms,expires_ms,etag,modified,payload)
			VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(installation_id) DO UPDATE SET
			fetched_ms=excluded.fetched_ms,expires_ms=excluded.expires_ms,etag=excluded.etag,modified=excluded.modified,payload=excluded.payload
			WHERE sha_assistant_price_catalog.fetched_ms=$7`
		args = append(args, v.etag, v.lastModified, string(data), old)
	default:
		return time.Time{}, errors.New("price catalog unavailable")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return time.Time{}, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, statement, args...); err != nil {
		return time.Time{}, err
	}
	if err := s.snapshotPrices(ctx, tx, now); err != nil {
		return time.Time{}, err
	}
	return next, tx.Commit()
}

// the first refresh or request of a utc day pins the whole feed, including
// model aliases and tiers. never backfill a late write with a newer day's rates.
func (s *recordStore) snapshotPrices(ctx context.Context, tx *sql.Tx, at time.Time) error {
	day := at.UTC().Truncate(24 * time.Hour)
	_, err := tx.ExecContext(ctx, `INSERT INTO sha_assistant_price_snapshot (installation_id,day_ms,payload)
		SELECT installation_id,CAST($1 AS BIGINT),payload FROM sha_assistant_price_catalog
		WHERE installation_id=$2 AND fetched_ms<$3 AND NOT EXISTS (
			SELECT 1 FROM sha_assistant_price_snapshot WHERE installation_id=$2 AND day_ms=$1)
		ON CONFLICT(installation_id,day_ms) DO NOTHING`, day.UnixMilli(), s.installation, day.AddDate(0, 0, 1).UnixMilli())
	return err
}

func (a *App) readCatalogPrices(ctx context.Context, tx *sql.Tx, org int64, out *priceList) (*priceCatalog, error) {
	var enabled int
	out.Connected = a.openRouterConnected()
	if err := tx.QueryRowContext(ctx, priceEnabledSQL, org).Scan(&enabled); err != nil || enabled == 0 && !out.Connected {
		return nil, err
	}
	out.Enabled = true
	var expires int64
	err := tx.QueryRowContext(ctx, "SELECT fetched_ms,expires_ms FROM sha_assistant_price_catalog WHERE installation_id=$1",
		a.records.installation).Scan(&out.FetchedMS, &expires)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	out.Refreshing = a.schedulePrices(org, expires)
	if out.FetchedMS == 0 {
		return nil, nil
	}
	f := &a.prices
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.version != out.FetchedMS {
		var data []byte
		if err := tx.QueryRowContext(ctx, "SELECT payload FROM sha_assistant_price_catalog WHERE installation_id=$1", a.records.installation).Scan(&data); err != nil {
			return nil, err
		}
		catalog, err := parsePriceCatalog(data)
		if err != nil {
			return nil, err
		}
		f.version, f.catalog = out.FetchedMS, catalog
	}
	return f.catalog, nil
}
