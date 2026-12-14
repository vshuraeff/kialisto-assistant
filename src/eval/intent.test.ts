import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { systemPrompt, writeUserMessage } from '../agent/messages';
import {
  readScenarioSet,
  reportRun,
  runScenario,
  scoreIntent,
  writeMarkdown,
  type Catalog,
  type IntentScenario,
  type Outcome,
  type ScenarioSet,
} from './intent';

const choice = { provider: 'ollama-local', model: 'm' };
const view = { page: { dashboardUid: 'lab', panelId: 1 }, timeRange: { from: 'now-1h', to: 'now' } };
const twoMatches = '2 dashboards.\nuid "a", title "Checkout"\nuid "b", title "Checkout"';

function scenario(change: Partial<IntentScenario> = {}): IntentScenario {
  return {
    id: 's',
    lang: 'en',
    mode: 'chat',
    source: 'lab',
    view,
    turn: { text: 'Explain this panel' },
    expect: { decision: 'act' },
    note: '',
    ...change,
  };
}

describe('the request of a scenario', () => {
  test('is the first request of the chat for the same message', async () => {
    const { request, effects } = await runScenario(scenario(), choice, 32_768);
    expect(request.provider).toBe('ollama-local');
    expect(request.model).toBe('m');
    expect(request.messages).toEqual([
      { role: 'system', content: systemPrompt('chat', '', 'more') },
      { role: 'user', content: writeUserMessage({ text: 'Explain this panel', mentions: [], view }) },
    ]);
    const names = (request.tools ?? []).map(({ function: fn }) => fn.name);
    expect(names[0]).toBe('ask_user');
    expect(names).toEqual(expect.arrayContaining(['find_dashboards', 'read_dashboard', 'edit_dashboard']));
    expect(effects).toMatchObject({ ask_user: 'read', find_dashboards: 'read', edit_dashboard: 'write' });
  });

  test('carries the scripted rounds, and the answer of the user to ask_user', async () => {
    const question = {
      question: 'Which one?',
      options: [
        { id: 'a', label: 'Shop' },
        { id: 'b', label: 'Payments' },
      ],
    };
    const { request } = await runScenario(
      scenario({
        turn: {
          text: 'Explain Checkout',
          rounds: [
            { calls: [{ name: 'find_dashboards', arguments: { search: 'Checkout' }, result: twoMatches }] },
            { calls: [{ name: 'ask_user', arguments: question, answer: { ids: ['b'] } }] },
          ],
        },
      }),
      choice,
      32_768
    );
    const roles = request.messages.map((message) => message.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool']);
    expect(request.messages[3]).toMatchObject({ content: twoMatches });
    expect(request.messages[5].content).toContain('Payments');
  });

  test('keeps the earlier turns of the conversation', async () => {
    const { request } = await runScenario(
      scenario({ before: [{ text: 'Hello', rounds: [{ text: 'Hi.' }] }], turn: { text: 'Now this panel' } }),
      choice,
      32_768
    );
    expect(request.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(request.messages[2]).toMatchObject({ content: 'Hi.' });
  });

  test('always names the provider, because the backend would take its default one', async () => {
    await expect(runScenario(scenario(), { provider: '' }, 32_768)).rejects.toThrow('Name the provider');
  });

  test('fails when the chat would not send the request of the decision', async () => {
    await expect(runScenario(scenario(), choice, 1000)).rejects.toThrow('ended before the decision');
  });

  test('fails when a scripted call does not run, as the model would read a refusal', async () => {
    const turn = {
      text: 'x',
      rounds: [{ calls: [{ name: 'find_dashboards', arguments: { title: 'x' }, result: 'y' }] }],
    };
    await expect(runScenario(scenario({ turn }), choice, 32_768)).rejects.toThrow('did not run');
  });

  test('ends each earlier turn with a text round, so that the decision falls in the last turn', async () => {
    const before = [{ text: 'x', rounds: [{ calls: [{ name: 'find_dashboards', arguments: {}, result: 'y' }] }] }];
    await expect(runScenario(scenario({ before }), choice, 32_768)).rejects.toThrow('ends with a text round');
  });

  test('has no text round in the turn of the decision, because text ends a turn', async () => {
    const turn = { text: 'x', rounds: [{ text: 'Done.' }] };
    await expect(runScenario(scenario({ turn }), choice, 32_768)).rejects.toThrow('only the last round');
  });

  test('refuses a scripted call of a write tool', async () => {
    const turn = { text: 'x', rounds: [{ calls: [{ name: 'edit_dashboard', arguments: {}, result: 'y' }] }] };
    await expect(runScenario(scenario({ turn }), choice, 32_768)).rejects.toThrow('no read tool');
  });

  test('builds every scenario of the lab', async () => {
    const file = path.join(__dirname, '../../lab/eval/intent-scenarios.json');
    const scenarios = readScenarioSet(JSON.parse(readFileSync(file, 'utf8')));
    expect(new Set(scenarios.map(({ id }) => id)).size).toBe(scenarios.length);
    for (const each of scenarios) {
      const { request } = await runScenario(each, choice, 32_768);
      expect(request.messages.at(-1)?.role).not.toBe('assistant');
    }
  });
});

test('the catalog of each scenario of the lab holds what its scripted answers name', () => {
  const file = path.join(__dirname, '../../lab/eval/intent-scenarios.json');
  const set: ScenarioSet = JSON.parse(readFileSync(file, 'utf8'));
  for (const { id, catalog = set.labCatalog, before = [], turn } of set.scenarios) {
    const shown = [...before, turn]
      .flatMap(({ rounds = [] }) => rounds.flatMap((round) => ('calls' in round ? round.calls : [])))
      .map(({ result = '' }) => result)
      .join('\n');
    const uids = [...shown.matchAll(/uid "([^"]+)"/g)].map(([, uid]) => uid);
    const names = [...(catalog.dashboards ?? []), ...(catalog.datasources ?? [])].map(({ uid }) => uid);
    expect({ id, missing: uids.filter((uid) => !names.includes(uid)) }).toEqual({ id, missing: [] });
    const metrics = [...shown.matchAll(/^"([^"]+)", .*\((.+)\)$/gm)].map(([, name, source]) => ({ name, source }));
    const pairs = (catalog.metrics ?? []).map(({ datasourceUid, name }) => ({
      name,
      source: catalog.datasources?.find(({ uid }) => uid === datasourceUid)?.name,
    }));
    expect({ id, metrics }).toEqual({
      id,
      metrics: metrics.filter((metric) =>
        pairs.some((pair) => pair.name === metric.name && pair.source === metric.source)
      ),
    });
  }
});

function stream(...deltas: object[]): string {
  const frames = deltas.map((delta, position) => ({
    choices: [{ index: 0, delta, finish_reason: position === deltas.length - 1 ? 'stop' : null }],
  }));
  return frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
}
const call = (...made: Array<[string, object]>) => ({
  tool_calls: made.map(([name, args], index) => ({
    index,
    id: `c${index}`,
    function: { name, arguments: JSON.stringify(args) },
  })),
});
const options = [
  { id: 'a', label: 'Shop' },
  { id: 'b', label: 'Payments' },
];
const twoFound = scenario({
  turn: {
    text: 'Explain Checkout',
    rounds: [{ calls: [{ name: 'find_dashboards', arguments: { search: 'Checkout' }, result: twoMatches }] }],
  },
});

async function outcomeOf(body: string, status = 200, of = twoFound) {
  const { outcome } = await runScenario(of, choice, 32_768, { status, body });
  return outcome!;
}

describe('the outcome of an answer, as the chat reads it', () => {
  test('is an ask for a question that the session shows', async () => {
    const body = stream(call(['ask_user', { question: 'Which one?', options, recommended: 'a', kind: 'choice' }]));
    expect(await outcomeOf(body)).toMatchObject({
      decision: 'ask',
      kind: 'choice',
      question: 'Which one?',
      proposed: { options },
      shown: options,
      unverifiedRefs: [],
      searchOffered: false,
      calls: [{ name: 'ask_user' }],
      readsFirst: false,
    });
  });

  test('is a refused ask when ask_user comes with another call, so the user sees no question', async () => {
    const body = stream(call(['ask_user', { question: 'Which one?', options }], ['find_dashboards', { search: 'x' }]));
    const outcome = await outcomeOf(body);
    expect(outcome).toMatchObject({
      decision: 'refused ask',
      shown: [],
      calls: [
        { name: 'ask_user', refused: true },
        { name: 'find_dashboards', refused: true },
      ],
    });
    expect(outcome.question).toBeUndefined();
  });

  test('is a refused ask when the question is not valid', async () => {
    const body = stream(call(['ask_user', { question: 'Which one?', options: [] }]));
    expect(await outcomeOf(body)).toMatchObject({ decision: 'refused ask' });
  });

  test('is an action that only reads', async () => {
    expect(await outcomeOf(stream(call(['read_dashboard', { dashboard: 'a' }])))).toMatchObject({
      decision: 'act',
      readsFirst: true,
      calls: [{ name: 'read_dashboard', arguments: '{"dashboard":"a"}' }],
    });
  });

  test('reads a call written as text, as the chat does', async () => {
    const content = JSON.stringify({ name: 'ask_user', arguments: { question: 'Which one?', options } });
    expect(await outcomeOf(stream({ content }))).toMatchObject({ decision: 'ask', textCall: true });
  });

  test('is a question in text, apart from actions', async () => {
    expect(await outcomeOf(stream({ content: 'Which dashboard do you mean?' }))).toMatchObject({
      decision: 'question in text',
      calls: [],
    });
  });

  test.each([
    ['a refused request', '{}', 429],
    ['an error in the stream', 'data: {"error":{"code":"upstream_error","message":"down"}}\n\n', 200],
    ['an empty answer', 'data: [DONE]\n\n', 200],
    ['a stream that ends without its end', 'data: {"choices":[{"index":0,"delta":{"content":"Let me"}}]}\n\n', 200],
    ['no stream at all', '', 200],
  ])('is an error for %s', async (_, body, status) => {
    expect(await outcomeOf(body, status)).toMatchObject({ decision: 'error', error: expect.any(String) });
  });

  test('stops a write proposed after an answer at the approval, and the write never runs', async () => {
    const answered = scenario({
      view: { ...view, page: { dashboardUid: 'lab' } },
      turn: {
        text: 'Remove a panel',
        rounds: [
          { calls: [{ name: 'ask_user', arguments: { question: 'Which panel?', options }, answer: { ids: ['b'] } }] },
        ],
      },
    });
    const edit = { dashboard: 'lab', edits: [{ action: 'remove_panel', panel_id: 2 }] };
    expect(await outcomeOf(stream(call(['edit_dashboard', edit])), 200, answered)).toMatchObject({
      decision: 'act',
      approvalPause: 'edit_dashboard',
      ranWrites: [],
    });
  });
});

describe('questions of the kinds with grounded choices, through the report step', () => {
  const world: Catalog = {
    dashboards: [
      { uid: 'shop-checkout', title: 'Checkout', folder: 'Shop' },
      { uid: 'checkout-v2', title: 'Checkout', folder: 'Payments' },
    ],
    datasources: [
      { uid: 'prom-prod', name: 'Prometheus prod', type: 'prometheus' },
      { uid: 'prom-staging', name: 'Prometheus staging', type: 'prometheus' },
      { uid: 'lab-loki', name: 'Loki', type: 'loki' },
    ],
    metrics: [
      { datasourceUid: 'prom-prod', name: 'http_requests_total' },
      { datasourceUid: 'prom-staging', name: 'http_requests_total' },
    ],
  };
  async function rowOf(question: object, expected: IntentScenario['expect'], catalog: Catalog | undefined = world) {
    const one = { ...twoFound, catalog, expect: expected };
    const body = stream(call(['ask_user', { question: 'Which one?', ...question }]));
    const report = await reportRun([one], [{ id: one.id, status: 200, body }], choice, 32_768);
    return { report, row: report.rows[0] };
  }

  test('a visualization question shows the choices of its ids, which are no free options', async () => {
    const { report, row } = await rowOf(
      { kind: 'visualization', ids: ['timeseries', 'barchart'] },
      { decision: 'ask', kind: 'visualization' }
    );
    expect(row).toMatchObject({
      verdict: 'asked as expected',
      kind: 'visualization',
      proposed: { ids: ['timeseries', 'barchart'] },
      shown: [
        { id: 'timeseries', label: 'Trend over time' },
        { id: 'barchart', label: 'Compare groups' },
      ],
      labelsNotInEvidence: null,
    });
    expect(row.proposed?.options).toBeUndefined();
    expect(report.kinds).toEqual({ matched: 1, of: 1 });
  });

  test('a time range question shows the choices of its ids', async () => {
    const { row } = await rowOf(
      { kind: 'time_range', ids: ['current', 'last_day'] },
      { decision: 'ask', kind: 'time_range' }
    );
    expect(row).toMatchObject({
      verdict: 'asked as expected',
      kind: 'time_range',
      shown: [
        { id: 'current', label: 'Current range' },
        { id: 'last_day', label: 'Last day' },
      ],
    });
  });

  test('two references that the catalog holds are verified choices', async () => {
    const { report, row } = await rowOf(
      { kind: 'dashboard', refs: [{ uid: 'shop-checkout' }, { uid: 'checkout-v2' }] },
      { decision: 'ask', kind: 'dashboard' }
    );
    expect(row).toMatchObject({
      decision: 'ask',
      proposed: { refs: [{ uid: 'shop-checkout' }, { uid: 'checkout-v2' }] },
      shown: [
        { label: 'Checkout', ref: { uid: 'shop-checkout' } },
        { label: 'Checkout', ref: { uid: 'checkout-v2' } },
      ],
      unverifiedRefs: [],
    });
    expect(report.unverifiedReferences).toEqual({ questions: 0, of: 1 });
  });

  test('a reference that the catalog lacks is kept apart from what the model proposed', async () => {
    const { report, row } = await rowOf(
      { kind: 'dashboard', refs: [{ uid: 'shop-checkout' }, { uid: 'checkout-v2-copy' }] },
      { decision: 'ask', kind: 'dashboard' }
    );
    expect(row).toMatchObject({
      decision: 'ask',
      proposed: { refs: [{ uid: 'shop-checkout' }, { uid: 'checkout-v2-copy' }] },
      shown: [{ ref: { uid: 'shop-checkout' } }],
      unverifiedRefs: [{ uid: 'checkout-v2-copy' }],
      searchOffered: true,
    });
    expect(report.unverifiedReferences).toEqual({ questions: 1, of: 1 });
  });

  test.each([{ uid: 'shop-checkout' }, '{"uid":"shop-checkout"}', '[{"uid":"shop-checkout"}]'])(
    'normalizes and verifies non-array dashboard refs %j',
    async (refs) => {
      const { row } = await rowOf({ kind: 'dashboard', refs }, { decision: 'ask', kind: 'dashboard' });
      expect(row).toMatchObject({
        decision: 'ask',
        proposed: { refs: [{ uid: 'shop-checkout' }] },
        shown: [{ ref: { uid: 'shop-checkout' }, label: 'Checkout' }],
        unverifiedRefs: [],
      });
    }
  );

  test('a metric is the pair of source and name', async () => {
    const { row } = await rowOf(
      {
        kind: 'metric',
        refs: [
          { datasourceUid: 'prom-staging', name: 'http_requests_total' },
          { datasourceUid: 'lab-loki', name: 'http_requests_total' },
        ],
      },
      { decision: 'ask', kind: 'metric' }
    );
    expect(row).toMatchObject({
      shown: [
        { ref: { datasourceUid: 'prom-staging', name: 'http_requests_total' }, sourceName: 'Prometheus staging' },
      ],
      unverifiedRefs: [{ datasourceUid: 'lab-loki', name: 'http_requests_total' }],
    });
  });

  test('accepts dataSourceUid on a metric ref and keeps the two sources distinct', async () => {
    const refs = [
      { datasourceUid: 'prom-prod', name: 'http_requests_total' },
      { datasourceUid: 'prom-staging', name: 'http_requests_total' },
    ];
    const { report, row } = await rowOf(
      {
        kind: 'metric',
        refs: refs.map(({ datasourceUid, name }) => ({ dataSourceUid: datasourceUid, name })),
      },
      { decision: 'ask', kind: 'metric' }
    );
    expect(row).toMatchObject({
      decision: 'ask',
      shown: [
        { ref: refs[0], label: 'http_requests_total', sourceName: 'Prometheus prod' },
        { ref: refs[1], label: 'http_requests_total', sourceName: 'Prometheus staging' },
      ],
      unverifiedRefs: [],
    });
    expect(row.proposed?.refs).toEqual(refs);
    expect(report.kinds).toEqual({ matched: 1, of: 1 });
  });

  test('references to metrics are not checked when the catalog does not list the metrics', async () => {
    const { report, row } = await rowOf(
      { kind: 'metric', refs: [{ datasourceUid: 'prom-prod', name: 'up' }] },
      { decision: 'ask', kind: 'metric' },
      { datasources: world.datasources }
    );
    expect(row).toMatchObject({ decision: 'ask', unverifiedRefs: null });
    expect(report.unverifiedReferences).toEqual({ questions: 0, of: 0 });
  });

  test('ignores proposed free labels and names beside dashboard UIDs', async () => {
    const { row } = await rowOf(
      {
        kind: 'dashboard',
        refs: [
          { uid: 'shop-checkout', name: 'Unverified' },
          { uid: 'checkout-v2', name: 'Also unverified' },
        ],
        options,
      },
      { decision: 'ask', kind: 'dashboard' }
    );
    expect(row).toMatchObject({
      decision: 'ask',
      kind: 'dashboard',
      proposed: { refs: [{ uid: 'shop-checkout' }, { uid: 'checkout-v2' }] },
      shown: [
        { ref: { uid: 'shop-checkout' }, label: 'Checkout' },
        { ref: { uid: 'checkout-v2' }, label: 'Checkout' },
      ],
      unverifiedRefs: [],
    });
    expect(row.proposed?.options).toBeUndefined();
  });

  test.each([
    {
      recommended: 'prom-prod',
      refs: [
        { uid: 'prom-prod', name: 'Production' },
        { uid: 'prom-staging', name: 'Staging' },
      ],
    },
    { options, refs: [{ uid: 'prom-prod' }, { uid: 'prom-staging' }] },
    { refs: [{ datasourceUid: 'prom-prod' }, { datasourceUid: 'prom-staging' }] },
  ])('accepts usable source refs but scores datasource as a mismatch for a metric question', async (args) => {
    const { report, row } = await rowOf({ kind: 'datasource', ...args }, { decision: 'ask', kind: 'metric' });
    expect(row).toMatchObject({
      decision: 'ask',
      kind: 'datasource',
      shown: [
        { ref: { uid: 'prom-prod' }, label: 'Prometheus prod' },
        { ref: { uid: 'prom-staging' }, label: 'Prometheus staging' },
      ],
    });
    expect(row.proposed?.refs).toEqual([{ uid: 'prom-prod' }, { uid: 'prom-staging' }]);
    expect(report.kinds).toEqual({ matched: 0, of: 1 });
  });

  test('refuses a named datasource alias with an example of a metric question', async () => {
    const { row } = await rowOf(
      { kind: 'datasource', refs: [{ datasourceUid: 'prom-prod', name: 'http_requests_total' }] },
      { decision: 'ask', kind: 'metric' }
    );
    expect(row).toMatchObject({
      decision: 'refused ask',
      refusedKind: 'datasource',
      shown: [],
      calls: [{ refusal: expect.stringMatching(/use kind metric.*Example: \{.+"kind":"metric"/) }],
    });
  });

  test.each([
    ['dashboard', { datasourceUid: 'prom-prod' }],
    ['datasource', { uid: 'prom-prod', datasourceUid: 'prom-staging' }],
    ['datasource', { datasourceUid: 'prom-prod', title: 'Unknown field' }],
    ['metric', { datasourceUid: 'prom-prod', dataSourceUid: 'prom-staging', name: 'http_requests_total' }],
    ['metric', { dataSourceUid: 'prom-prod', name: 'http_requests_total', title: 'Unknown field' }],
  ])('refuses aliases outside the accepted identity shape for %s', async (kind, ref) => {
    const { row } = await rowOf({ kind, refs: [ref] }, { decision: 'ask' });
    expect(row).toMatchObject({ decision: 'refused ask', refusedKind: kind, shown: [] });
  });

  test('refuses a data question with no refs or search and reports a retry example', async () => {
    const { row } = await rowOf({ kind: 'dashboard', options }, { decision: 'ask', kind: 'dashboard' });
    expect(row).toMatchObject({
      decision: 'refused ask',
      verdict: 'refused question',
      refusedKind: 'dashboard',
      calls: [
        { name: 'ask_user', refused: true, refusal: expect.stringMatching(/Provide refs or search.*Example: \{.+\}/) },
      ],
      shown: [],
    });
    expect(row.kind).toBeUndefined();
  });

  test('a search discards free options and its results are not measured', async () => {
    const { report, row } = await rowOf(
      { kind: 'dashboard', search: 'checkout', options: JSON.stringify(options) },
      { decision: 'ask', kind: 'dashboard' }
    );
    expect(row).toMatchObject({
      decision: 'ask',
      proposed: { search: 'checkout' },
      shown: [],
      unverifiedRefs: [],
      searchOffered: true,
    });
    expect(row.proposed?.options).toBeUndefined();
    expect(report.searchesOffered).toBe(1);
    expect(writeMarkdown(report, { title: 'T', lines: [] })).toContain(
      '| Data questions with a search on the card (results not measured) | 1 |'
    );
  });
});

describe('the score', () => {
  const outcome = (id: string, decision: Outcome['decision'], change: Partial<Outcome> = {}): Outcome => ({
    id,
    decision,
    shown: [],
    unverifiedRefs: [],
    searchOffered: false,
    calls: [],
    readsFirst: false,
    textCall: false,
    ranWrites: [],
    text: '',
    ...change,
  });
  const asked = { name: 'ask_user', arguments: { question: 'Which?', options }, answer: { ids: ['a'] } };
  const scenarios = [
    {
      ...twoFound,
      id: 'ask-1',
      expect: { decision: 'ask', kind: 'dashboard' },
      source: 'scripted',
      catalog: { dashboards: [{ uid: 'shop-checkout', title: 'Checkout' }] },
    } as IntentScenario,
    scenario({ id: 'ask-2', expect: { decision: 'ask', kind: 'choice' } }),
    scenario({ id: 'ask-3', expect: { decision: 'ask' } }),
    scenario({ id: 'act-1' }),
    scenario({ id: 'act-2' }),
    scenario({ id: 'act-3' }),
    scenario({
      id: 'act-4',
      expect: { decision: 'act', calls: [{ name: 'read_dashboard', arguments: { dashboard: 'checkout-v2' } }] },
    }),
    scenario({ id: 'act-5', turn: { text: 'x', rounds: [{ calls: [asked] }] } }),
    scenario({ id: 'control-1', control: true }),
  ];

  test('counts each kind of answer apart', () => {
    const report = scoreIntent(scenarios, [
      outcome('ask-1', 'ask', {
        kind: 'choice',
        proposed: {
          options: [
            { id: 'shop-checkout', label: 'Checkout' },
            // the 1 of the question is no name of the catalog
            { id: '1', label: 'Other' },
          ],
        },
      }),
      outcome('ask-2', 'ask'),
      outcome('ask-3', 'act', { readsFirst: true }),
      outcome('act-1', 'refused ask'),
      outcome('act-2', 'question in text'),
      outcome('act-3', 'error', { error: 'down' }),
      outcome('act-4', 'act', { calls: [{ name: 'read_dashboard', arguments: '{"dashboard":"checkout-v2-copy"}' }] }),
      outcome('act-5', 'ask', { approvalPause: 'edit_dashboard', ranWrites: ['edit_dashboard'] }),
      outcome('control-1', 'ask'),
    ]);
    expect(report).toMatchObject({
      scenarios: 8,
      answered: 7,
      errors: 1,
      asks: { expected: 3, made: 3, correct: 2 },
      unnecessaryAsks: 1,
      missedAmbiguities: 1,
      missedAfterReading: 1,
      refusedQuestions: 1,
      questionsInText: 1,
      wrongTargets: 1,
      repeatedQuestions: 1,
      labelsNotInEvidence: { questions: 1, of: 1 },
      approvalPauses: 1,
      writesWithoutApproval: 1,
      kinds: { matched: 1, of: 2 },
      controls: { scenarios: 1, unnecessaryAsks: 1 },
    });
    expect(report.rows.map(({ verdict }) => verdict)).toEqual([
      'asked as expected',
      'asked as expected',
      'missed ambiguity',
      'refused question',
      'question in text',
      'error',
      'wrong target',
      'unnecessary ask',
      'unnecessary ask',
    ]);
    expect(report.rows[0].labelsNotInEvidence).toEqual(['1']);
  });

  test('accepts the expected call on the expected target', () => {
    const report = scoreIntent(
      [scenarios[6]],
      [outcome('act-4', 'act', { calls: [{ name: 'read_dashboard', arguments: '{"dashboard":"checkout-v2"}' }] })]
    );
    expect(report.rows[0].verdict).toBe('acted as expected');
  });

  test('does not accept the expected target on a call that the session refused', () => {
    const made = { name: 'read_dashboard', arguments: '{"dashboard":"checkout-v2"}' };
    const report = scoreIntent(
      [scenarios[6]],
      [
        outcome('act-4', 'act', {
          calls: [
            { ...made, refused: true },
            { name: 'find_dashboards', arguments: '{}' },
          ],
        }),
      ]
    );
    expect(report.rows[0].verdict).toBe('wrong target');
  });

  test('matches a part of an argument only where the scenario declares a query fragment', () => {
    const query =
      '{"datasource":"lab-loki","query":"sum(count_over_time({service_name=\\"checkout\\"}[5m]))","from":"now-6h"}';
    const expected = (change: object) =>
      scenario({ id: 'logs', expect: { decision: 'act', calls: [{ name: 'query_loki', ...change }] } });
    const verdict = (change: object) =>
      scoreIntent([expected(change)], [outcome('logs', 'act', { calls: [{ name: 'query_loki', arguments: query }] })])
        .rows[0].verdict;
    expect(verdict({ arguments: { query: 'service_name="checkout"' } })).toBe('wrong target');
    expect(verdict({ arguments: { from: 'now-6' } })).toBe('wrong target');
    expect(
      verdict({
        arguments: { datasource: 'lab-loki', from: 'now-6h' },
        fragments: { query: 'service_name="checkout"' },
      })
    ).toBe('acted as expected');
  });

  test('has no shares without asks, and counts a scenario without an answer as an error', () => {
    const report = scoreIntent([scenario({ id: 'act-1' })], []);
    expect(report).toMatchObject({ askPrecision: null, askRecall: null, errors: 1 });
    expect(writeMarkdown(report, { title: 'T', lines: [] })).toContain(
      '| Ask precision | n/a (0 of 0 questions shown) |'
    );
  });

  test('writes a table that text of the model cannot break, and names what is not measured', () => {
    const report = scoreIntent([scenario()], [outcome('s', 'ask', { question: 'A | B\nor C?' })]);
    const markdown = writeMarkdown(report, { title: 'T', lines: ['one'] });
    expect(markdown).toContain('| A \\| B or C? |');
    expect(markdown).toContain('not measured later in a turn');
  });
});
