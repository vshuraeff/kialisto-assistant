package plugin

import (
	"context"
	"slices"

	"github.com/grafana/grafana-plugin-sdk-go/backend"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

type discoveryResult struct {
	models  []contract.Model
	problem *contract.Error
	// the list read failed, and the configured models can still be used
	listProblem *contract.Error
	// the provider listed models, and none of them can work as the assistant
	onlyUnsuitable bool
}

func (r discoveryResult) missingRoutes(problem *contract.Error) bool {
	return problem == errUpstreamMissing && r.listProblem == errUpstreamMissing
}

type modelDiscovery struct {
	discoveryResult
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	// a refresh of a stale list, which no caller started and none cancels
	background bool
	// a check found the list changed while this read ran, so that what it gives is stale at once
	stale bool
}

// quietFailureKey marks the context of a list read while a streak of failed reads goes on, whose failures were logged.
type quietFailureKey struct{}

// discover gives the models of the provider from the cache.
func (m *modelEndpoint) discover(ctx context.Context) ([]contract.Model, *contract.Error) {
	result := m.discoverList(ctx, false)
	return result.models, result.problem
}

// discoverList gives a fresh list from the cache. A stale list comes from the cache too, while one read at a time
// refreshes it in the background, unless its caching headers ask to validate it first. Without such a list, and for
// a reload, the callers wait for one shared read. A reload within catalogReloadFloor of the start of the last read,
// whatever its outcome, gets what that read gave.
func (m *modelEndpoint) discoverList(ctx context.Context, reload bool) discoveryResult {
	if m.problem != nil {
		return discoveryResult{problem: m.problem}
	}
	if err := ctx.Err(); err != nil {
		return discoveryResult{problem: modelFailure(err)}
	}
	m.discoveryMu.Lock()
	now := m.now()
	reload = reload && now.Sub(m.lastRead) >= catalogReloadFloor
	fresh := now.Before(m.expiresAt)
	if !reload && (fresh || (m.listed && m.policy.servesStale())) {
		if !fresh && m.inflight == nil {
			m.startDiscovery(ctx, true)
		}
		result := m.cached
		m.discoveryMu.Unlock()
		result.models = m.withCachedCapabilities(m.retryOllamaDetails(ctx, result.models))
		return result
	}
	flight := m.inflight
	if flight == nil {
		flight = m.startDiscovery(ctx, false)
	}
	flight.waiters++
	m.discoveryMu.Unlock()

	select {
	case <-flight.done:
		result := flight.discoveryResult
		result.models = m.withCachedCapabilities(result.models)
		return result
	case <-ctx.Done():
		m.discoveryMu.Lock()
		if m.inflight == flight {
			flight.waiters--
			if flight.waiters == 0 && !flight.background {
				m.inflight = nil
				flight.cancel()
			}
		}
		m.discoveryMu.Unlock()
		return discoveryResult{problem: modelFailure(ctx.Err())}
	}
}

// startDiscovery reads the list, conditionally when there is one that can be revalidated. The caller holds
// discoveryMu.
func (m *modelEndpoint) startDiscovery(ctx context.Context, background bool) *modelDiscovery {
	// one caller leaving must not interrupt the other callers sharing discovery.
	workCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), discoveryTimeout)
	if m.readFailing {
		workCtx = context.WithValue(workCtx, quietFailureKey{}, true)
	}
	flight := &modelDiscovery{done: make(chan struct{}), cancel: cancel, background: background}
	m.inflight, m.lastRead = flight, m.now()
	var kept catalogPolicy
	if m.listed {
		kept = m.policy
	}
	go m.runDiscovery(workCtx, flight, kept)
	return flight
}

func (m *modelEndpoint) runDiscovery(ctx context.Context, flight *modelDiscovery, kept catalogPolicy) {
	defer flight.cancel()
	defer close(flight.done)
	read, problem := m.safeFetchModels(ctx, kept)
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	if m.inflight != flight {
		// the callers left, or the settings changed: nothing is kept
		flight.problem = modelFailure(context.Canceled)
		return
	}
	m.inflight = nil
	flight.discoveryResult = m.storeDiscovery(flight, read, problem)
}

func (m *modelEndpoint) safeFetchModels(ctx context.Context, kept catalogPolicy) (read catalogRead, problem *contract.Error) {
	defer func() {
		if recover() != nil {
			read, problem = catalogRead{}, modelFailure(netpolicy.ErrUpstream)
		}
	}()
	return m.fetchModels(ctx, kept)
}

// storeDiscovery keeps what a read gave, as its caching headers allow, and says what its callers get. A failed read
// keeps a list that can be used stale; the failures of a streak are logged once. The caller holds discoveryMu.
func (m *modelEndpoint) storeDiscovery(flight *modelDiscovery, read catalogRead, problem *contract.Error) discoveryResult {
	now := m.now()
	if problem == nil && read.notModified && !m.listed {
		problem = modelFailure(netpolicy.ErrUpstream)
	}
	switch {
	case problem == nil:
		m.readFailing = false
		if !read.notModified {
			m.cached = discoveryResult{models: read.models, onlyUnsuitable: read.onlyUnsuitable}
		}
		result := m.cached
		if read.policy.noStore {
			// the callers of this read get the list, and nothing of it is kept
			m.cached, m.listed, m.policy, m.expiresAt = discoveryResult{}, false, catalogPolicy{}, now
			return result
		}
		// the list ages from its response, not from now, after its other pages and its details were read
		m.listed, m.policy, m.expiresAt = true, read.policy, read.policy.staleAt()
	case m.listed && m.policy.servesStale():
		if !m.readFailing {
			backend.Logger.Warn("Model list refresh failed, the last list stays in use", "provider", m.spec.id, "code", problem.Code)
		}
		m.readFailing = true
		m.expiresAt = now.Add(failedRefreshRetry)
	default:
		// a list that must be validated before it is used is not used when that fails
		m.readFailing = true
		m.cached, m.listed, m.policy = m.failedDiscovery(problem), false, catalogPolicy{}
		m.expiresAt = now.Add(failedDiscoveryTTL)
	}
	if flight.stale {
		m.expiresAt = now
	}
	return m.cached
}

func (m *modelEndpoint) failedDiscovery(problem *contract.Error) discoveryResult {
	if m.spec.id != "custom" || catalogBlocksChat(problem.Code) {
		return discoveryResult{problem: problem}
	}
	ids := m.allowed
	if len(ids) == 0 {
		ids = []string{m.defaultModel}
	}
	seen := make(map[string]bool, len(ids))
	var models []contract.Model
	for _, id := range ids {
		if seen[id] || m.excluded[id] || !m.validExplicitModel(id) {
			continue
		}
		seen[id] = true
		models = append(models, contract.Model{ID: id, DisplayName: id, Chat: true, Wire: string(m.spec.wire)})
	}
	if len(models) == 0 {
		return discoveryResult{problem: problem}
	}
	return discoveryResult{models: models, listProblem: problem}
}

// these catalog failures would also stop a chat on the same endpoint.
func catalogBlocksChat(code contract.ErrorCode) bool {
	switch code {
	case contract.CodeUpstreamUnreachable, contract.CodeUpstreamTimeout, contract.CodeDestinationDenied, contract.CodeUpstreamAuthFailed:
		return true
	default:
		return false
	}
}

// markStale makes the next read of the list read it again, also when a read runs now.
func (m *modelEndpoint) markStale() {
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	m.expiresAt = m.now()
	if m.inflight != nil {
		m.inflight.stale = true
	}
}

// retryOllamaDetails asks Ollama again for the details of the models of a kept list that are still unknown, as soon
// as their failure expires, whatever the age of the list.
func (m *modelEndpoint) retryOllamaDetails(ctx context.Context, models []contract.Model) []contract.Model {
	if !m.isOllama() || !slices.ContainsFunc(models, func(model contract.Model) bool { return model.Tools == nil }) {
		return models
	}
	// the kept list is shared by every reader
	models = slices.Clone(models)
	m.enrichOllama(ctx, models, m.defaultModel)
	return models
}

func (m *modelEndpoint) cancelDiscovery() {
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	if m.inflight != nil {
		m.inflight.cancel()
		m.inflight = nil
	}
}
