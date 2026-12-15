package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/store"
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
		var enabled bool
		err := a.records.db.Read(ctx, func(tx *store.Tx) error {
			var err error
			enabled, err = tx.PricesEnabled(org)
			return err
		})
		var next time.Time
		useCatalog := enabled || a.openRouterConnected()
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
	id := store.ID(s.installation)
	var previous store.PriceCatalog
	err := s.db.Read(ctx, func(tx *store.Tx) error {
		var err error
		previous, _, err = tx.PriceCatalog(id, false)
		return err
	})
	if err != nil {
		return time.Time{}, err
	}
	// another replica may already have refreshed the shared copy
	if until := time.UnixMilli(previous.ExpiresMS); time.Now().Before(until) {
		return until, nil
	}
	validators := catalogValidators{etag: previous.ETag, lastModified: previous.Modified}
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
	catalog := store.PriceCatalog{InstallationID: id, FetchedMS: now.UnixMilli(), ExpiresMS: next.UnixMilli()}
	switch {
	case resp.StatusCode == http.StatusNotModified && validators != (catalogValidators{}):
		if v.etag == "" {
			v.etag = validators.etag
		}
		if v.lastModified == "" {
			v.lastModified = validators.lastModified
		}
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
		catalog.Payload = string(data)
	default:
		return time.Time{}, errors.New("price catalog unavailable")
	}
	catalog.ETag, catalog.Modified = v.etag, v.lastModified
	err = s.db.Write(ctx, func(tx *store.Tx) error {
		applied, err := tx.PutPriceCatalog(catalog, previous.FetchedMS)
		if err != nil || !applied {
			return err
		}
		return s.snapshotPrices(tx.Context(), tx, now)
	})
	return next, err
}

func (s *recordStore) snapshotPrices(_ context.Context, tx *store.Tx, at time.Time) error {
	return tx.SnapshotPrices(store.ID(s.installation), at.UnixMilli())
}

func (a *App) readCatalogPrices(tx *store.Tx, org int64, out *priceList) (*priceCatalog, error) {
	out.Connected = a.openRouterConnected()
	enabled, err := tx.PricesEnabled(org)
	if err != nil || !enabled && !out.Connected {
		return nil, err
	}
	out.Enabled = true
	id := store.ID(a.records.installation)
	cat, found, err := tx.PriceCatalog(id, false)
	if err != nil {
		return nil, err
	}
	out.FetchedMS = cat.FetchedMS
	out.Refreshing = a.schedulePrices(org, cat.ExpiresMS)
	if !found || cat.FetchedMS == 0 {
		return nil, nil
	}
	f := &a.prices
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.version != out.FetchedMS {
		full, _, err := tx.PriceCatalog(id, true)
		if err != nil {
			return nil, err
		}
		catalog, err := parsePriceCatalog([]byte(full.Payload))
		if err != nil {
			return nil, err
		}
		f.version, f.catalog = out.FetchedMS, catalog
	}
	return f.catalog, nil
}
