package plugin

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

// how long a model list stays fresh. A remote provider changes its list seldom, while a local Ollama or a custom server
// changes it when someone pulls a model. What the caching headers of a provider ask for is kept within the bounds.
const (
	remoteCatalogTTL = time.Hour
	localCatalogTTL  = time.Minute
	minCatalogTTL    = time.Minute
	maxCatalogTTL    = 24 * time.Hour
	// a failed refresh keeps the last list and is tried again after this
	failedRefreshRetry = time.Minute
	// a reload asked for sooner after a read gets the list of that read, so that a user cannot flood the provider
	catalogReloadFloor = 10 * time.Second
	// a longer validator is not sent back
	maxValidatorLength = 256
	// the largest delta-seconds of https://www.rfc-editor.org/rfc/rfc9111.html#section-1.2.2
	maxDeltaSeconds = 1 << 31
)

// catalogTTL is the lifetime of a model list without caching headers. A provider with a fixed URL is a remote service.
func (spec providerSpec) catalogTTL() time.Duration {
	if spec.baseURL != "" {
		return remoteCatalogTTL
	}
	return localCatalogTTL
}

// catalogRead is a read of the model list: its models, or notModified when the provider confirmed the last list, and
// what the caching headers of the list say. leftOut names the models that the list left out because they cannot work
// as the assistant, and onlyUnsuitable tells that the provider listed models and every one was left out.
type catalogRead struct {
	models         []contract.Model
	notModified    bool
	policy         catalogPolicy
	leftOut        []string
	onlyUnsuitable bool
}

// catalogValidators ask the provider whether a model list changed, for a conditional request.
type catalogValidators struct {
	etag, lastModified string
}

func (v catalogValidators) apply(header http.Header) {
	if v.etag != "" {
		header.Set("If-None-Match", v.etag)
	}
	if v.lastModified != "" {
		header.Set("If-Modified-Since", v.lastModified)
	}
}

// catalogHeaders are the response headers that say how a model list is cached. A 304 replaces those that it carries
// and keeps the others, as https://www.rfc-editor.org/rfc/rfc9111.html#section-4.3.4 says.
var catalogHeaders = []string{"Cache-Control", "Expires", "Etag", "Last-Modified"}

// catalogPolicy is what the caching headers of a model list say
// (https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2). A no-store list is given to the readers of its read and
// not kept. A no-cache list is asked for again, conditionally, before each use. A must-revalidate list is not used
// once it is stale. expires is when the headers make the list stale, before the bounds of staleAt, and received is
// when the response came, of the first page for a list of several.
type catalogPolicy struct {
	noStore, noCache, mustRevalidate bool
	expires, received                time.Time
	// header holds the caching headers of a list that can be revalidated, for the next 304. A list of several pages
	// has none, because the validators of its first page do not stand for the others
	header http.Header
}

// servesStale tells whether a stale list can be used while it is read again.
func (p catalogPolicy) servesStale() bool {
	return !p.noStore && !p.noCache && !p.mustRevalidate
}

func (p catalogPolicy) validators() catalogValidators {
	return readValidators(p.header)
}

// staleAt is when the list goes stale: at once for no-cache, and otherwise when its headers say, no later than
// maxCatalogTTL after the response and, unless it must be revalidated, no sooner than minCatalogTTL after it.
func (p catalogPolicy) staleAt() time.Time {
	lifetime := p.expires.Sub(p.received)
	switch {
	case p.noCache:
		lifetime = 0
	case p.mustRevalidate:
		lifetime = min(max(lifetime, 0), maxCatalogTTL)
	default:
		lifetime = min(max(lifetime, minCatalogTTL), maxCatalogTTL)
	}
	return p.received.Add(lifetime)
}

// revalidated is the policy after a 304 to a request sent at requested and received at received: the caching headers
// that the 304 carries replace the kept ones, and its own Age and Date give the age. A 304 without caching headers
// keeps the directives that the list had.
func (p catalogPolicy) revalidated(response http.Header, requested, received time.Time, fallback time.Duration) catalogPolicy {
	merged := p.header.Clone()
	if merged == nil {
		merged = http.Header{}
	}
	for _, name := range append([]string{"Age", "Date"}, catalogHeaders...) {
		if values := response.Values(name); len(values) > 0 {
			merged[name] = values
		}
	}
	return readCatalogPolicy(merged, requested, received, fallback)
}

// and is the policy of a list of several pages: the strictest directives and the earliest expiry of its pages, and no
// validators. The bounds of staleAt apply to the whole list, so that a page that must be revalidated keeps its short
// lifetime.
func (p catalogPolicy) and(page catalogPolicy) catalogPolicy {
	return catalogPolicy{
		noStore:        p.noStore || page.noStore,
		noCache:        p.noCache || page.noCache,
		mustRevalidate: p.mustRevalidate || page.mustRevalidate,
		expires:        minTime(p.expires, page.expires),
		received:       minTime(p.received, page.received),
	}
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

// readCatalogPolicy reads Cache-Control (no-store, no-cache, must-revalidate, max-age), Age, Expires with Date, ETag
// and Last-Modified of a response to a request sent at requested and received at received. The list expires when
// max-age, or Expires less Date, has passed since its age reached zero. Its age at received is that of
// https://www.rfc-editor.org/rfc/rfc9111.html#section-4.2.3: the larger of the apparent age, received less Date, and
// Age plus the response delay. Without max-age or Expires the list expires fallback after received, whatever the
// clock of the provider says.
func readCatalogPolicy(header http.Header, requested, received time.Time, fallback time.Duration) catalogPolicy {
	policy := catalogPolicy{received: received}
	maxAge, hasMaxAge := time.Duration(0), false
	for _, value := range header.Values("Cache-Control") {
		for directive := range strings.SplitSeq(value, ",") {
			name, argument, qualified := strings.Cut(strings.TrimSpace(directive), "=")
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "no-store":
				policy.noStore = true
			case "no-cache":
				// no-cache="field" only limits the reuse of the named fields, of which a model list uses none
				policy.noCache = policy.noCache || !qualified
			case "must-revalidate":
				policy.mustRevalidate = true
			case "max-age":
				// an invalid max-age makes the response stale
				maxAge, hasMaxAge = max(0, headerSeconds(strings.Trim(strings.TrimSpace(argument), `"`))), true
			}
		}
	}
	if policy.noStore {
		return policy
	}
	if validators := readValidators(header); validators != (catalogValidators{}) {
		policy.header = http.Header{}
		for _, name := range catalogHeaders {
			if values := header.Values(name); len(values) > 0 {
				policy.header[name] = values
			}
		}
	}
	date, err := http.ParseTime(header.Get("Date"))
	if err != nil {
		date = received
	}
	apparentAge := max(0, received.Sub(date))
	correctedAge := max(0, headerSeconds(header.Get("Age"))) + max(0, received.Sub(requested))
	age := max(apparentAge, correctedAge)
	lifetime := fallback
	switch {
	case hasMaxAge:
		lifetime = maxAge - age
	case header.Get("Expires") != "":
		// an invalid date, such as "0", means already expired
		expires, err := http.ParseTime(header.Get("Expires"))
		if err != nil {
			lifetime = -age
			break
		}
		// an Expires before Date is already stale, and so is one so far before it that the difference saturates
		lifetime = max(0, expires.Sub(date)) - age
	}
	policy.expires = received.Add(lifetime)
	return policy
}

// headerSeconds reads a number of seconds, -1 when it is not one. A larger number than maxDeltaSeconds counts as that,
// so that it cannot overflow.
func headerSeconds(text string) time.Duration {
	seconds, err := strconv.ParseUint(text, 10, 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return -1
	}
	// ParseUint returns MaxUint64 on range errors.
	if seconds > maxDeltaSeconds {
		return maxDeltaSeconds * time.Second
	}
	return time.Duration(seconds) * time.Second
}

// readValidators keeps an ETag and a Last-Modified that can be sent back as they are.
func readValidators(header http.Header) catalogValidators {
	var validators catalogValidators
	etag := header.Get("ETag")
	opaque := strings.TrimPrefix(etag, "W/")
	if len(etag) <= maxValidatorLength && len(opaque) >= 2 && strings.HasPrefix(opaque, `"`) && strings.HasSuffix(opaque, `"`) &&
		!strings.ContainsFunc(opaque[1:len(opaque)-1], func(r rune) bool { return r <= ' ' || r == '"' || r == 0x7f }) {
		validators.etag = etag
	}
	if modified := header.Get("Last-Modified"); len(modified) <= maxValidatorLength {
		if _, err := http.ParseTime(modified); err == nil {
			validators.lastModified = modified
		}
	}
	return validators
}
