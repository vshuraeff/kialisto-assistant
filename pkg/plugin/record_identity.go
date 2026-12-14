package plugin

import (
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

type recordCaller struct {
	org        int64
	sub        string
	admin      bool
	keyProblem *contract.Error
}

func (c recordCaller) privateProblem() *contract.Error {
	if c.keyProblem != nil {
		return c.keyProblem
	}
	return errIdentity
}

const signingKeyFetchTimeout = 3 * time.Second

type identityVerifier struct {
	issuer      string
	keysURL     string
	mu          sync.Mutex
	keys        jose.JSONWebKeySet
	expires     time.Time
	nextRefresh time.Time
	staleUntil  time.Time
	verified    map[string]*ecdsa.PublicKey
	fetching    chan struct{}
	failure     string
}

func trustedHTTPURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != "" &&
		u.User == nil && u.RawQuery == "" && u.Fragment == ""
}

func (v *identityVerifier) caller(r *http.Request) (recordCaller, error) {
	p := backend.PluginConfigFromContext(r.Context())
	if p.OrgID <= 0 || p.User == nil || p.User.Login == "" {
		return recordCaller{}, errIdentity
	}
	switch p.User.Role {
	case "Viewer", "Editor", "Admin", "None":
	default:
		return recordCaller{}, errIdentity
	}
	// the page names the user whose records it shows. after a sign-in as someone else in another tab, the cookie of this
	// request belongs to that other user, and nothing may be read or written for them from this page.
	org, login := headerValues(r.Header, pageOrgHeader), headerValues(r.Header, pageLoginHeader)
	if len(org) != 1 || len(login) != 1 || org[0] != strconv.FormatInt(p.OrgID, 10) {
		return recordCaller{}, errPageIdentity
	}
	if name, err := url.PathUnescape(login[0]); err != nil || name != p.User.Login {
		return recordCaller{}, errPageIdentity
	}
	c := recordCaller{org: p.OrgID, admin: p.User.Role == "Admin"}
	if tokens := headerValues(r.Header, "X-Grafana-Id"); len(tokens) == 1 {
		c.sub, c.keyProblem = v.subject(r.Context(), tokens[0], c.org, p.User.Login)
	}
	return c, nil
}

// the browser sends the login percent-encoded, because a header holds no other characters safely
const (
	pageOrgHeader   = "X-Assistant-Page-Org"
	pageLoginHeader = "X-Assistant-Page-Login"
)

func headerValues(header http.Header, name string) []string {
	var values []string
	for k, found := range header {
		if strings.EqualFold(k, name) {
			values = append(values, found...)
		}
	}
	return values
}

func (v *identityVerifier) subject(ctx context.Context, raw string, org int64, login string) (string, *contract.Error) {
	if len(raw) == 0 || len(raw) > 64<<10 || !trustedHTTPURL(v.issuer) {
		return "", nil
	}
	token, err := jwt.ParseSigned(raw, []jose.SignatureAlgorithm{jose.ES256})
	if err != nil || len(token.Headers) != 1 || token.Headers[0].KeyID == "" {
		return "", nil
	}
	typ, _ := token.Headers[0].ExtraHeaders[jose.HeaderType].(string)
	if !strings.EqualFold(typ, "jwt") {
		return "", nil
	}
	id := token.Headers[0].KeyID
	key, problem := v.key(ctx, id)
	if key == nil {
		if ctx.Err() == context.DeadlineExceeded {
			return "", errKeyFetch
		}
		return "", problem
	}
	var claims jwt.Claims
	var user struct {
		Type     string `json:"type"`
		Username string `json:"username"`
	}
	if token.Claims(key, &claims, &user) != nil || user.Type != "user" || user.Username != login ||
		!strings.HasPrefix(claims.Subject, "user:") || len(claims.Subject) <= len("user:") ||
		claims.Expiry == nil || claims.IssuedAt == nil {
		return "", nil
	}
	now := time.Now()
	expected := jwt.Expected{Issuer: v.issuer, AnyAudience: jwt.Audience{"org:" + strconv.FormatInt(org, 10)}, Time: now}
	if !now.Before(claims.Expiry.Time()) || claims.ValidateWithLeeway(expected, 0) != nil {
		return "", nil
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	current, problem := v.cachedKey(id, time.Now())
	if current == nil || !key.Equal(current) {
		return "", problem
	}
	v.verified[id] = current
	return claims.Subject, nil
}

func (v *identityVerifier) key(ctx context.Context, id string) (*ecdsa.PublicKey, *contract.Error) {
	if ctx.Err() != nil {
		return nil, nil
	}
	v.mu.Lock()
	now := time.Now()
	if key := publicKey(v.keys, id); key != nil && now.Before(v.expires) {
		v.mu.Unlock()
		return key, nil
	}
	if now.Before(v.nextRefresh) {
		key, problem := v.cachedKey(id, now)
		v.mu.Unlock()
		return key, problem
	}
	done := v.fetching
	if done == nil {
		done = make(chan struct{})
		v.fetching = done
		work, cancel := context.WithTimeout(context.WithoutCancel(ctx), signingKeyFetchTimeout)
		go func() {
			defer cancel()
			var keys jose.JSONWebKeySet
			var failure string
			defer func() {
				if recover() != nil {
					failure = "internal"
				}
				v.mu.Lock()
				defer v.mu.Unlock()
				now := time.Now()
				v.failure = failure
				if failure == "" {
					v.keys = keys
					verified := make(map[string]*ecdsa.PublicKey)
					for id, previous := range v.verified {
						if current := publicKey(keys, id); current != nil && previous.Equal(current) {
							verified[id] = current
						}
					}
					v.verified = verified
					v.expires = now.Add(5 * time.Minute)
					v.staleUntil = now.Add(time.Hour)
				} else {
					warnRecordFailure("signing_keys", failure)
					if !transientKeyFailure(failure) {
						v.keys = jose.JSONWebKeySet{}
						v.verified = nil
					}
				}
				v.fetching = nil
				v.nextRefresh = now.Add(time.Second)
				close(done)
			}()
			keys, failure = fetchSigningKeys(work, v.keysURL)
		}()
	}
	v.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, nil
	case <-done:
		v.mu.Lock()
		defer v.mu.Unlock()
		return v.cachedKey(id, time.Now())
	}
}

// called under the verifier lock after the refresh or during its cooldown.
func (v *identityVerifier) cachedKey(id string, now time.Time) (*ecdsa.PublicKey, *contract.Error) {
	if key := publicKey(v.keys, id); key != nil && now.Before(v.expires) {
		return key, nil
	}
	if v.failure != "" {
		if transientKeyFailure(v.failure) && now.Before(v.staleUntil) && v.verified[id] != nil {
			return v.verified[id], nil
		}
		return nil, errKeyFetch
	}
	return nil, nil
}

func transientKeyFailure(class string) bool {
	return class == "network" || class == "timeout" || class == "remote_unavailable"
}

func keyTransportClass(err error) string {
	var certErr *tls.CertificateVerificationError
	var networkError net.Error
	switch {
	case errors.As(err, &certErr):
		return "tls"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &networkError) && networkError.Timeout():
		return "timeout"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, syscall.ECONNREFUSED),
		errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
		return "network"
	default:
		return "transport"
	}
}

func fetchSigningKeys(ctx context.Context, raw string) (jose.JSONWebKeySet, string) {
	var keys jose.JSONWebKeySet
	if !trustedHTTPURL(raw) {
		return keys, "configuration"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return keys, "configuration"
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(req)
	if err != nil {
		return keys, keyTransportClass(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		if response.StatusCode >= 500 || response.StatusCode == 429 || response.StatusCode == 408 {
			return keys, "remote_unavailable"
		}
		return keys, "http_status"
	}
	const limit = 1 << 20
	body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return keys, keyTransportClass(err)
	}
	if len(body) > limit || json.Unmarshal(body, &keys) != nil || keys.Keys == nil {
		return keys, "invalid_response"
	}
	return keys, ""
}

func publicKey(set jose.JSONWebKeySet, id string) *ecdsa.PublicKey {
	keys := set.Key(id)
	if len(keys) != 1 || (keys[0].Use != "" && keys[0].Use != "sig") || (keys[0].Algorithm != "" && keys[0].Algorithm != "ES256") {
		return nil
	}
	key, _ := keys[0].Key.(*ecdsa.PublicKey)
	return key
}
