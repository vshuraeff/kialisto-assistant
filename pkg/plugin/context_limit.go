package plugin

import (
	"regexp"
	"strconv"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

const maxContextLimits = 64

type reportedLimit struct {
	tokens  int
	expires time.Time
}

// Match the original provider text before whitespace or hidden characters are normalized.
// Neither the requested token count nor a stop reason alone gives a limit.
var openAIOverflow = regexp.MustCompile(`(?i)^(?:this (?:model|endpoint)'s )?maximum context length is ([1-9][0-9]{0,7}) tokens(?:\.(?: (?:however, )?(?:you requested|your messages resulted in) ([0-9]+) tokens.*)?)?$`)
var messagesOverflow = regexp.MustCompile(`^prompt is too long: ([0-9]+) tokens > ([1-9][0-9]{0,7}) maximum$`)

func overflowLimit(message string) int {
	match := openAIOverflow.FindStringSubmatch(message)
	var maximum, requested string
	if match != nil {
		maximum, requested = match[1], match[2]
	} else if match = messagesOverflow.FindStringSubmatch(message); match != nil {
		requested, maximum = match[1], match[2]
	} else {
		return 0
	}
	limit, err := strconv.Atoi(maximum)
	if err != nil || limit > 10_000_000 {
		return 0
	}
	if requested != "" {
		count, err := strconv.Atoi(requested)
		if err != nil || count <= limit {
			return 0
		}
	}
	return limit
}

func screenedLimit(message, screened string) int {
	if message != screened {
		return 0
	}
	return overflowLimit(message)
}

func (m *modelEndpoint) contextOverflow(model string, limit, fixedPromptTokens int) *contract.Error {
	if model == "" || limit < max(8192, fixedPromptTokens) {
		return nil
	}
	m.discoveryMu.Lock()
	defer m.discoveryMu.Unlock()
	if m.contextLimits == nil {
		m.contextLimits = make(map[string]reportedLimit)
	}
	if len(m.contextLimits) >= maxContextLimits && m.contextLimits[model].tokens == 0 {
		for id := range m.contextLimits {
			delete(m.contextLimits, id)
			break
		}
	}
	m.contextLimits[model] = reportedLimit{tokens: limit, expires: m.now().Add(time.Hour)}
	return &contract.Error{Code: contract.CodeUpstreamError, Message: "The request is too long for this model. Shorten the conversation or choose a model with more context.", ContextTokens: limit}
}
