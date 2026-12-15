package plugin

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestOpenAIModelCard(t *testing.T) {
	const id = "gpt-fixture-2026-10-01"
	server := responsesUpstream(t, `{"data":[{"id":"gpt-hidden"},{"id":"gpt-listed","context_length":123456},{"id":"`+id+`"},{"id":"ft:private"}]}`, func(http.ResponseWriter, []byte) {
		t.Error("unexpected inference")
	})
	pointProvider(t, "openai", server.URL+"/v1")
	app := providersApp(t, pluginSettings{Providers: map[string]providerSettings{
		"openai": {Enabled: true, ExcludedModels: []string{"gpt-hidden"}},
	}}, map[string]string{providerCredentialField + "openai": credentialFor(t, server.URL, providerKey)})
	var calls atomic.Int32
	docs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.RequestURI() != "/models/gpt-fixture.md" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected card request")
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		fmt.Fprint(w, "# Fixture\n\nModel ID: `gpt-fixture`\n\n## Model details\n\n- 1,050,000 context window\n- Maximum input tokens: 922,000\n- 128,000 max output tokens\n")
	}))
	t.Cleanup(docs.Close)
	endpoint := app.providers.find("openai")
	endpoint.spec.cardURL = docs.URL + "/models"
	now := time.Now()
	endpoint.now = func() time.Time { return now }
	get := func(model string) *contract.ModelCard {
		t.Helper()
		code, body := call(t, app, http.MethodGet, "v1/models?provider=openai&model="+model, nil)
		var list contract.ModelList
		if code != http.StatusOK || json.Unmarshal(body, &list) != nil || len(list.Items) == 0 {
			t.Fatalf("lost model list: %d %s", code, body)
		}
		return list.Card
	}
	for _, model := range []string{"", "gpt-other", "gpt-hidden", "gpt-listed", "ft:private"} {
		if get(model) != nil || calls.Load() != 0 {
			t.Fatalf("unexpected card lookup for %q", model)
		}
	}
	if get(id) != nil || get(id) != nil || calls.Load() != 1 {
		t.Fatal("failed read was not cached")
	}
	now = now.Add(failedRefreshRetry)
	for range 2 {
		if card := get(id); card == nil || card.ID != id || card.ContextTokens != 1050000 || card.MaxInputTokens != 922000 || calls.Load() != 2 {
			t.Fatalf("wrong card: %+v, calls: %d", card, calls.Load())
		}
	}
	now = now.Add(remoteCatalogTTL)
	t.Setenv("GF_PLUGIN_MODEL_ALLOWED_ORIGINS", server.URL)
	if get(id) != nil || calls.Load() != 2 {
		t.Fatal("used an expired card or contacted an unapproved origin")
	}
}

func TestParseModelCard(t *testing.T) {
	const header = "# Model\nModel ID: `example`\n\n## Model details\n"
	const window = "- 64000 context window\n"
	if card := parseModelCard("example", "example", header+window); card == nil || card.ContextTokens != 64000 || card.MaxInputTokens != 0 {
		t.Fatalf("window alone: %+v", card)
	}
	for _, body := range []string{
		strings.Replace(header, "example", "other", 1) + window,
		header + "## Pricing\n" + window,
		header + "- 128,000 max output tokens\n",
		header + "- 1,00,000 context window\n",
		header + "- 10,000,001 context window\n",
		header + window + window,
		header + window + "- Maximum input tokens: 70,000\n",
		header + window + "- Maximum input tokens: 9.5\n",
	} {
		if card := parseModelCard("example", "example", body); card != nil {
			t.Errorf("accepted %q: %+v", body, card)
		}
	}
}
