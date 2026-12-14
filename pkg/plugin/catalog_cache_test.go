package plugin

import (
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// fakeClock is the clock of a model endpoint, which only the test moves.
type fakeClock struct {
	mu sync.Mutex
	at time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.at = c.at.Add(d)
}

// withClock gives the endpoint of the provider a fake clock, before its first read.
func withClock(t *testing.T, app *App, provider string) (*modelEndpoint, *fakeClock) {
	t.Helper()
	endpoint := app.providers.find(provider)
	if endpoint == nil {
		t.Fatalf("provider %s is not enabled", provider)
	}
	clock := &fakeClock{at: time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)}
	endpoint.now = clock.now
	return endpoint, clock
}

// waitForRefresh waits until no read of the model list runs.
func waitForRefresh(t *testing.T, endpoint *modelEndpoint) {
	t.Helper()
	for {
		endpoint.discoveryMu.Lock()
		flight := endpoint.inflight
		endpoint.discoveryMu.Unlock()
		if flight == nil {
			return
		}
		select {
		case <-flight.done:
		case <-time.After(5 * time.Second):
			t.Fatal("the model list refresh did not end")
		}
	}
}

// waitForReaders waits until n callers wait for the read of the model list that runs.
func waitForReaders(t *testing.T, endpoint *modelEndpoint, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		endpoint.discoveryMu.Lock()
		waiting := endpoint.inflight != nil && endpoint.inflight.waiters == n
		endpoint.discoveryMu.Unlock()
		if waiting {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d callers did not wait for the read", n)
		}
		runtime.Gosched()
	}
}

func listedIDs(t *testing.T, app *App, provider string) []string {
	t.Helper()
	code, body := call(t, app, http.MethodGet, "v1/models?provider="+provider, nil)
	var list contract.ModelList
	if code != http.StatusOK || json.Unmarshal(body, &list) != nil {
		t.Fatalf("invalid model list: %d %s", code, body)
	}
	ids := make([]string, 0, len(list.Items))
	for _, model := range list.Items {
		ids = append(ids, model.ID)
	}
	return ids
}

// catalogUpstream answers each read of the model list with list, which gets the number of the read from 1, keeps the
// headers of each read and answers a chat with OK.
type catalogUpstream struct {
	server *httptest.Server
	mu     sync.Mutex
	reads  []http.Header
}

func newCatalogUpstream(t *testing.T, list func(w http.ResponseWriter, r *http.Request, read int)) *catalogUpstream {
	t.Helper()
	u := &catalogUpstream{}
	u.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/models"):
			// the clock of the endpoint is fake, so that the real Date of the server would give the list an age
			w.Header()["Date"] = nil
			u.mu.Lock()
			u.reads = append(u.reads, r.Header.Clone())
			read := len(u.reads)
			u.mu.Unlock()
			list(w, r, read)
		case strings.HasSuffix(r.URL.Path, "/chat/completions"):
			answer("OK")(w, nil)
		default:
			t.Errorf("unexpected request to %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(u.server.Close)
	return u
}

func (u *catalogUpstream) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.reads)
}

// header gives the headers of a read, counted from 1.
func (u *catalogUpstream) header(read int) http.Header {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.reads[read-1]
}

// app enables only the provider, with this server as its address and a key bound to it.
func (u *catalogUpstream) app(t *testing.T, provider, key string, settings providerSettings) *App {
	t.Helper()
	settings.Enabled = true
	if spec, _ := catalogSpec(provider); spec.baseURL != "" {
		pointProvider(t, provider, u.server.URL+"/v1")
	} else {
		settings.Endpoint = u.server.URL + "/v1"
	}
	return providersApp(t, pluginSettings{Providers: map[string]providerSettings{provider: settings}},
		map[string]string{providerCredentialField + provider: credentialFor(t, u.server.URL, key)})
}

// cachePolicy is what a test expects of the caching headers of a list: its directives and how long it stays fresh
// after its response.
type cachePolicy struct {
	noStore, noCache, mustRevalidate bool
	lifetime                         time.Duration
}

func checkPolicy(t *testing.T, policy catalogPolicy, received time.Time, want cachePolicy) {
	t.Helper()
	got := cachePolicy{noStore: policy.noStore, noCache: policy.noCache, mustRevalidate: policy.mustRevalidate}
	if !policy.noStore {
		got.lifetime = policy.staleAt().Sub(received)
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestHeaderSecondsBounds_G115(t *testing.T) {
	for text, want := range map[string]time.Duration{
		"-1": -1, "+1": -1, "0": 0,
		"2147483647":           (maxDeltaSeconds - 1) * time.Second,
		"2147483648":           maxDeltaSeconds * time.Second,
		"2147483649":           maxDeltaSeconds * time.Second,
		"9223372036854775807":  maxDeltaSeconds * time.Second,
		"9223372036854775808":  maxDeltaSeconds * time.Second,
		"18446744073709551616": maxDeltaSeconds * time.Second,
	} {
		if got := headerSeconds(text); got != want {
			t.Errorf("headerSeconds(%q) = %v, want %v", text, got, want)
		}
	}
}

func TestCatalogCachingHeaders(t *testing.T) {
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	date := now.Add(-time.Hour).Format(http.TimeFormat)
	const fallback = 42 * time.Minute
	for _, tt := range []struct {
		name   string
		header http.Header
		want   cachePolicy
		etag   string
		// how long the request took
		delay time.Duration
	}{
		{"no headers", http.Header{}, cachePolicy{lifetime: fallback}, "", 0},
		{"max-age", http.Header{"Cache-Control": {"public, max-age=600"}}, cachePolicy{lifetime: 10 * time.Minute}, "", 0},
		{"max-age less the age", http.Header{"Cache-Control": {"max-age=600"}, "Age": {"120"}}, cachePolicy{lifetime: 8 * time.Minute}, "", 0},
		{"the age taken before the bound", http.Header{"Cache-Control": {"max-age=172800"}, "Age": {"86400"}}, cachePolicy{lifetime: 24 * time.Hour}, "", 0},
		{"an age above max-age", http.Header{"Cache-Control": {"max-age=60"}, "Age": {"600"}}, cachePolicy{lifetime: minCatalogTTL}, "", 0},
		{"a quoted max-age", http.Header{"Cache-Control": {`max-age="600"`}}, cachePolicy{lifetime: 10 * time.Minute}, "", 0},
		{"max-age below the bound", http.Header{"Cache-Control": {"max-age=5"}}, cachePolicy{lifetime: minCatalogTTL}, "", 0},
		{"max-age above the bound", http.Header{"Cache-Control": {"max-age=31536000"}}, cachePolicy{lifetime: maxCatalogTTL}, "", 0},
		{"a max-age that overflows", http.Header{"Cache-Control": {"max-age=99999999999999999999999"}}, cachePolicy{lifetime: maxCatalogTTL}, "", 0},
		{"an age that overflows", http.Header{"Cache-Control": {"max-age=600"}, "Age": {"99999999999999999999999"}}, cachePolicy{lifetime: minCatalogTTL}, "", 0},
		{"an invalid max-age", http.Header{"Cache-Control": {"max-age=soon"}}, cachePolicy{lifetime: minCatalogTTL}, "", 0},
		{"no-store", http.Header{"Cache-Control": {"no-store, max-age=600"}, "Etag": {`"v1"`}}, cachePolicy{noStore: true}, "", 0},
		{"no-cache", http.Header{"Cache-Control": {"no-cache, max-age=600"}, "Etag": {`"v1"`}}, cachePolicy{noCache: true}, `"v1"`, 0},
		{"no-cache of a field", http.Header{"Cache-Control": {`no-cache="Set-Cookie", max-age=600`}}, cachePolicy{lifetime: 10 * time.Minute}, "", 0},
		{"must-revalidate", http.Header{"Cache-Control": {"max-age=30, must-revalidate"}}, cachePolicy{mustRevalidate: true, lifetime: 30 * time.Second}, "", 0},
		{"must-revalidate at once", http.Header{"Cache-Control": {"max-age=0, must-revalidate"}}, cachePolicy{mustRevalidate: true}, "", 0},
		// the response is an hour old by its Date, so that max-age has passed long ago
		{"an old Date with must-revalidate", http.Header{"Date": {date}, "Cache-Control": {"max-age=60, must-revalidate"}}, cachePolicy{mustRevalidate: true}, "", 0},
		{"an old Date", http.Header{"Date": {date}, "Cache-Control": {"max-age=7200"}}, cachePolicy{lifetime: time.Hour}, "", 0},
		{"a Date ahead of the clock", http.Header{"Date": {now.Add(time.Hour).Format(http.TimeFormat)}, "Cache-Control": {"max-age=600"}}, cachePolicy{lifetime: 10 * time.Minute}, "", 0},
		{"the response delay", http.Header{"Cache-Control": {"max-age=60, must-revalidate"}}, cachePolicy{mustRevalidate: true, lifetime: 45 * time.Second}, "", 15 * time.Second},
		{"Age with the response delay", http.Header{"Cache-Control": {"max-age=600"}, "Age": {"120"}}, cachePolicy{lifetime: 7 * time.Minute}, "", time.Minute},
		{"Expires after an old Date", http.Header{"Date": {date}, "Expires": {now.Add(time.Hour).Format(http.TimeFormat)}}, cachePolicy{lifetime: time.Hour}, "", 0},
		{"Expires with an Age below the apparent age", http.Header{"Date": {date}, "Expires": {now.Add(time.Hour).Format(http.TimeFormat)}, "Age": {"1800"}}, cachePolicy{lifetime: time.Hour}, "", 0},
		{"Expires with an Age above the apparent age", http.Header{"Date": {date}, "Expires": {now.Add(3 * time.Hour).Format(http.TimeFormat)}, "Age": {"7200"}}, cachePolicy{lifetime: 2 * time.Hour}, "", 0},
		{"Expires without Date", http.Header{"Expires": {now.Add(3 * time.Hour).Format(http.TimeFormat)}}, cachePolicy{lifetime: 3 * time.Hour}, "", 0},
		{"Expires in the year 1 with an Age", http.Header{"Expires": {"Mon, 01 Jan 0001 00:00:00 GMT"}, "Age": {"60"}, "Cache-Control": {"must-revalidate"}}, cachePolicy{mustRevalidate: true}, "", 0},
		{"a Date in the year 1", http.Header{"Date": {"Mon, 01 Jan 0001 00:00:00 GMT"}, "Cache-Control": {"max-age=600, must-revalidate"}}, cachePolicy{mustRevalidate: true}, "", 0},
		{"an invalid Expires", http.Header{"Expires": {"0"}}, cachePolicy{lifetime: minCatalogTTL}, "", 0},
		{"max-age before Expires", http.Header{"Cache-Control": {"max-age=300"}, "Expires": {"0"}}, cachePolicy{lifetime: 5 * time.Minute}, "", 0},
		{"a weak ETag", http.Header{"Etag": {`W/"v1"`}}, cachePolicy{lifetime: fallback}, `W/"v1"`, 0},
		{"an ETag without quotes", http.Header{"Etag": {"v1"}}, cachePolicy{lifetime: fallback}, "", 0},
		{"an ETag with a space", http.Header{"Etag": {`"v 1"`}}, cachePolicy{lifetime: fallback}, "", 0},
		{"a long ETag", http.Header{"Etag": {`"` + strings.Repeat("a", maxValidatorLength) + `"`}}, cachePolicy{lifetime: fallback}, "", 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			policy := readCatalogPolicy(tt.header, now.Add(-tt.delay), now, fallback)
			if got := policy.validators().etag; got != tt.etag {
				t.Fatalf("got ETag %q, want %q", got, tt.etag)
			}
			checkPolicy(t, policy, now, tt.want)
		})
	}
	modified := now.Format(http.TimeFormat)
	if got := readCatalogPolicy(http.Header{"Last-Modified": {modified}}, now, now, fallback).validators().lastModified; got != modified {
		t.Fatalf("a valid Last-Modified was dropped: %q", got)
	}
	if got := readCatalogPolicy(http.Header{"Last-Modified": {"yesterday"}}, now, now, fallback).validators().lastModified; got != "" {
		t.Fatalf("an invalid Last-Modified was kept: %q", got)
	}
}

func TestA304UpdatesTheKeptCachingHeaders(t *testing.T) {
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	const fallback = time.Hour
	kept := readCatalogPolicy(http.Header{"Cache-Control": {"max-age=600"}, "Etag": {`"v1"`}}, now.Add(-time.Hour), now.Add(-time.Hour), fallback)
	for _, tt := range []struct {
		name     string
		response http.Header
		want     cachePolicy
		etag     string
		delay    time.Duration
	}{
		{"a bare 304 keeps the policy", http.Header{}, cachePolicy{lifetime: 10 * time.Minute}, `"v1"`, 0},
		{"the age of the 304", http.Header{"Age": {"60"}}, cachePolicy{lifetime: 9 * time.Minute}, `"v1"`, 0},
		{"the Date of the 304", http.Header{"Date": {now.Add(-2 * time.Minute).Format(http.TimeFormat)}}, cachePolicy{lifetime: 8 * time.Minute}, `"v1"`, 0},
		{"the delay of the 304", http.Header{}, cachePolicy{lifetime: 7 * time.Minute}, `"v1"`, 3 * time.Minute},
		{"a changed ETag", http.Header{"Etag": {`"v2"`}}, cachePolicy{lifetime: 10 * time.Minute}, `"v2"`, 0},
		{"new directives", http.Header{"Cache-Control": {"no-cache"}}, cachePolicy{noCache: true}, `"v1"`, 0},
		{"no-store", http.Header{"Cache-Control": {"no-store"}}, cachePolicy{noStore: true}, "", 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			policy := kept.revalidated(tt.response, now.Add(-tt.delay), now, fallback)
			if got := policy.validators().etag; got != tt.etag {
				t.Fatalf("got ETag %q, want %q", got, tt.etag)
			}
			checkPolicy(t, policy, now, tt.want)
		})
	}
	first := readCatalogPolicy(http.Header{"Cache-Control": {"max-age=600"}, "Etag": {`"v1"`}}, now, now, fallback)
	pages := first.and(readCatalogPolicy(http.Header{"Cache-Control": {"max-age=120, must-revalidate"}}, now, now, fallback))
	if pages.validators() != (catalogValidators{}) || !pages.mustRevalidate || !pages.staleAt().Equal(now.Add(2*time.Minute)) {
		t.Fatalf("the pages of a list did not take the strictest policy: %+v", pages)
	}
	// the bound of a list that can be used stale does not lengthen the short lifetime of a page that cannot
	short := readCatalogPolicy(http.Header{"Cache-Control": {"max-age=5"}}, now, now, fallback).
		and(readCatalogPolicy(http.Header{"Cache-Control": {"max-age=600, must-revalidate"}}, now, now, fallback))
	if !short.staleAt().Equal(now.Add(5 * time.Second)) {
		t.Fatalf("a must-revalidate list of several pages took the lower bound: stale at %s", short.staleAt())
	}
	// the lower bound counts from the first page, not from a later one
	late := readCatalogPolicy(http.Header{"Cache-Control": {"max-age=5"}}, now, now, fallback).
		and(readCatalogPolicy(http.Header{"Cache-Control": {"max-age=600"}}, now.Add(30*time.Second), now.Add(30*time.Second), fallback))
	if !late.staleAt().Equal(now.Add(minCatalogTTL)) {
		t.Fatalf("the lower bound of a list of several pages counted from its last page: stale at %s", late.staleAt())
	}
}

func TestModelListLifetimeFollowsMaxAgeAndTheProviderDefault(t *testing.T) {
	for _, tt := range []struct {
		name, provider, cacheControl string
		fresh, stale                 time.Duration
	}{
		{"a remote provider without headers", "openrouter", "", 59 * time.Minute, 61 * time.Minute},
		{"a local server without headers", "custom", "", 59 * time.Second, 61 * time.Second},
		{"max-age", "custom", "max-age=600", 9 * time.Minute, 11 * time.Minute},
		{"max-age below the bound", "openrouter", "max-age=5", 59 * time.Second, 61 * time.Second},
		{"max-age above the bound", "custom", "max-age=31536000", 23 * time.Hour, 25 * time.Hour},
	} {
		t.Run(tt.name, func(t *testing.T) {
			upstream := newCatalogUpstream(t, func(w http.ResponseWriter, _ *http.Request, _ int) {
				if tt.cacheControl != "" {
					w.Header().Set("Cache-Control", tt.cacheControl)
				}
				io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
			})
			app := upstream.app(t, tt.provider, providerKey, providerSettings{})
			endpoint, clock := withClock(t, app, tt.provider)
			listedIDs(t, app, tt.provider)
			clock.advance(tt.fresh)
			listedIDs(t, app, tt.provider)
			waitForRefresh(t, endpoint)
			if upstream.count() != 1 {
				t.Fatal("a fresh list was read again")
			}
			clock.advance(tt.stale - tt.fresh)
			if ids := listedIDs(t, app, tt.provider); !slices.Equal(ids, []string{"model-a"}) {
				t.Fatalf("the stale list was not served: %v", ids)
			}
			waitForRefresh(t, endpoint)
			if upstream.count() != 2 {
				t.Fatal("a stale list was not refreshed")
			}
		})
	}
}

// discoverAsync reads the models of an endpoint in another goroutine.
func discoverAsync(t *testing.T, endpoint *modelEndpoint) <-chan discoveryResult {
	t.Helper()
	result := make(chan discoveryResult, 1)
	go func() {
		models, problem := endpoint.discover(t.Context())
		result <- discoveryResult{models: models, problem: problem}
	}()
	return result
}

func modelIDs(models []contract.Model) []string {
	ids := make([]string, 0, len(models))
	for _, model := range models {
		ids = append(ids, model.ID)
	}
	return ids
}

func TestNoStoreModelListGoesToTheReadersOfItsReadOnly(t *testing.T) {
	arrived, release := make(chan struct{}), make(chan struct{})
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
		if read == 1 {
			close(arrived)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		if read == 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.Header.Get("If-None-Match") != "" {
			t.Errorf("read %d of a no-store list was conditional", read)
		}
		w.Header().Set("Cache-Control", "no-store, max-age=600")
		w.Header().Set("ETag", `"v1"`)
		fmt.Fprintf(w, `{"data":[{"id":"model-%d"}]}`, read)
	})
	app := upstream.app(t, "custom", providerKey, providerSettings{})
	endpoint, _ := withClock(t, app, "custom")
	first := discoverAsync(t, endpoint)
	<-arrived
	second := discoverAsync(t, endpoint)
	waitForReaders(t, endpoint, 2)
	close(release)
	for _, result := range []discoveryResult{<-first, <-second} {
		if result.problem != nil || !slices.Equal(modelIDs(result.models), []string{"model-1"}) {
			t.Fatalf("a reader did not get the shared read: %+v", result)
		}
	}
	endpoint.discoveryMu.Lock()
	kept := endpoint.listed || endpoint.cached.models != nil || endpoint.policy.header != nil
	endpoint.discoveryMu.Unlock()
	if kept {
		t.Fatal("a no-store list was kept")
	}
	if ids := listedIDs(t, app, "custom"); !slices.Equal(ids, []string{"model-2"}) || upstream.count() != 2 {
		t.Fatalf("a no-store list was used again: %v after %d reads", ids, upstream.count())
	}
	if models, problem := endpoint.discover(t.Context()); problem == nil || upstream.count() != 3 {
		t.Fatalf("a no-store list was used stale: %v", modelIDs(models))
	}
}

func TestNoCacheModelListIsValidatedBeforeEachUse(t *testing.T) {
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
		switch read {
		case 1:
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("ETag", `"v1"`)
			io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
		case 2:
			if r.Header.Get("If-None-Match") != `"v1"` {
				t.Errorf("read %d was not conditional", read)
			}
			// a 304 without caching headers keeps no-cache
			w.WriteHeader(http.StatusNotModified)
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	})
	app := upstream.app(t, "openrouter", providerKey, providerSettings{})
	endpoint, _ := withClock(t, app, "openrouter")
	listedIDs(t, app, "openrouter")
	if ids := listedIDs(t, app, "openrouter"); !slices.Equal(ids, []string{"model-a"}) || upstream.count() != 2 {
		t.Fatalf("a no-cache list was used without validation: %v after %d reads", ids, upstream.count())
	}
	if models, problem := endpoint.discover(t.Context()); problem == nil || upstream.count() != 3 {
		t.Fatalf("a no-cache list was used after its validation failed: %v", modelIDs(models))
	}
}

func TestMustRevalidateModelListIsNotUsedStale(t *testing.T) {
	for _, tt := range []struct {
		name, cacheControl string
		fresh              time.Duration
	}{
		{"after max-age", "max-age=60, must-revalidate", 61 * time.Second},
		{"with max-age=0, which the shortest lifetime does not lengthen", "max-age=0, must-revalidate", 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			upstream := newCatalogUpstream(t, func(w http.ResponseWriter, _ *http.Request, read int) {
				if read > 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Cache-Control", tt.cacheControl)
				io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
			})
			app := upstream.app(t, "openrouter", providerKey, providerSettings{})
			endpoint, clock := withClock(t, app, "openrouter")
			listedIDs(t, app, "openrouter")
			clock.advance(tt.fresh)
			if models, problem := endpoint.discover(t.Context()); problem == nil || upstream.count() != 2 {
				t.Fatalf("a stale must-revalidate list was used: %v after %d reads", modelIDs(models), upstream.count())
			}
		})
	}
}

func TestRevalidationFollowsTheHeadersOfEach304(t *testing.T) {
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
		want := map[int]string{2: `"v1"`, 3: `"v1"`, 4: `"v2"`, 5: ""}[read]
		if got := r.Header.Get("If-None-Match"); got != want {
			t.Errorf("read %d sent the validator %q, want %q", read, got, want)
		}
		switch read {
		case 1:
			w.Header().Set("Cache-Control", "max-age=120")
			w.Header().Set("ETag", `"v1"`)
			io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
		case 2:
			// a bare 304 keeps max-age=120 and not the default of the provider
			w.WriteHeader(http.StatusNotModified)
		case 3:
			w.Header().Set("ETag", `"v2"`)
			w.WriteHeader(http.StatusNotModified)
		case 4:
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusNotModified)
		default:
			w.Header().Set("Cache-Control", "max-age=120")
			io.WriteString(w, `{"data":[{"id":"model-b"}]}`)
		}
	})
	app := upstream.app(t, "openrouter", providerKey, providerSettings{})
	endpoint, clock := withClock(t, app, "openrouter")
	read := func(after time.Duration, reads int) {
		t.Helper()
		clock.advance(after)
		listedIDs(t, app, "openrouter")
		waitForRefresh(t, endpoint)
		if upstream.count() != reads {
			t.Fatalf("%d reads after %s, want %d", upstream.count(), after, reads)
		}
	}
	read(0, 1)
	read(121*time.Second, 2)
	read(119*time.Second, 2)
	read(2*time.Second, 3)
	// the third request sends the ETag of the 304, and its no-store drops the list
	read(121*time.Second, 4)
	if ids := listedIDs(t, app, "openrouter"); !slices.Equal(ids, []string{"model-b"}) || upstream.count() != 5 {
		t.Fatalf("a list that a 304 made no-store was used: %v", ids)
	}
}

func TestMultiPageModelListTakesTheStrictestPage(t *testing.T) {
	for _, tt := range []struct {
		name, secondPage string
		fresh            time.Duration
	}{
		{"the shortest lifetime", "max-age=120", 119 * time.Second},
		{"the strictest directive", "no-cache", 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
				if r.Header.Get("If-None-Match") != "" {
					t.Errorf("read %d of a list of several pages sent a validator", read)
				}
				if r.URL.Query().Get("after_id") == "" {
					w.Header().Set("Cache-Control", "max-age=600")
					w.Header().Set("ETag", `"page-1"`)
					io.WriteString(w, `{"data":[{"id":"model-a"}],"has_more":true,"last_id":"model-a"}`)
					return
				}
				w.Header().Set("Cache-Control", tt.secondPage)
				io.WriteString(w, `{"data":[{"id":"model-b"}],"has_more":false,"last_id":"model-b"}`)
			})
			app := upstream.app(t, "anthropic", providerKey, providerSettings{})
			endpoint, clock := withClock(t, app, "anthropic")
			listedIDs(t, app, "anthropic")
			clock.advance(tt.fresh)
			listedIDs(t, app, "anthropic")
			waitForRefresh(t, endpoint)
			want := 2
			if tt.fresh == 0 {
				want = 4
			}
			if upstream.count() != want {
				t.Fatalf("%d reads, want %d", upstream.count(), want)
			}
			clock.advance(2 * time.Second)
			listedIDs(t, app, "anthropic")
			waitForRefresh(t, endpoint)
			if upstream.count() != want+2 {
				t.Fatalf("a stale list of several pages was not read again: %d reads", upstream.count())
			}
		})
	}
}

// The expiry of a list of several pages counts from the response of each page, so that a page that expires while the
// others load leaves the list stale when it is published.
func TestModelListExpiresFromItsResponsesAndNotFromItsPublication(t *testing.T) {
	var clock *fakeClock
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, _ int) {
		if r.URL.Query().Get("after_id") == "" {
			w.Header().Set("Cache-Control", "max-age=1, must-revalidate")
			io.WriteString(w, `{"data":[{"id":"model-a"}],"has_more":true,"last_id":"model-a"}`)
			return
		}
		clock.advance(2 * time.Second)
		io.WriteString(w, `{"data":[{"id":"model-b"}],"has_more":false,"last_id":"model-b"}`)
	})
	app := upstream.app(t, "anthropic", providerKey, providerSettings{})
	_, clock = withClock(t, app, "anthropic")
	for range 2 {
		if ids := listedIDs(t, app, "anthropic"); !slices.Equal(ids, []string{"model-a", "model-b"}) {
			t.Fatalf("got %v", ids)
		}
	}
	if upstream.count() != 4 {
		t.Fatalf("%d pages read, want 4: the list was fresh after its first page expired", upstream.count())
	}
}

// The age of a list counts the time that its read took and the Date of the provider, also for a 304.
func TestModelListAgeCountsTheDelayAndTheDateOfTheProvider(t *testing.T) {
	for _, tt := range []struct {
		name string
		// how the provider answers the first read and the second, a 304
		first, second func(w http.ResponseWriter, clock *fakeClock)
	}{
		{"the response delay", func(w http.ResponseWriter, clock *fakeClock) {
			clock.advance(2 * time.Second)
			w.Header().Set("Cache-Control", "max-age=1, must-revalidate")
		}, nil},
		{"a Date an hour old", func(w http.ResponseWriter, clock *fakeClock) {
			w.Header().Set("Date", clock.now().Add(-time.Hour).Format(http.TimeFormat))
			w.Header().Set("Cache-Control", "max-age=60, must-revalidate")
		}, nil},
		{"a 304 with a Date an hour old", func(w http.ResponseWriter, _ *fakeClock) {
			w.Header().Set("Cache-Control", "max-age=60, must-revalidate")
		}, func(w http.ResponseWriter, clock *fakeClock) {
			w.Header().Set("Date", clock.now().Add(-time.Hour).Format(http.TimeFormat))
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var clock *fakeClock
			upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
				if read > 1 && tt.second != nil {
					tt.second(w, clock)
					w.WriteHeader(http.StatusNotModified)
					return
				}
				tt.first(w, clock)
				w.Header().Set("ETag", `"v1"`)
				io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
			})
			app := upstream.app(t, "openrouter", providerKey, providerSettings{})
			_, clock = withClock(t, app, "openrouter")
			reads := 2
			if tt.second != nil {
				// the first read is fresh for a minute, and the 304 after it is stale at once
				listedIDs(t, app, "openrouter")
				clock.advance(61 * time.Second)
				reads = 3
			}
			for range 2 {
				if ids := listedIDs(t, app, "openrouter"); !slices.Equal(ids, []string{"model-a"}) {
					t.Fatalf("got %v", ids)
				}
			}
			if upstream.count() != reads {
				t.Fatalf("%d reads, want %d: a list past its max-age was used", upstream.count(), reads)
			}
		})
	}
}

func TestModelListIsRevalidatedWithItsValidators(t *testing.T) {
	const modified = "Wed, 09 Dec 2026 10:00:00 GMT"
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
		if read > 1 {
			if r.Header.Get("If-None-Match") != `"v1"` || r.Header.Get("If-Modified-Since") != modified {
				t.Errorf("read %d was not conditional", read)
			}
			w.Header().Set("Cache-Control", "max-age=7200")
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Cache-Control", "max-age=60")
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Last-Modified", modified)
		io.WriteString(w, `{"data":[{"id":"model-a"},{"id":"model-b"}]}`)
	})
	warnings := captureWarnings(t)
	app := upstream.app(t, "custom", providerKey, providerSettings{})
	endpoint, clock := withClock(t, app, "custom")
	listedIDs(t, app, "custom")
	clock.advance(61 * time.Second)
	listedIDs(t, app, "custom")
	waitForRefresh(t, endpoint)
	// the 304 renews the list for its own max-age
	clock.advance(time.Hour)
	ids := listedIDs(t, app, "custom")
	waitForRefresh(t, endpoint)
	if upstream.count() != 2 || !slices.Equal(ids, []string{"model-a", "model-b"}) || len(warnings.messages) != 0 {
		t.Fatalf("a 304 did not renew the list: %d reads, %v, %v", upstream.count(), ids, warnings.messages)
	}
}

func TestFailedRefreshKeepsTheLastListAndRunsOnceAtATime(t *testing.T) {
	release := make(chan struct{})
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
		switch read {
		case 1:
			io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
			return
		case 2:
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	warnings := captureWarnings(t)
	app := upstream.app(t, "custom", providerKey, providerSettings{})
	endpoint, clock := withClock(t, app, "custom")
	listedIDs(t, app, "custom")
	clock.advance(localCatalogTTL + time.Second)
	for range 5 {
		if ids := listedIDs(t, app, "custom"); !slices.Equal(ids, []string{"model-a"}) {
			t.Fatalf("a stale list was not served at once: %v", ids)
		}
	}
	endpoint.discoveryMu.Lock()
	refreshing := endpoint.inflight != nil
	endpoint.discoveryMu.Unlock()
	if !refreshing {
		t.Fatal("the stale list waited for its refresh")
	}
	close(release)
	waitForRefresh(t, endpoint)
	if upstream.count() != 2 {
		t.Fatalf("%d reads instead of one refresh at a time", upstream.count())
	}
	code, body := call(t, app, http.MethodGet, "v1/status", nil)
	var status contract.Status
	if code != http.StatusOK || json.Unmarshal(body, &status) != nil || !status.Model.Ready {
		t.Fatalf("a failed refresh dropped the last list: %s", body)
	}
	clock.advance(failedRefreshRetry - time.Second)
	listedIDs(t, app, "custom")
	waitForRefresh(t, endpoint)
	if upstream.count() != 2 {
		t.Fatal("a failed refresh was tried again at once")
	}
	clock.advance(2 * time.Second)
	if ids := listedIDs(t, app, "custom"); !slices.Equal(ids, []string{"model-a"}) {
		t.Fatalf("a second failure dropped the last list: %v", ids)
	}
	waitForRefresh(t, endpoint)
	logged := map[any]int{}
	for _, message := range warnings.messages {
		logged[message[0]]++
	}
	if upstream.count() != 3 || logged["Model list refresh failed, the last list stays in use"] != 1 || logged["Model provider request failed"] != 1 {
		t.Fatalf("%d reads and the warnings %v, want 3 reads and one of each", upstream.count(), logged)
	}
}

func TestReloadReadsTheModelListPastTheCache(t *testing.T) {
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, _ *http.Request, read int) {
		fmt.Fprintf(w, `{"data":[{"id":"model-%d"}]}`, read)
	})
	app := upstream.app(t, "openrouter", providerKey, providerSettings{})
	_, clock := withClock(t, app, "openrouter")
	if ids := listedIDs(t, app, "openrouter"); !slices.Equal(ids, []string{"model-1"}) {
		t.Fatalf("unexpected list %v", ids)
	}
	reload := func() {
		t.Helper()
		if code, body := call(t, app, http.MethodGet, "v1/providers?reload=true", nil); code != http.StatusOK {
			t.Fatalf("reload failed: %s", body)
		}
	}
	clock.advance(time.Second)
	reload()
	if upstream.count() != 1 {
		t.Fatal("a reload right after a read reached the provider")
	}
	clock.advance(catalogReloadFloor)
	reload()
	if upstream.count() != 2 {
		t.Fatal("a reload did not read the list past the cache")
	}
	if ids := listedIDs(t, app, "openrouter"); !slices.Equal(ids, []string{"model-2"}) {
		t.Fatalf("the reloaded list was not kept: %v", ids)
	}
	if code, _ := call(t, app, http.MethodGet, "v1/providers", nil); code != http.StatusOK || upstream.count() != 2 {
		t.Fatal("the providers without a reload read the list again")
	}
}

func TestModelListCacheDoesNotCrossCredentials(t *testing.T) {
	const otherKey = "other-fixture-key-Hk3Lq9Zx7Wm2"
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, _ int) {
		model := "model-of-the-saved-key"
		if r.Header.Get("Authorization") == "Bearer "+otherKey {
			model = "model-of-the-other-key"
		}
		fmt.Fprintf(w, `{"data":[{"id":%q}]}`, model)
	})
	saved := upstream.app(t, "openrouter", providerKey, providerSettings{})
	endpoint, clock := withClock(t, saved, "openrouter")
	if ids := listedIDs(t, saved, "openrouter"); !slices.Equal(ids, []string{"model-of-the-saved-key"}) {
		t.Fatalf("unexpected list %v", ids)
	}
	// settings with another key make another instance, which reads its own list
	changed := upstream.app(t, "openrouter", otherKey, providerSettings{})
	if ids := listedIDs(t, changed, "openrouter"); !slices.Equal(ids, []string{"model-of-the-other-key"}) || upstream.count() != 2 {
		t.Fatalf("the list of another key was reused: %v", ids)
	}
	// a check with a typed key reads past the cache and leaves the saved list alone
	code, checked := checkAs(t, saved, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openrouter", Key: otherKey}), upstream.server)
	if code != http.StatusOK || len(checked.Models) != 1 || checked.Models[0].ID != "model-of-the-other-key" || upstream.count() != 3 {
		t.Fatalf("the check did not read its own list: %+v", checked)
	}
	if ids := listedIDs(t, saved, "openrouter"); !slices.Equal(ids, []string{"model-of-the-saved-key"}) {
		t.Fatalf("a check with another key changed the saved list: %v", ids)
	}
	waitForRefresh(t, endpoint)
	if upstream.count() != 3 {
		t.Fatal("a check with another key refreshed the saved list")
	}
	// a check with the saved key and address makes the picker refresh the saved list
	clock.advance(time.Second)
	if code, _ := checkAs(t, saved, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openrouter"}), upstream.server); code != http.StatusOK {
		t.Fatal("the check with the saved key failed")
	}
	listedIDs(t, saved, "openrouter")
	waitForRefresh(t, endpoint)
	if upstream.count() != 5 || upstream.header(5).Get("Authorization") != "Bearer "+providerKey {
		t.Fatalf("%d reads: the saved list was not refreshed after a check with its key", upstream.count())
	}
}

// openRouterCatalog is entries of the public model list of OpenRouter, read on 2026-12-12 from
// https://openrouter.ai/api/v1/models, with the entries of extra. The real entries are a model for chat, its batch-only
// entry, the three routers, Nano Banana 3, an audio model and a model without tools.
func openRouterCatalog(t *testing.T, extra ...string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "openrouter-models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var catalog struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(data, &catalog); err != nil {
		t.Fatal(err)
	}
	for _, entry := range extra {
		catalog.Data = append(catalog.Data, json.RawMessage(entry))
	}
	return string(jsonBytes(t, catalog))
}

const (
	openRouterChat      = "openai/gpt-6.3-astra"
	openRouterBatch     = "openai/gpt-6.3-astra:batch"
	openRouterImages    = "google/gemini-nano-banana-3"
	openRouterAudio     = "openai/gpt-audio"
	openRouterWithout   = "mistralai/pixtral-large-2502"
	openRouterRouter    = "openrouter/auto"
	openRouterCode      = "openrouter/auto-code"
	openRouterRouterNew = "openrouter/auto-beta"
)

// openRouterApp enables OpenRouter with the settings, at the address of the fake provider.
func openRouterApp(t *testing.T, fake *fakeProvider, settings providerSettings) *App {
	t.Helper()
	pointProvider(t, "openrouter", fake.server.URL+"/v1")
	settings.Enabled = true
	return providersApp(t, pluginSettings{Providers: map[string]providerSettings{"openrouter": settings}},
		map[string]string{providerCredentialField + "openrouter": credentialFor(t, fake.server.URL, providerKey)})
}

func TestOpenRouterListLeavesOutModelsThatCannotWorkAsTheAssistant(t *testing.T) {
	fake := newFakeProvider(t, listOf(openRouterCatalog(t,
		`{"id":"vendor/listener","architecture":{"input_modalities":["audio"],"output_modalities":["text"]},"supported_parameters":["tools"]}`,
		`{"id":"vendor/plain"}`,
		`{"id":"vendor/text-embedding-small"}`,
		`{"id":"vendor/odd-paths","architecture":{"input_modalities":["text"],"output_modalities":["text"]},"supported_parameters":["tools"],"endpoints":["chat"]}`,
	)), answer("OK"))
	app := openRouterApp(t, fake, providerSettings{})
	// the routers can answer with an image too and stay; Nano Banana is served on /api/v1/images and goes
	if ids := listedIDs(t, app, "openrouter"); !slices.Equal(ids, []string{openRouterChat, openRouterRouter, openRouterCode,
		openRouterRouterNew, "vendor/plain", "vendor/odd-paths"}) {
		t.Fatalf("unsuitable models were offered, or suitable ones were not: %v", ids)
	}
	// a guess by the name alone hides a model from the picker, also the audio model whose metadata says that it can
	// chat, but it stays in the list for an explicit pick
	models, problem := app.providers.find("openrouter").discover(t.Context())
	if problem != nil || len(models) != 8 || models[4].ID != openRouterAudio || models[4].Chat ||
		models[6].ID != "vendor/text-embedding-small" || models[6].Chat {
		t.Fatalf("the cached list kept unsuitable models: %+v %v", models, problem)
	}
	explicitApp := app

	// a configured default that cannot work still gets the compatibility notice
	app = openRouterApp(t, fake, providerSettings{DefaultModel: openRouterWithout})
	code, body := call(t, app, http.MethodGet, "v1/status", nil)
	var status contract.Status
	if code != http.StatusOK || json.Unmarshal(body, &status) != nil || status.Model.Problem == nil || *status.Model.Problem != *errModelIncompatible {
		t.Fatalf("the incompatible default was not reported: %s", body)
	}
	if ids := listedIDs(t, app, "openrouter"); !slices.Contains(ids, openRouterWithout) {
		t.Fatalf("the incompatible default left the list: %v", ids)
	}

	// an allowlisted model stands above the media evidence, and proven incompatibility stays
	app = openRouterApp(t, fake, providerSettings{Models: []string{openRouterImages, openRouterBatch, openRouterChat}})
	code, body = call(t, app, http.MethodGet, "v1/models?provider=openrouter", nil)
	var list contract.ModelList
	if code != http.StatusOK || json.Unmarshal(body, &list) != nil || len(list.Items) != 3 ||
		list.Items[0].ID != openRouterChat || !list.Items[0].Chat || list.Items[1].ID != openRouterBatch || !list.Items[1].Incompatible ||
		list.Items[2].ID != openRouterImages || !list.Items[2].Chat {
		t.Fatalf("the allowlist was not kept: %s", body)
	}

	// a check of a model that cannot work names it and sends no chat
	code, checked := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openrouter", Model: openRouterBatch}), fake.server)
	if code != http.StatusOK || checked.ChatProblem == nil || checked.ChatProblem.Code != contract.CodeModelIncompatible || len(fake.chats) != 0 {
		t.Fatalf("the check tried a model that cannot work: %+v", checked)
	}
	if ids := modelIDs(checked.Models); !slices.Equal(ids, []string{openRouterChat, openRouterBatch, openRouterRouter, openRouterCode,
		openRouterRouterNew, openRouterImages, openRouterAudio, "vendor/plain", "vendor/text-embedding-small", "vendor/odd-paths"}) {
		t.Fatalf("the check listed %v", ids)
	}
	code, body = call(t, explicitApp, http.MethodPost, "v1/chat", []byte(`{"model":"vendor/text-embedding-small","messages":[{"role":"user","content":"test"}]}`))
	if code != http.StatusOK || !readTurn(t, body).done {
		t.Fatalf("a model without metadata was refused: %s", body)
	}
}

func TestCheckOfAModelThatTheSavedSettingsDoNotName(t *testing.T) {
	fake := newFakeProvider(t, listOf(openRouterCatalog(t)), answer("OK"))
	app := openRouterApp(t, fake, providerSettings{DefaultModel: openRouterChat})
	code, checked := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "openrouter", Model: openRouterBatch}), fake.server)
	if code != http.StatusOK || checked.TestedModel != openRouterBatch || checked.ChatProblem == nil ||
		checked.ChatProblem.Code != contract.CodeModelIncompatible || len(fake.chats) != 0 {
		t.Fatalf("the check lost the model that it tests: %+v", checked)
	}
	if i := slices.Index(modelIDs(checked.Models), openRouterBatch); i < 0 || !checked.Models[i].Incompatible {
		t.Fatalf("the check did not list the model that it tests: %v", modelIDs(checked.Models))
	}
}

func TestExcludedModelsStayOutOfDiscoveryAndChat(t *testing.T) {
	fake := newFakeProvider(t, listOf(`{"data":[{"id":"omitted"},{"id":"new-model"}]}`), answer("OK"))
	settings := providerSettings{Enabled: true, Endpoint: fake.server.URL + "/v1", DefaultModel: "new-model", ExcludedModels: []string{" omitted "}}
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"custom": settings}}, nil)
	if ids := listedIDs(t, app, "custom"); !slices.Equal(ids, []string{"new-model"}) {
		t.Fatalf("unexpected models: %v", ids)
	}
	code, body := call(t, app, http.MethodPost, "v1/chat", []byte(`{"provider":"custom","model":"omitted","messages":[{"role":"user","content":"x"}]}`))
	if _, chats := fake.seen(); code == http.StatusOK || !strings.Contains(string(body), "model_not_allowed") || len(chats) != 0 {
		t.Fatalf("excluded model reached chat: %d %s", code, body)
	}
	// A draft can re-allow a previously excluded model. The saved picker still excludes it.
	request := contract.ProviderTestRequest{Provider: "custom", Model: "omitted"}
	code, checked := checkAs(t, app, "Admin", checkBody(t, request), fake.server)
	if code != http.StatusOK || checked.ChatProblem != nil || checked.TestedModel != "omitted" || !slices.Equal(listedIDs(t, app, "custom"), []string{"new-model"}) {
		t.Fatalf("unexpected draft check: %+v", checked)
	}
	endpoint := modelEndpoint{spec: app.providers.find("custom").spec, defaultModel: "omitted", excluded: map[string]bool{"omitted": true}}
	if got := endpoint.failedDiscovery(errUpstreamMissing); len(got.models) != 0 {
		t.Fatal("fallback exposed an excluded default")
	}
}

func TestCheckNamesTheIncompatibleModelsOfAnUnsavedAllowlist(t *testing.T) {
	fake := newFakeProvider(t, listOf(openRouterCatalog(t)), answer("OK"))
	app := openRouterApp(t, fake, providerSettings{DefaultModel: openRouterChat})
	request := contract.ProviderTestRequest{Provider: "openrouter", Model: openRouterImages, Models: []string{openRouterRouter, openRouterBatch, openRouterImages, openRouterWithout}}
	code, checked := checkAs(t, app, "Admin", checkBody(t, request), fake.server)
	if code != http.StatusOK || checked.ChatProblem != nil || checked.TestedModel != openRouterImages ||
		!slices.Equal(checked.IncompatibleModels, []string{openRouterBatch, openRouterWithout}) {
		t.Fatalf("the check did not name the incompatible models of the allowlist: %+v", checked)
	}
	for _, id := range request.Models {
		i := slices.Index(modelIDs(checked.Models), id)
		if i < 0 || checked.Models[i].Incompatible != slices.Contains(checked.IncompatibleModels, id) {
			t.Fatalf("missing or misclassified draft model %q: %+v", id, checked.Models)
		}
	}
}

func TestOnlyUnsuitableModelsMeanNoCompatibleModels(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "openrouter-models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var catalog struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(data, &catalog); err != nil {
		t.Fatal(err)
	}
	catalog.Data = slices.DeleteFunc(catalog.Data, func(entry map[string]any) bool {
		return entry["id"] != openRouterBatch && entry["id"] != openRouterImages && entry["id"] != openRouterWithout
	})
	fake := newFakeProvider(t, listOf(string(jsonBytes(t, catalog))), answer("OK"))
	app := openRouterApp(t, fake, providerSettings{})
	code, body := call(t, app, http.MethodGet, "v1/status", nil)
	var status contract.Status
	if code != http.StatusOK || json.Unmarshal(body, &status) != nil || status.Model.Problem == nil || *status.Model.Problem != *errNoCompatibleModels {
		t.Fatalf("a list of only unsuitable models was not reported as such: %s", body)
	}
	if ids := listedIDs(t, app, "openrouter"); len(ids) != 0 {
		t.Fatalf("unsuitable models were offered: %v", ids)
	}
}

func TestCheckDuringAReadLeavesTheListStale(t *testing.T) {
	arrived, release := make(chan struct{}), make(chan struct{})
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
		if read == 2 {
			close(arrived)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
	})
	app := upstream.app(t, "custom", providerKey, providerSettings{})
	endpoint, clock := withClock(t, app, "custom")
	listedIDs(t, app, "custom")
	clock.advance(localCatalogTTL + time.Second)
	listedIDs(t, app, "custom")
	<-arrived
	if code, _ := checkAs(t, app, "Admin", checkBody(t, contract.ProviderTestRequest{Provider: "custom"}), upstream.server); code != http.StatusOK || upstream.count() != 3 {
		t.Fatal("the check failed")
	}
	close(release)
	waitForRefresh(t, endpoint)
	listedIDs(t, app, "custom")
	waitForRefresh(t, endpoint)
	if upstream.count() != 4 {
		t.Fatalf("%d reads: a read that the check overlapped was kept as fresh", upstream.count())
	}
}

func TestDisposalStopsABlockedRefresh(t *testing.T) {
	arrived, stopped := make(chan struct{}), make(chan struct{})
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	upstream := newCatalogUpstream(t, func(w http.ResponseWriter, r *http.Request, read int) {
		if read == 2 {
			close(arrived)
			select {
			case <-r.Context().Done():
				close(stopped)
			case <-release:
			}
			return
		}
		io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
	})
	app := upstream.app(t, "custom", providerKey, providerSettings{})
	endpoint, clock := withClock(t, app, "custom")
	listedIDs(t, app, "custom")
	clock.advance(localCatalogTTL + time.Second)
	listedIDs(t, app, "custom")
	<-arrived
	endpoint.discoveryMu.Lock()
	flight := endpoint.inflight
	endpoint.discoveryMu.Unlock()
	app.providers.dispose()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("disposal did not stop the refresh")
	}
	<-flight.done
	endpoint.discoveryMu.Lock()
	defer endpoint.discoveryMu.Unlock()
	if endpoint.inflight != nil || flight.problem == nil || !slices.Equal(modelIDs(endpoint.cached.models), []string{"model-a"}) {
		t.Fatalf("a refresh after disposal changed the endpoint: %+v", endpoint.cached)
	}
}

func TestCheckMakesOnlyTheMatchingSavedListStale(t *testing.T) {
	const otherKey = "other-fixture-key-Hk3Lq9Zx7Wm2"
	trustFixture := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(trustFixture.Close)
	caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: trustFixture.Certificate().Raw}))
	for _, tt := range []struct {
		name  string
		check func(server string) contract.ProviderTestRequest
		stale bool
	}{
		{"the saved settings", func(string) contract.ProviderTestRequest { return contract.ProviderTestRequest{} }, true},
		{"a typed key that is the saved one", func(string) contract.ProviderTestRequest { return contract.ProviderTestRequest{Key: providerKey} }, true},
		{"another key", func(string) contract.ProviderTestRequest { return contract.ProviderTestRequest{Key: otherKey} }, false},
		{"another address", func(server string) contract.ProviderTestRequest {
			return contract.ProviderTestRequest{Endpoint: text(server + "/other/v1")}
		}, false},
		{"another CA certificate", func(string) contract.ProviderTestRequest { return contract.ProviderTestRequest{CAPEM: &caPEM} }, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			upstream := newCatalogUpstream(t, func(w http.ResponseWriter, _ *http.Request, _ int) {
				io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
			})
			app := upstream.app(t, "custom", providerKey, providerSettings{})
			endpoint, clock := withClock(t, app, "custom")
			listedIDs(t, app, "custom")
			clock.advance(time.Second)
			request := tt.check(upstream.server.URL)
			request.Provider = "custom"
			if code, checked := checkAs(t, app, "Admin", checkBody(t, request), upstream.server); code != http.StatusOK || checked.ModelsProblem != nil {
				t.Fatalf("the check failed: %+v", checked)
			}
			listedIDs(t, app, "custom")
			waitForRefresh(t, endpoint)
			want := 2
			if tt.stale {
				want = 3
			}
			if upstream.count() != want {
				t.Fatalf("%d reads, want %d", upstream.count(), want)
			}
		})
	}
}

func TestOllamaDetailsAreAskedAgainWhileTheListIsFresh(t *testing.T) {
	var shows atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
		case "/api/show":
			if shows.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			io.WriteString(w, `{"capabilities":["completion","tools"]}`)
		default:
			t.Errorf("unexpected path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	pointProvider(t, "ollama-cloud", server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{"ollama-cloud": {Enabled: true}}},
		map[string]string{providerCredentialField + "ollama-cloud": credentialFor(t, server.URL, providerKey)})
	endpoint, clock := withClock(t, app, "ollama-cloud")
	tools := func() *bool {
		t.Helper()
		models, problem := endpoint.discover(t.Context())
		if problem != nil || len(models) != 1 {
			t.Fatalf("unexpected list %+v %v", models, problem)
		}
		return models[0].Tools
	}
	if tools() != nil || shows.Load() != 1 {
		t.Fatal("failed details were not left unknown")
	}
	clock.advance(ollamaDetailsFailedTTL - time.Second)
	if tools() != nil || shows.Load() != 1 {
		t.Fatal("failed details were asked again before their failure expired")
	}
	clock.advance(2 * time.Second)
	if known := tools(); known == nil || !*known || shows.Load() != 2 {
		t.Fatal("unknown details waited for the next read of the list")
	}
}

func TestReloadFloorHoldsWhileTheProviderFails(t *testing.T) {
	for _, listed := range []bool{false, true} {
		t.Run(fmt.Sprintf("with a list %t", listed), func(t *testing.T) {
			upstream := newCatalogUpstream(t, func(w http.ResponseWriter, _ *http.Request, read int) {
				if listed && read == 1 {
					io.WriteString(w, `{"data":[{"id":"model-a"}]}`)
					return
				}
				w.WriteHeader(http.StatusServiceUnavailable)
			})
			app := upstream.app(t, "custom", providerKey, providerSettings{})
			_, clock := withClock(t, app, "custom")
			reload := func() {
				t.Helper()
				if code, body := call(t, app, http.MethodGet, "v1/providers?reload=true", nil); code != http.StatusOK {
					t.Fatalf("reload failed: %s", body)
				}
			}
			reads := 1
			if listed {
				listedIDs(t, app, "custom")
				clock.advance(localCatalogTTL + time.Second)
				reads = 2
			}
			reload()
			clock.advance(time.Second)
			reload()
			if upstream.count() != reads {
				t.Fatalf("%d reads: a reload right after a failed read reached the provider", upstream.count())
			}
		})
	}
}

func TestManyProvidersShareTheirCachedModelLists(t *testing.T) {
	providers := []string{"anthropic", "openrouter", "custom"}
	upstreams := make(map[string]*catalogUpstream)
	settings := make(map[string]providerSettings)
	secure := make(map[string]string)
	for _, id := range providers {
		upstream := newCatalogUpstream(t, func(w http.ResponseWriter, _ *http.Request, _ int) {
			// the same model under every provider
			fmt.Fprintf(w, `{"data":[{"id":"shared/model","name":"Shared Model"},{"id":%q}]}`, id+"/own")
		})
		upstreams[id] = upstream
		provider := providerSettings{Enabled: true}
		if spec, _ := catalogSpec(id); spec.baseURL != "" {
			pointProvider(t, id, upstream.server.URL+"/v1")
		} else {
			provider.Endpoint = upstream.server.URL + "/v1"
		}
		settings[id] = provider
		secure[providerCredentialField+id] = credentialFor(t, upstream.server.URL, providerKey)
	}
	app := providersApp(t, pluginSettings{Providers: settings, DefaultProvider: "custom"}, secure)
	clocks := make([]*fakeClock, 0, len(providers))
	for _, id := range providers {
		_, clock := withClock(t, app, id)
		clocks = append(clocks, clock)
	}
	for range 3 {
		for _, path := range []string{"v1/status", "v1/providers"} {
			if code, body := call(t, app, http.MethodGet, path, nil); code != http.StatusOK {
				t.Fatalf("%s failed: %s", path, body)
			}
		}
		for _, id := range providers {
			if ids := listedIDs(t, app, id); !slices.Equal(ids, []string{"shared/model", id + "/own"}) {
				t.Fatalf("unexpected list of %s: %v", id, ids)
			}
		}
	}
	for _, id := range providers {
		if upstreams[id].count() != 1 {
			t.Fatalf("%s was read %d times", id, upstreams[id].count())
		}
	}
	for _, clock := range clocks {
		clock.advance(catalogReloadFloor)
	}
	if code, body := call(t, app, http.MethodGet, "v1/providers?reload=true", nil); code != http.StatusOK {
		t.Fatalf("reload failed: %s", body)
	}
	for _, id := range providers {
		if upstreams[id].count() != 2 {
			t.Fatalf("a reload read %s %d times", id, upstreams[id].count())
		}
	}
}
