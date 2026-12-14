import { describe, expect, test } from 'bun:test';
import { askUserTool } from './askUser';
import { findTool, renameTool } from './testSession';
import { checkCall, readCallStart, readTextCall } from './toolCalls';

const tools = [findTool(), renameTool()];

test('a valid call is written again as it will run', () => {
  expect(checkCall({ name: 'find', arguments: ' {"text":"a", "text":"b"} ' }, tools)).toEqual({
    name: 'find',
    written: '{"text":"b"}',
    args: '{"text":"b"}',
    tool: tools[0],
    key: 'find {"text":"b"}',
  });
});

test.each([
  [
    'an unknown tool',
    'drop',
    '{"a":1}',
    'drop',
    '{"a":1}',
    /no tool with the name "drop"\. Known tools: find, rename\./,
  ],
  ['an empty name', '', '{}', 'unnamed_tool', '{}', /no tool/],
  ['a name our backend refuses', 'functions.find<|x|>', '{}', 'functions_find__x__', '{}', /no tool/],
  ['cut arguments', 'find', '{"text":', 'find', '{}', /not one valid JSON object.*"required":\["text"\]/],
  ['two objects', 'find', '{}{"text":"a"}', 'find', '{}', /not one valid JSON object/],
  ['a list', 'find', '["a"]', 'find', '{}', /not one valid JSON object/],
  ['a number that other languages cannot read', 'find', '{"text":1e999}', 'find', '{}', /not one valid JSON object/],
  [
    'a wrong type',
    'find',
    '{"text":1}',
    'find',
    '{"text":1}',
    /arguments\.text must be of type string.*"required":\["text"\]/,
  ],
])('%s is refused with a message and a form that can be sent', (_, name, args, keptName, keptArgs, message) => {
  const call = checkCall({ name, arguments: args }, tools);
  expect(call).toEqual({ name: keptName, written: keptArgs, refusal: expect.stringMatching(message) });
});

test('a parameter that the tool checks itself does not refuse the call, and the others are still checked', () => {
  const parameters = {
    type: 'object' as const,
    properties: { text: { type: 'string' }, legend_mode: { type: 'string', enum: ['list', 'table'] } },
    required: ['text'],
    additionalProperties: false,
  };
  const tool = { ...findTool(), parameters, checksOwnParameters: ['legend_mode'] };
  const args = '{"text":"a","legend_mode":"tabel"}';
  expect(checkCall({ name: 'find', arguments: args }, [tool])).toMatchObject({ args });
  expect(checkCall({ name: 'find', arguments: args }, [{ ...tool, checksOwnParameters: undefined }])).toMatchObject({
    refusal: expect.stringContaining('arguments.legend_mode must be one of'),
  });
  expect(checkCall({ name: 'find', arguments: '{"text":1,"legend_mode":"tabel"}' }, [tool])).toMatchObject({
    refusal: expect.stringContaining('arguments.text must be of type string'),
  });
  expect(checkCall({ name: 'find', arguments: '{"text":"a","where":1}' }, [tool])).toMatchObject({
    refusal: expect.stringContaining('arguments.where is not a known property'),
  });
});

describe('empty texts', () => {
  const parameters = {
    type: 'object' as const,
    properties: {
      query: { type: 'string' },
      step: { type: 'string', minLength: 2 },
      instant: { type: 'boolean' },
      filters: { type: 'array' },
      limit: { type: 'integer' },
      extra: { type: 'object' },
    },
    required: ['query'],
    additionalProperties: false,
  };
  const check = (args: object, dropsEmptyTexts = true) =>
    checkCall({ name: 'find', arguments: JSON.stringify(args) }, [{ ...findTool(), parameters, dropsEmptyTexts }]);

  test('are dropped from optional parameters before the check, and stay in what the history keeps', () => {
    const written = { query: 'up', step: '', instant: '', limit: 5 };
    expect(check(written)).toMatchObject({
      written: JSON.stringify(written),
      args: '{"query":"up","limit":5}',
      key: 'find {"limit":5,"query":"up"}',
    });
  });

  test('stay in required parameters and nested values, and no other value is dropped', () => {
    const written = { query: '', step: '  ', instant: false, filters: [], limit: 0, extra: { a: '' } };
    expect(check(written)).toMatchObject({ args: JSON.stringify(written) });
  });

  test('stay in a parameter that the tool does not know, so the model hears of it', () => {
    expect(check({ query: 'up', where: '' })).toMatchObject({ refusal: expect.stringContaining('arguments.where') });
  });

  test('stay when the tool does not ask for it', () => {
    expect(check({ query: 'up', step: '' }, false)).toMatchObject({
      refusal: expect.stringContaining('arguments.step'),
    });
  });
});

describe('a call written as text', () => {
  const call = '{"name":"find","arguments":{"text":"a"}}';
  test.each([
    ['bare', call],
    ['in a fenced block', `\n\`\`\`json\n${call}\n\`\`\`\n`],
    ['with parameters', '{"name":"find","parameters":{"text":"a"}}'],
    ['with arguments as text', '{"name":"find","arguments":"{\\"text\\":\\"a\\"}"}'],
    ['in the API form', `{"type":"function","function":${call}}`],
    ['in a tool_call tag', `<tool_call>\n${call}\n</tool_call>`],
    ['after a TOOL_CALLS mark', `[TOOL_CALLS][${call}]`],
    ['in a function tag', '<function=find>{"text":"a"}</function>'],
  ])('is found %s', (_, text) => {
    expect(readTextCall(text, tools)).toEqual({ name: 'find', arguments: '{"text":"a"}' });
  });

  test.each([
    ['with text before it', `I would call this: ${call}`],
    ['in a block with text around it', `For example:\n\`\`\`json\n${call}\n\`\`\``],
    ['in two blocks', `\`\`\`json\n${call}\n\`\`\`\n\`\`\`json\n${call}\n\`\`\``],
    ['twice', `[${call},${call}]`],
    ['for an unknown tool', '{"name":"drop","arguments":{"text":"a"}}'],
    ['with invalid arguments', '{"name":"find","arguments":{}}'],
    ['without arguments', '{"name":"find"}'],
    ['with other keys', '{"name":"find","arguments":{"text":"a"},"version":1}'],
    ['as data', '{"name":"find","text":"a"}'],
    ['as plain text', 'find'],
  ])('is not found %s', (_, text) => {
    expect(readTextCall(text, tools)).toBeUndefined();
  });

  test('lets the question handler check a text ask with a JSON object', () => {
    const badQuestion = '{"question":"Which dashboard?","kind":"dashboard","refs":[{"uid":1}]}';
    expect(readTextCall(`<function=ask_user>${badQuestion}</function>`, [{ ...askUserTool }])).toEqual({
      name: 'ask_user',
      arguments: badQuestion,
    });
  });

  test.each([
    ['a list', '<function=ask_user>[]</function>', '[]'],
    [
      'parameter tags',
      '<function=ask_user>\n<parameter=question>Which?</parameter>\n</function>',
      '\n<parameter=question>Which?</parameter>\n',
    ],
    ['cut by the length limit', '<function=ask_user>{"question":"Which das', ''],
    ['cut in a fenced block', '```xml\n<function=ask_user>{"question":', ''],
    ['in a tool_call tag with parameter tags', '<tool_call>\n<function=ask_user>\n<parameter=question>Which?', ''],
    ['as an object with a list', '<tool_call>{"name":"ask_user","arguments":[]}</tool_call>', ''],
    ['as an object with arguments as text', '[TOOL_CALLS][{"name":"ask_user","arguments":"[]"}]', '[]'],
    ['as a cut object', '{"name":"ask_user","arguments":{"question":"Which', ''],
    ['followed by prose', '{"name":"ask_user","arguments":{"question":"Which?"}} More text.', ''],
    ['as a cut object with an index', '{"index":0,"type":"function","function":{"name":"ask_user","arguments":{"q', ''],
  ])('is a question for its handler to refuse when it is %s', (_, text, args) => {
    expect(readTextCall(text, [askUserTool])).toEqual({ name: 'ask_user', arguments: args });
    expect(checkCall({ name: 'ask_user', arguments: args }, [askUserTool])).toMatchObject({
      refusal: expect.stringMatching(/^Retry ask_user with one JSON object\./),
    });
  });

  test.each([
    ['without the question tool', '<function=ask_user>[]</function>', [findTool()]],
    ['for another tool', '<function=find>[]</function>', [askUserTool, findTool()]],
    ['quoted after text', 'Write <function=ask_user>[]</function>', [askUserTool]],
  ])('is no question %s', (_, text, offered) => {
    expect(readTextCall(text, offered)).toBeUndefined();
  });
});

describe('the start of a message that is still written', () => {
  test.each([
    ['', 'maybe'],
    ['<', 'maybe'],
    ['<function=ask', 'maybe'],
    ['<function=ask_user', 'maybe'],
    ['<function=ask_user>', { name: 'ask_user' }],
    ['<function=ask_user_x>', { name: 'ask_user_x' }],
    ['``', 'maybe'],
    ['```json', 'maybe'],
    ['```\n<function=ask_user>{', { name: 'ask_user' }],
    ['<tool_', 'maybe'],
    ['<tool_call>\n{"name":"ask_', 'maybe'],
    ['<tool_call>\n{"name":"ask_user"', { name: 'ask_user' }],
    ['<tool_call>\n<function=ask_user>\n<parameter=', { name: 'ask_user' }],
    ['[TOOL', 'maybe'],
    ['[TOOL_CALLS][{"name":"ask_user_x"', { name: 'ask_user_x' }],
    ['{', 'maybe'],
    ['{"na', 'maybe'],
    ['{"arguments":{"name":"find","question":"x"},"name":"ask_user"}', { name: 'ask_user' }],
    ['{"arguments":{"name":"find"', 'maybe'],
    ['{"type":"function","function":{"name":"ask_user"', { name: 'ask_user' }],
    ['{"type":"function","name":"ask_user","arguments":{}}', { name: 'ask_user' }],
    ['{"name":"ask_user","type":"function","function":{"name":"find"', { name: 'find' }],
    ['{"index":0,"type":"function","function":{"name":"ask_user"', { name: 'ask_user' }],
    ['{"function":{"name":"ask_user"', 'maybe'],
    ['{"function":{"name":"ask_user"},"type":"function"', { name: 'ask_user' }],
    ['{"index":0,"name":"find"', 'maybe'],
    ['{"id":"a\\"b","name":"find"', { name: 'find' }],
    ['{"type":"function","extra":{"a":1},"function":{"name":"ask_user"', { name: 'ask_user' }],
    ['{"type":"function","ext', 'maybe'],
    ['{"ind', 'maybe'],
    ['[{"name":"find"', { name: 'find' }],
  ])('%j is %j', (text, start) => {
    expect(readCallStart(text)).toEqual<typeof start>(start);
  });

  test.each([
    'Hello',
    '<b>Bold</b> text',
    '<5 ms is fast',
    '<toolbox>',
    '<function=a b',
    '{x} is a placeholder',
    '{{variable}}',
    '{"a":1}',
    '{"question":"Which?"}',
    '{"type":"function","function":{"question":',
    '{"index":0,"type":"text"',
    '{"type":"message","content":',
    '{"index":0}',
    '{"index":0,"function":"find"',
    '{"dashboard":{"title":"Latency"',
    '{"d',
    '{"title":',
    '{"index":0,"dashboard":',
    '{"index":0,"da',
    '[{"dashboard":',
    '```json\n{"dashboard":',
    '[{"a":1},',
    '{"name":1}',
    '{}',
    '[1, 2]',
    '[The docs](https://grafana.com)',
    '["ask_user"]',
    '`code` first',
    '```json\n{"a":1}',
    '```python\nprint(1)',
  ])('%j is text', (text) => {
    expect(readCallStart(text)).toBe('text');
  });

  test.each(['"note":"x"', '"name":"find"'])('an untyped object with %s stays text', (field) => {
    const text = `{${field},"function":{"name":"ask_user","arguments":{"question":"Which?"}}}`;
    expect(readCallStart(text)).toBe('text');
    expect(readTextCall(text, [askUserTool])).toBeUndefined();
  });

  test.each(['', '```json\n', '[TOOL_CALLS]'])('skips long padding after %j before bounding the draft', (prefix) => {
    expect(readCallStart(prefix + ' '.repeat(5000) + 'Plain prose')).toBe('text');
  });

  test.each(['', '\n<function=ask_user>'])('a draft fence word stops at 32 characters before %j', (suffix) => {
    const fence = '```' + 'a'.repeat(32);
    expect(readCallStart(fence + suffix)).toEqual(suffix ? { name: 'ask_user' } : 'maybe');
    expect(readCallStart(fence + 'a' + suffix)).toBe('text');
  });

  test('drafts stop scanning long metadata, but the completed reader still finds the call', () => {
    const text = `{"note":"${'x'.repeat(8000)}","type":"function","function":{"name":"ask_user","arguments":{}}}`;
    expect(readCallStart(text)).toBe('text');
    expect(readTextCall(text, [askUserTool])).toEqual({ name: 'ask_user', arguments: '{}' });
  });

  test('a JSON answer streams as text from its first key on', () => {
    const answer = '{"dashboard":{"title":"Latency","panels":[{"type":"timeseries"}]}}';
    for (let end = 3; end <= answer.length; end++) {
      expect([answer.slice(0, end), readCallStart(answer.slice(0, end))]).toEqual([answer.slice(0, end), 'text']);
    }
  });

  const envelope = '{"index":0,"id":"call_1","type":"function","function":{"name":"ask_user"';
  test.each([
    '{"name":"find","type":"function",',
    '{"type":"function","name":"find",',
    '{"index":0,"vendor":{"name":"find"},"type":"function",',
  ])('prefers the nested question after %s', (prefix) => {
    const text = prefix + '"function":{"name":"ask_user","arguments":{"question":"Which?"}}}';
    for (let end = prefix.length; end <= text.length; end++) {
      const start = readCallStart(text.slice(0, end));
      expect(start === 'maybe' || (typeof start === 'object' && start.name === 'ask_user')).toBe(true);
    }
    expect(readTextCall(text, [askUserTool])).toEqual({ name: 'ask_user', arguments: '{"question":"Which?"}' });
  });

  test.each([
    ['bare', envelope],
    ['in a list', `[${envelope}`],
    ['in a fenced block', `\`\`\`json\n${envelope}`],
    ['after a TOOL_CALLS mark', `[TOOL_CALLS][${envelope}`],
  ])('an envelope with fields of its own stays a possible call until its tool is known, %s', (_, text) => {
    for (let end = 1; end < text.length; end++) {
      expect([text.slice(0, end), readCallStart(text.slice(0, end))]).toEqual([text.slice(0, end), 'maybe']);
    }
    expect(readCallStart(text)).toEqual({ name: 'ask_user' });
  });
});

test('an unparseable native ask has a concise retry example', () => {
  expect(checkCall({ name: 'ask_user', arguments: '{"question":' }, [askUserTool])).toMatchObject({
    written: '{}',
    refusal: expect.stringMatching(/^Retry ask_user with one JSON object\. Example: \{.+\}$/),
  });
});
