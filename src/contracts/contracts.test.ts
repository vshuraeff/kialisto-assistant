import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ASSISTANT_MODES,
  ContractError,
  ERROR_CODES,
  MAX_MODEL_ID_LENGTH,
  MAX_PROVIDER_TEST_MODELS,
  MAX_PROVIDER_TEST_SIZE,
  parseConversation,
  parseConversationSummary,
  parseErrorBody,
  parseList,
  parseMcpCallResult,
  parseMcpServer,
  parseMcpTools,
  parseModelList,
  parseProviderList,
  parseProviderTestResponse,
  parseQuickstart,
  parseRule,
  parseSkill,
  parseStatus,
  SCOPES,
  toErrorBody,
  type ChatRequest,
  type ConversationEntry,
  type ConversationFields,
  type CreateInput,
  type McpCallRequest,
  type McpServerFields,
  type Parser,
  type ProviderTestRequest,
  type QuickstartFields,
  type RuleFields,
  type SkillFields,
  type ToolCall,
  type ToolDisplay,
  type UpdateInput,
} from './index';

function readFixture(name: string) {
  return JSON.parse(readFileSync(join(__dirname, '../../testdata/contract', name), 'utf8'));
}

const responses: Record<string, any> = readFixture('responses.json');

test('both sides use the same words', () => {
  const vocabulary = readFixture('vocabulary.json');
  expect([...ERROR_CODES].sort()).toEqual<unknown>(Object.keys(vocabulary.errorCodes).sort());
  expect(SCOPES).toEqual(vocabulary.scopes);
  expect(ASSISTANT_MODES).toEqual(vocabulary.assistantModes);
  expect({
    maxModels: MAX_PROVIDER_TEST_MODELS,
    maxModelIdLength: MAX_MODEL_ID_LENGTH,
    maxBodyBytes: MAX_PROVIDER_TEST_SIZE,
  }).toEqual(vocabulary.providerTest);
});

test('an unrecognized model wire does not hide the model list', () => {
  expect(parseModelList({ items: [{ id: 'new-model', wire: 'future_wire', tools: true }] })).toEqual({
    items: [{ id: 'new-model', tools: true }],
  });
});

describe('responses', () => {
  const parsers: Record<string, Parser<unknown>> = {
    error: (value) => ({ error: parseErrorBody((value as { error: unknown }).error) }),
    status_ready: parseStatus,
    status_not_configured: parseStatus,
    models: parseModelList,
    providers: parseProviderList,
    provider_test: parseProviderTestResponse,
    provider_test_failed: parseProviderTestResponse,
    rules: parseList(parseRule),
    skills: parseList(parseSkill),
    quickstarts: parseList(parseQuickstart),
    conversations: parseList(parseConversationSummary),
    conversations_empty: parseList(parseConversationSummary),
    conversation: parseConversation,
    mcp_servers: parseList(parseMcpServer),
    mcp_tools: parseMcpTools,
    mcp_tools_unverified: parseMcpTools,
    mcp_call: parseMcpCallResult,
  };

  test('every fixture has a parser', () => {
    expect(Object.keys(parsers).sort()).toEqual(Object.keys(responses).sort());
  });

  // parsers leave out unknown fields, so this finds a field that only the other side has
  test.each(Object.keys(parsers))('%s', (name) => {
    expect(parsers[name](responses[name])).toEqual(responses[name]);
  });

  test.each<[string, object, string]>([
    ['scope', { scope: 'global' }, '$.scope'],
    ['version', { version: 0 }, '$.version'],
    ['timestamp', { createdAt: 'yesterday' }, '$.createdAt'],
    ['missing field', { name: undefined }, '$.name'],
    ['null', { content: null }, '$.content'],
  ])('a wrong %s is reported with its path', (_, change, path) => {
    const parse = () => parseRule({ ...responses.rules.items[0], ...change });
    expect(parse).toThrow(ContractError);
    expect(parse).toThrow(expect.objectContaining({ path }));
  });

  test('null is not a list', () => {
    expect(() => parseList(parseRule)({ items: null })).toThrow('$.items: expected array');
  });

  test.each<[string, Parser<unknown>, object]>([
    ['entries', parseConversation, responses.conversation],
    ['headers', parseMcpServer, responses.mcp_servers.items[0]],
    ['autoApprovedTools', parseMcpServer, responses.mcp_servers.items[0]],
  ])('a record without its %s is refused', (field, parse, record) => {
    for (const value of [undefined, null]) {
      expect(() => parse({ ...record, [field]: value })).toThrow(`$.${field}: expected array`);
    }
  });

  test('only the manager of the server lets a tool run without asking, not its read-only hint', () => {
    const server = parseMcpServer(responses.mcp_servers.items[0]);
    const tools = parseMcpTools(responses.mcp_tools).items;
    for (const tool of tools) {
      expect(tool.serverVersion).toBe(server.version);
      expect(tool.requiresApproval).toBe(!server.autoApprovedTools.includes(tool.name));
    }
    expect(tools).toContainEqual(expect.objectContaining({ readOnlyHint: true, requiresApproval: true }));
  });

  test('a tool asks when requiresApproval is missing or odd', () => {
    const [tool] = responses.mcp_tools.items;
    for (const requiresApproval of [undefined, null, 'false', 0]) {
      const parsed = parseMcpTools({ ...responses.mcp_tools, items: [{ ...tool, requiresApproval }] });
      expect(parsed.items[0].requiresApproval).toBe(true);
    }
  });

  test.each([undefined, null, 0, -1, 1.5, '2'])(
    'rejects an invalid discovered server version (%p)',
    (serverVersion) => {
      const [tool] = responses.mcp_tools.items;
      expect(() => parseMcpTools({ ...responses.mcp_tools, items: [{ ...tool, serverVersion }] })).toThrow(
        'expected positive integer'
      );
    }
  );

  test.each([undefined, null, 7])('rejects an invalid MCP actor field (%p)', (actor) => {
    expect(() => parseMcpTools({ ...responses.mcp_tools, actor })).toThrow('$.actor');
  });

  test.each<[string, unknown]>([
    ['an unknown kind', { kind: 'hologram' }],
    ['an absolute URL', { kind: 'link', title: 'x', path: 'https://other.example' }],
    ['a script', { kind: 'link', title: 'x', path: 'javascript:alert(1)' }],
    ['another host', { kind: 'link', title: 'x', path: '//other.example' }],
    ['another host behind a backslash', { kind: 'link', title: 'x', path: '/\\other.example' }],
    ['another host behind a tab', { kind: 'link', title: 'x', path: '/\t/other.example' }],
  ])('a display with %s is left out and the entry stays', (_, display) => {
    const [entry] = responses.conversation.entries;
    const parsed = parseConversation({ ...responses.conversation, entries: [{ ...entry, display }] });
    expect(parsed.entries).toEqual([entry]);
  });
});

// request types have no parser on this side. the compiler checks these values and the test compares them
// with the bodies that the Go tests accept.
test('requests', () => {
  const toolCall: ToolCall = {
    id: 'call_1',
    type: 'function',
    function: { name: 'query_prometheus', arguments: '{"expr":"sum(rate(http_requests_total[5m]))"}' },
  };
  const toolMessage = { role: 'tool', tool_call_id: 'call_1', content: '1 series, last value 42.5 req/s' } as const;
  const question = { role: 'user', content: 'How many requests per second do we serve?' } as const;
  const panel: ToolDisplay = {
    kind: 'panel',
    title: 'Request rate',
    visualization: 'timeseries',
    queries: [
      {
        refId: 'A',
        datasource: { uid: 'prom-lab', type: 'prometheus' },
        expr: 'sum(rate(http_requests_total[5m]))',
      },
    ],
    timeRange: { from: 'now-1h', to: 'now' },
    fieldConfig: { defaults: { unit: 'reqps' }, overrides: [] },
  };
  const entries: ConversationEntry[] = [
    { id: 'e1', createdAt: '2026-12-11T09:00:00Z', message: question },
    {
      id: 'e2',
      createdAt: '2026-12-11T09:00:05Z',
      message: { role: 'assistant', content: null, tool_calls: [toolCall] },
      reasoning: 'I need the request rate.',
    },
    { id: 'e3', createdAt: '2026-12-11T09:00:06Z', message: toolMessage, display: panel },
    {
      id: 'e5',
      createdAt: '2026-12-11T09:00:07Z',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'investigation_propose', arguments: '{"text":"Traffic increased"}' },
          },
        ],
      },
    },
    {
      id: 'e6',
      createdAt: '2026-12-11T09:00:08Z',
      message: {
        role: 'tool',
        tool_call_id: 'call_2',
        content: 'Investigation update accepted.\nHypothesis 2 is open.',
      },
      userDecision: 'rejected',
    },
    {
      id: 'e4',
      createdAt: '2026-12-11T09:00:09Z',
      message: {
        role: 'assistant',
        content: 'About 42.5 requests per second.',
        providerState:
          '{"provider":"anthropic","model":"claude-fixture","content":[{"type":"thinking","thinking":"Read the result.","signature":"sig-fixture"},{"type":"text","text":"About 42.5 requests per second."}]}',
      },
      provider: 'anthropic',
      model: 'claude-fixture',
      display: { kind: 'link', title: 'Open in Explore', path: '/explore?left=A' },
    },
  ];
  const rule: RuleFields = { name: 'Units', content: 'Give latency in milliseconds.', enabled: true };
  const skill: SkillFields = {
    name: 'slow-requests',
    description: 'How to find the cause of slow requests',
    content: 'Compare latency per route.',
    enabled: true,
  };
  const quickstart: QuickstartFields = {
    title: 'What is firing?',
    description: '',
    prompt: 'List the firing alerts.',
    mode: 'investigation',
  };
  const server = { name: 'Runbooks', url: 'http://runbooks.example:8080/mcp', enabled: true };

  const requests: {
    chat: ChatRequest;
    chat_minimal: ChatRequest;
    chat_provider: ChatRequest;
    rule_create: CreateInput<RuleFields>;
    rule_update: UpdateInput<RuleFields>;
    skill_create: CreateInput<SkillFields>;
    skill_update: UpdateInput<SkillFields>;
    quickstart_create: CreateInput<QuickstartFields>;
    quickstart_update: UpdateInput<QuickstartFields>;
    conversation_create: CreateInput<ConversationFields>;
    conversation_update: UpdateInput<ConversationFields>;
    conversation_clear: UpdateInput<ConversationFields>;
    mcp_server_create: CreateInput<McpServerFields>;
    mcp_server_update: UpdateInput<McpServerFields>;
    mcp_server_clear: UpdateInput<McpServerFields>;
    mcp_call: McpCallRequest;
    provider_test: ProviderTestRequest;
    provider_test_stored: ProviderTestRequest;
    provider_test_without_key: ProviderTestRequest;
  } = {
    chat: {
      messages: [
        { role: 'system', content: 'You help with Grafana.' },
        question,
        { role: 'assistant', content: null, tool_calls: [toolCall] },
        toolMessage,
      ],
      model: 'example-model',
      tools: [
        {
          type: 'function',
          function: {
            name: 'query_prometheus',
            description: 'Run a PromQL query',
            parameters: {
              type: 'object',
              properties: { expr: { type: 'string', description: 'PromQL expression' } },
              required: ['expr'],
              additionalProperties: false,
            },
          },
        },
      ],
      tool_choice: 'auto',
      temperature: 0,
      max_tokens: 2048,
    },
    chat_minimal: { messages: [{ role: 'user', content: 'Hello' }] },
    chat_provider: {
      messages: [
        question,
        {
          role: 'assistant',
          content: 'Checking.',
          tool_calls: [{ ...toolCall, id: 'toolu_1' }],
          providerState:
            '{"provider":"anthropic","model":"claude-fixture","content":[{"type":"thinking","thinking":"I need the request rate.","signature":"sig-fixture"},{"type":"text","text":"Checking."},{"type":"tool_use","id":"toolu_1","name":"query_prometheus","input":{"expr":"sum(rate(http_requests_total[5m]))"}}]}',
        },
        { ...toolMessage, tool_call_id: 'toolu_1' },
      ],
      provider: 'anthropic',
      model: 'claude-fixture',
    },
    rule_create: { scope: 'user', ...rule },
    rule_update: { version: 1, ...rule },
    skill_create: { scope: 'org', ...skill },
    skill_update: { version: 3, ...skill, enabled: false },
    quickstart_create: { scope: 'org', ...quickstart },
    quickstart_update: { version: 1, ...quickstart, description: 'Alerts', mode: 'chat' },
    conversation_create: { scope: 'user', title: 'New conversation', mode: 'chat', entries: [] },
    conversation_update: { version: 3, title: 'Request rate', mode: 'chat', entries },
    conversation_clear: { version: 4, title: 'Request rate', mode: 'chat', entries: [] },
    mcp_server_create: {
      scope: 'org',
      ...server,
      headers: [{ name: 'Authorization', value: 'Bearer example' }],
      autoApprovedTools: [],
    },
    mcp_server_update: {
      version: 2,
      ...server,
      headers: [{ name: 'Authorization' }, { name: 'X-Team', value: 'platform' }],
      autoApprovedTools: ['restart_service'],
    },
    mcp_server_clear: { version: 3, ...server, headers: [], autoApprovedTools: [] },
    mcp_call: {
      actor: '6c1f0a7be0d94c0d8c9b2f4d3f6f0b7a5f5be3c1c2a94a7e8d1b6e0f9a3c5d72',
      serverId: 'mcp-1',
      serverVersion: 2,
      tool: 'restart_service',
      arguments: { service: 'checkout' },
      approved: true,
    },
    provider_test: {
      provider: 'custom',
      key: 'fixture-typed-key',
      endpoint: 'https://models.example/v1',
      caPEM: '',
      model: 'example-model',
      models: ['example-model', 'example-batch-model'],
    },
    provider_test_stored: { provider: 'openai' },
    provider_test_without_key: { provider: 'custom', endpoint: 'https://models.example/v1', withoutStoredKey: true },
  };
  expect(requests).toEqual(readFixture('requests.json'));
});

describe('toErrorBody', () => {
  test('reads our shape', () => {
    expect(toErrorBody(400, responses.error)).toEqual(responses.error.error);
  });

  test.each<[number, unknown, string, string]>([
    [401, { message: 'Unauthorized' }, 'identity_missing', 'Unauthorized'],
    [403, { message: 'Access denied', accessErrorId: 'A1' }, 'forbidden', 'Access denied'],
    [404, undefined, 'not_found', 'Request failed with status 404'],
    [502, '<html>', 'internal', 'Request failed with status 502'],
    [500, { error: { code: 'new_code', message: 'x' } }, 'internal', 'Request failed with status 500'],
  ])('falls back to the status %i', (status, body, code, message) => {
    expect(toErrorBody(status, body)).toEqual<unknown>({ code, message });
  });
});
