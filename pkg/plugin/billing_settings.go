package plugin

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

type billingOption struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Hint string `json:"partial_key_hint,omitempty"`
}
type billingOptions struct {
	Keys       []billingOption `json:"keys"`
	Workspaces []billingOption `json:"workspaces"`
	Match      string          `json:"match,omitempty"`
}

var keyHint = regexp.MustCompile(`^([a-zA-Z0-9_-]{3,24})\.\.\.([a-zA-Z0-9_-]{4,8})$`)

func (a anthropicBilling) options(ctx context.Context, modelKey string) (billingOptions, error) {
	var out billingOptions
	matches := 0
	for _, path := range []string{"api_keys", "workspaces"} {
		q := url.Values{"limit": {"1000"}}
		if path == "workspaces" {
			q.Set("include_default", "true")
		}
		for {
			var p struct {
				Data []billingOption
				More *bool  `json:"has_more"`
				Last string `json:"last_id"`
			}
			if err := a.get(ctx, path, q, &p); err != nil || p.More == nil || p.Data == nil || len(out.Keys)+len(out.Workspaces)+len(p.Data) > 10000 {
				return billingOptions{}, errBilling
			}
			for _, v := range p.Data {
				if v.ID == "" || len(v.ID) > 128 || len(v.Name) > 512 || (modelKey != "" && (strings.Contains(v.Name, modelKey) || strings.Contains(v.ID, modelKey))) {
					return billingOptions{}, errBilling
				}
				if path == "workspaces" {
					v.Hint = ""
					out.Workspaces = append(out.Workspaces, v)
					continue
				}
				hint := keyHint.FindStringSubmatch(v.Hint)
				if hint == nil {
					v.Hint = ""
				} else if strings.HasPrefix(modelKey, hint[1]) && strings.HasSuffix(modelKey, hint[2]) && len(modelKey) > len(hint[1])+len(hint[2]) {
					matches++
					out.Match = v.ID
				}
				out.Keys = append(out.Keys, v)
			}
			if !*p.More {
				break
			}
			if len(p.Data) == 0 || p.Last == "" || p.Last == q.Get("after_id") {
				return billingOptions{}, errBilling
			}
			q.Set("after_id", p.Last)
		}
	}
	if matches != 1 {
		out.Match = ""
	}
	return out, nil
}

func (a *App) registerBilling(mux *http.ServeMux, settings backend.AppInstanceSettings) {
	saved := settings.DecryptedSecureJSONData["anthropicAdminKey"]
	mux.HandleFunc("POST /v1/billing/anthropic/test", a.billingAdmin(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Key string `json:"key"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&input) != nil {
			writeError(w, &contract.Error{Code: contract.CodeInvalidRequest, Message: "Enter an Anthropic Admin API key."})
			return
		}
		key := input.Key
		if key == "" {
			key = saved
		}
		if key == "" || len(key) > 4096 {
			writeError(w, &contract.Error{Code: contract.CodeInvalidRequest, Message: "Enter an Anthropic Admin API key."})
			return
		}
		var modelKey string
		if m := a.providers.find("anthropic"); m != nil {
			modelKey = m.key
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		options, err := anthropicAdmin(key).options(ctx, modelKey)
		if err != nil {
			writeError(w, &contract.Error{Code: contract.CodeInvalidRequest, Message: "Could not list keys and workspaces. Check the Admin API key and network access to Anthropic."})
			return
		}
		writeJSON(w, http.StatusOK, options)
	}))
}

func (a *App) billingAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		c, err := a.records.identity.caller(r)
		if err != nil {
			writeError(w, recordError(err))
			return
		}
		if !c.admin {
			writeError(w, &contract.Error{Code: contract.CodeForbidden, Message: "Only organization administrators can manage billing."})
			return
		}
		if c.sub == "" {
			writeError(w, c.privateProblem())
			return
		}
		next(w, r)
	}
}
