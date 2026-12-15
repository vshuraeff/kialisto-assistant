package plugin

import (
	"context"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const (
	cardTimeout   = 2 * time.Second
	cardBodyLimit = 128 << 10
)

type cardRead struct {
	done    chan struct{}
	expires time.Time
	card    *contract.ModelCard
}

var cardSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{0,127}$`)

// only look up the selected public model, after catalog and administrator filtering.
func (m *modelEndpoint) modelCard(ctx context.Context, id string, models []contract.Model) *contract.ModelCard {
	if m.spec.cardURL == "" || !cardSlug.MatchString(id) || !slices.ContainsFunc(models, func(model contract.Model) bool {
		return model.ID == id && model.Chat && !model.Incompatible && model.ContextTokens == 0
	}) {
		return nil
	}

	m.discoveryMu.Lock()
	now := m.now()
	if read := m.cards[id]; read != nil && (read.expires.IsZero() || now.Before(read.expires)) {
		m.discoveryMu.Unlock()
		select {
		case <-read.done:
			return read.card
		case <-ctx.Done():
			return nil
		}
	}
	if m.cards == nil {
		m.cards = make(map[string]*cardRead)
	}
	pending := 0
	for key, read := range m.cards {
		if read.expires.IsZero() {
			pending++
		} else if !now.Before(read.expires) {
			delete(m.cards, key)
		}
	}
	if pending >= 4 || len(m.cards) >= maxListedModels {
		m.discoveryMu.Unlock()
		return nil
	}
	read := &cardRead{done: make(chan struct{})}
	m.cards[id] = read
	m.discoveryMu.Unlock()

	card := m.fetchModelCard(ctx, id)
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	read.card, read.expires = card, m.now().Add(remoteCatalogTTL)
	if ctx.Err() != nil {
		delete(m.cards, id)
	} else if card == nil {
		read.expires = m.now().Add(failedRefreshRetry)
	}
	close(read.done)
	return card
}

func (m *modelEndpoint) fetchModelCard(ctx context.Context, id string) *contract.ModelCard {
	// the public documentation has its own origin and never receives provider credentials.
	docs := newModelEndpoint(providerSpec{baseURL: m.spec.cardURL}, providerSettings{}, "", cardTimeout)
	if docs.problem != nil {
		return nil
	}
	defer docs.client.CloseIdleConnections()
	alias, _ := splitSnapshot(id)
	req, problem := docs.newRequest(ctx, http.MethodGet, alias+".md", nil, "text/markdown", nil)
	if problem != nil {
		return nil
	}
	resp, err := docs.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, cardBodyLimit+1))
	if err != nil || len(body) > cardBodyLimit {
		return nil
	}
	return parseModelCard(id, alias, string(body))
}

const cardCount = `([1-9][0-9]{0,2}(?:,[0-9]{3})+|[1-9][0-9]*)`

var cardWindow = regexp.MustCompile(`(?m)^- ` + cardCount + ` context window$`)
var cardInput = regexp.MustCompile(`(?m)^- Maximum input tokens: ` + cardCount + `$`)

func parseModelCard(id, alias, body string) *contract.ModelCard {
	body = strings.ReplaceAll(body, "\r\n", "\n")
	header, details, ok := strings.Cut(body, "\n## Model details\n")
	if !ok || !strings.Contains(header, "\nModel ID: `"+alias+"`\n") {
		return nil
	}
	details, _, _ = strings.Cut("\n"+details, "\n## ")
	tokens := func(pattern *regexp.Regexp) int {
		matches := pattern.FindAllStringSubmatch(details, 2)
		if len(matches) != 1 {
			return 0
		}
		n, err := strconv.Atoi(strings.ReplaceAll(matches[0][1], ",", ""))
		if err != nil || n > 10_000_000 {
			return 0
		}
		return n
	}
	window, input := tokens(cardWindow), tokens(cardInput)
	if window == 0 || input > window || (input == 0 && strings.Contains(details, "Maximum input tokens")) {
		return nil
	}
	return &contract.ModelCard{ID: id, ContextTokens: window, MaxInputTokens: input}
}
