// Package plugin is the backend of the app plugin.
package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/instancemgmt"
	"github.com/grafana/grafana-plugin-sdk-go/backend/resource/httpadapter"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

// App is one instance of the plugin; Grafana creates one per organization and settings version.
type App struct {
	settingsUpdated string
	resources       backend.CallResourceHandler
	providers       *providerSet
	chats           *chatAdmission
	records         *recordStore
	storageKey      string
	usage           *usageWriter
	prices          priceFeed
	billing         *billingJob
	summaryModel    priceKey
}

var (
	_ backend.CallResourceHandler   = (*App)(nil)
	_ backend.CheckHealthHandler    = (*App)(nil)
	_ instancemgmt.InstanceDisposer = (*App)(nil)
)

// NewApp creates an App.
func NewApp(ctx context.Context, settings backend.AppInstanceSettings) (instancemgmt.Instance, error) {
	a := &App{providers: newProviderSet(settings), chats: &processChats, records: newRecordStore(ctx, settings)}
	a.storageKey = settings.DecryptedSecureJSONData["storageKey"]
	a.billing = newBillingJob(settings)
	a.usage = newUsageWriter(a.records, settings.JSONData)
	var options struct {
		SummaryModel priceKey `json:"summaryModel"`
	}
	if json.Unmarshal(settings.JSONData, &options) == nil {
		a.summaryModel = options.SummaryModel
	}
	a.prices.ctx, a.prices.cancel = context.WithCancel(context.WithoutCancel(ctx))
	if !settings.Updated.IsZero() {
		a.settingsUpdated = settings.Updated.UTC().Format(time.RFC3339Nano)
	}
	mux := http.NewServeMux()
	a.registerRecords(mux)
	mux.HandleFunc("GET /v1/deleted-chats", a.deletedChats)
	mux.HandleFunc("GET /v1/deleted-chats/{id}", a.deletedChats)
	mux.HandleFunc("POST /v1/deleted-chats/{id}/restore", a.deletedChats)
	mux.HandleFunc("DELETE /v1/deleted-chats/{id}", a.deletedChats)
	a.registerUsage(mux)
	a.registerBilling(mux, settings)
	a.records.registerMCP(mux)
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		mux.HandleFunc(method+" /v1/usage/prices", a.priceSettings)
	}
	mux.HandleFunc("GET /v1/status", requireModelUser(a.status))
	mux.HandleFunc("GET /v1/providers", requireModelUser(a.providerList))
	mux.HandleFunc("GET /v1/models", requireModelUser(a.models))
	mux.HandleFunc("GET /v1/storage/policy", a.testStorage)
	mux.HandleFunc("POST /v1/storage/test", a.testStorage)
	mux.HandleFunc("POST /v1/providers/test", requireModelUser(a.testProvider))
	mux.HandleFunc("POST /v1/providers/models", requireModelUser(a.testProvider))
	mux.HandleFunc("POST /v1/chat", requireModelUser(a.chat))
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, &contract.Error{Code: contract.CodeNotFound, Message: "Resource not found."})
	})
	a.resources = httpadapter.New(mux)
	return a, nil
}

func requireModelUser(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user := backend.UserFromContext(r.Context())
		if user == nil || strings.TrimSpace(user.Login) == "" {
			writeError(w, &contract.Error{Code: contract.CodeIdentityMissing, Message: "Sign in to use the model endpoint."})
			return
		}
		next(w, r)
	}
}

func (a *App) CallResource(ctx context.Context, req *backend.CallResourceRequest, sender backend.CallResourceResponseSender) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	a.billing.start(ctx, a.records, req.PluginContext.OrgID)
	var sendFailed bool
	err := a.resources.CallResource(ctx, req, backend.CallResourceResponseSenderFunc(func(response *backend.CallResourceResponse) error {
		if !sendFailed && sender.Send(response) != nil {
			sendFailed = true
			cancel()
		}
		// the adapter's Flush cannot return a send error to the handler.
		return nil
	}))
	if sendFailed {
		return errors.New("could not send resource response")
	}
	if err != nil {
		return errors.New("invalid resource request")
	}
	return nil
}

func (a *App) Dispose() {
	a.billing.close()
	a.prices.close()
	a.providers.dispose()
	a.usage.close()
	a.records.close()
}

func (a *App) CheckHealth(ctx context.Context, _ *backend.CheckHealthRequest) (*backend.CheckHealthResult, error) {
	model := a.providers.status(ctx)
	switch {
	case model.OtherModels && model.DefaultModel == "":
		// a provider without a default works with each of its models, which the user picks in the chat
		return &backend.CheckHealthResult{Status: backend.HealthStatusOk, Message: "The model endpoint is ready. Each user picks one of its models in the chat."}, nil
	case !model.Ready:
		return &backend.CheckHealthResult{Status: backend.HealthStatusError, Message: model.Problem.Message}, nil
	}
	return &backend.CheckHealthResult{Status: backend.HealthStatusOk, Message: "The model endpoint is ready."}, nil
}

func (a *App) status(w http.ResponseWriter, r *http.Request) {
	version := backend.PluginConfigFromContext(r.Context()).PluginVersion
	if version == "" {
		version = "dev"
	}
	writeJSON(w, http.StatusOK, contract.Status{
		SettingsUpdated: a.settingsUpdated,
		PluginVersion:   version,
		Model:           a.providers.status(r.Context()),
		Storage:         contract.StorageStatus{ComponentStatus: a.records.status(r), Kind: a.records.cfg.Kind, Volatile: a.records.cfg.Kind == store.Memory},
		UsageGap:        a.usage.gap(r),
	})
}

func (a *App) providerList(w http.ResponseWriter, r *http.Request) {
	// the picker asks for a reload when the user reloads the models
	writeJSON(w, http.StatusOK, a.providers.statuses(r.Context(), r.URL.Query().Get("reload") == "true"))
}

func (a *App) models(w http.ResponseWriter, r *http.Request) {
	endpoint, problem := a.providers.lookup(r.URL.Query().Get("provider"))
	if problem != nil {
		writeError(w, problem)
		return
	}
	models, problem := endpoint.discover(r.Context())
	if problem != nil {
		writeError(w, problem)
		return
	}
	if slices.ContainsFunc(models, func(model contract.Model) bool { return !model.Chat && !model.Incompatible }) {
		models = slices.DeleteFunc(slices.Clone(models), func(model contract.Model) bool { return !model.Chat && !model.Incompatible })
	}
	card := endpoint.modelCard(r.Context(), r.URL.Query().Get("model"), models)
	writeJSON(w, http.StatusOK, contract.ModelList{Items: listedModels(models), Truncated: len(models) > maxListedModels, Card: card})
}

func writeError(w http.ResponseWriter, err error) {
	status, body := contract.ToErrorResponse(err)
	writeJSON(w, status, body)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	// these response types are JSON-serializable, and a response write failure cannot be reported here.
	_ = json.NewEncoder(w).Encode(body)
}
