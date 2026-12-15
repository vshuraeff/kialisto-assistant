package plugin

import (
	"context"
	"net/http"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

const (
	storageProbeTimeout = 8 * time.Second
	// pad failures beyond the probe budget so callers cannot distinguish fast refusals from timeouts
	storageTestFailureDelay = storageProbeTimeout + time.Second
)

func (a *App) testStorage(w http.ResponseWriter, r *http.Request) {
	cfg := backend.PluginConfigFromContext(r.Context())
	if cfg.User == nil || cfg.User.Role != "Admin" || cfg.OrgID <= 0 {
		writeError(w, &contract.Error{Code: contract.CodeForbidden, Message: "Only an organization administrator can test storage."})
		return
	}
	env := readStorageEnvironment()
	if r.Method != http.MethodPost {
		policy, problem := env.policy()
		if problem != "" {
			writeError(w, &contract.Error{Code: contract.CodeStorageUnavailable, Message: problem.message()})
			return
		}
		writeJSON(w, http.StatusOK, policy)
		return
	}
	start := time.Now()
	if a.probeStorage(r, env) {
		writeJSON(w, http.StatusOK, contract.ComponentStatus{Ready: true})
		return
	}
	ctx := r.Context()
	select {
	case <-ctx.Done():
		return
	case <-time.After(storageTestFailureDelay - time.Since(start)):
	}
	if ctx.Err() == nil {
		writeError(w, &contract.Error{Code: contract.CodeStorageUnavailable, Message: "Could not connect to the database."})
	}
}

func (a *App) probeStorage(r *http.Request, env storageEnvironment) bool {
	if env.legacy && env.address == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(r.Context(), storageProbeTimeout)
	defer cancel()
	var req contract.StorageTestRequest
	if contract.DecodeRequest(r.Body, 80<<10, &req) != nil {
		return false
	}
	settings, problem := env.organizationDatabase(a.storageKey, req)
	return problem == "" && store.Probe(ctx, settings.config()) == nil && ctx.Err() == nil
}
