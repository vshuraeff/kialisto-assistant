import { afterEach, describe, expect, test, vi } from 'bun:test';
import { mocked } from '../testMocks';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

import { defaultApprovalPolicy } from '../agent/approvalPolicy';
import { answers, writeAnswer } from '../agent/messages';
import {
  calls,
  cut,
  done,
  findTool,
  hangsAfter,
  input,
  ok,
  openTestSession,
  piece,
  renameTool,
  reopen,
  says,
  testPanel,
  until,
} from '../agent/testSession';
import { ApprovalCard } from '../components/ApprovalCard';
import type { AssistantTool, ConversationEntry, ToolResult } from '../contracts';
import { PanelCanvas } from '../components/PanelCanvas';
import { createQueryTools } from '../tools/query';
import { fakeGrafana, tableAnswer, testMarks } from '../tools/query/testGrafana';
import { exportInvestigationMarkdown } from './markdown';
import { createInvestigation } from './source';
import { ACCEPTED_UPDATE, readInvestigation } from './state';

const observation = { hypothesis: 1, text: 'Error rate rose after the deploy', relation: 'supports', sources: [1] };
const statement = { text: 'Error rate rose after the deploy', sources: [1] };
const query = calls(['find', { text: 'errors' }]);
const propose = calls(['investigation_propose', { text: 'The deploy increased errors' }]);
const observe = calls(['investigation_observe', observation]);
const finish = calls(['investigation_finish', { statements: [statement] }]);

type Options = Parameters<typeof openTestSession>[0];
const fixtures: Array<ReturnType<typeof openTestSession>> = [];

function open(options: Options, offered: AssistantTool[] = [findTool()]) {
  const own = createInvestigation(() => fixture.session.getSnapshot());
  const fixture: ReturnType<typeof openTestSession> = openTestSession({
    mode: 'investigation',
    tools: () => [...own.tools(), ...offered],
    instructions: own.instructions,
    ...options,
  });
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  const problems = fixtures.splice(0).flatMap(({ problems, session }) => {
    session.dispose();
    return problems;
  });
  expect(problems).toEqual([]);
});

test('a real session lists, cites and reopens an executed tool result', async () => {
  const fixture = open({ script: [query, propose, observe, finish, says('The report is ready.')] });
  await fixture.session.send(input('Investigate the errors'));
  const { entries } = fixture.session.getSnapshot();
  const state = readInvestigation(entries);
  expect(state.complete).toBe(true);
  expect(state.statements).toEqual([statement]);
  expect(state.hypotheses.get(1)).toMatchObject({
    number: 1,
    text: 'The deploy increased errors',
    status: 'supported',
    observations: [{ relation: 'supports', ...statement }],
  });
  expect(state.evidence.get(1)).toMatchObject({ tool: 'find', text: 'found errors', args: '{"text":"errors"}' });
  expect(fixture.tools().find(({ name }) => name === 'investigation_propose')?.result?.text).toContain(
    'Available evidence: [{"number":1,"tool":"find","result":"found errors"}]'
  );
  expect(readInvestigation(reopen(entries))).toEqual(state);
  expect(readInvestigation(entries.slice(0, -1))).toMatchObject({ complete: false, statements: [statement] });
});

test('removal preserves accepted findings but prevents new citations to the removed evidence', async () => {
  const tool = findTool(async () => ({
    ...ok('sensitive sample'),
    display: testPanel('Errors'),
  }));
  const { session, requests } = open(
    { script: [query, propose, observe, finish, says('Done'), finish, says('Continue')] },
    [tool]
  );
  await session.send(input('Investigate'));
  expect(JSON.stringify(session.getSnapshot().entries)).toContain('Available evidence:');
  expect(session.removePanels?.()).toBe(true);
  const state = readInvestigation(reopen(session.getSnapshot().entries));
  expect(state.evidence.size).toBe(0);
  expect(state.complete).toBe(true);
  expect(state.statements).toEqual([statement]);
  expect(state.hypotheses.get(1)?.status).toBe('supported');
  expect(exportInvestigationMarkdown({ ...state, hypotheses: [...state.hypotheses.values()] })).toContain(
    '[1 removed result]'
  );
  expect(JSON.stringify(session.getSnapshot())).not.toContain('sensitive sample');
  await session.send(input('continue'));
  expect(JSON.stringify(requests.at(-1))).toContain('distinct available evidence numbers');
  expect(JSON.stringify(requests.at(-1))).not.toContain('sensitive sample');
});

test('SQL on an unmarked source becomes evidence only after the full query is shown and approved', async () => {
  const sql = 'SELECT 7 AS sample\nLIMIT 1';
  const datasource = 'lab-postgres-reader';
  const grafana = fakeGrafana([{ status: 200, answer: tableAnswer({ sample: { type: 'number', values: [7] } }) }]);
  const queryTools = createQueryTools({ grafana, ...testMarks() });
  const sqlCall = () => calls(['run_sql', { datasource, sql }]);
  const statement = { text: 'The SQL query returned 7.', sources: [2] };
  const fixture = open(
    {
      script: [
        sqlCall(),
        says('The query was declined.'),
        sqlCall(),
        calls(['investigation_finish', { statements: [statement] }]),
        says('The approved query returned a sample.'),
      ],
      approvalPolicy: (tool, args) => defaultApprovalPolicy(tool, args) || queryTools.runsWithoutApproval(tool, args),
    },
    queryTools.tools
  );
  const declined = fixture.session.send(input('Investigate using the SQL source.'));
  const card = await until(() => fixture.tools().find(({ state }) => state === 'awaiting-approval'));
  if (!card.preview) {
    throw new Error('expected the SQL approval preview');
  }
  render(
    React.createElement(ApprovalCard, {
      preview: card.preview,
      onDecide: (decision) => fixture.session.decide(card.id, decision),
    })
  );
  const [query] = screen.getAllByRole('definition');
  expect(query).toBeVisible();
  expect(query.textContent?.trim()).toBe(sql);
  expect(screen.getByRole('group', { name: 'Run an SQL query' })).toHaveTextContent(
    'Target: data source "Postgres reader" (type "grafana-postgresql-datasource", uid "lab-postgres-reader")'
  );
  expect(grafana.sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
  await declined;
  expect(grafana.sent).toEqual([]);
  expect(readInvestigation(reopen(fixture.session.getSnapshot().entries)).evidence.size).toBe(0);

  const approved = fixture.session.send(input('Try the same SQL query again.'));
  await fixture.decide('approve');
  await approved;
  expect(grafana.sent).toHaveLength(1);
  expect(grafana.sent[0]).toMatchObject({
    method: 'POST',
    path: '/api/ds/query',
    body: { queries: [{ rawSql: sql, datasource: { uid: datasource } }] },
  });
  const state = readInvestigation(reopen(fixture.session.getSnapshot().entries));
  expect([...state.evidence.keys()]).toEqual([2]);
  expect(state.evidence.get(2)).toMatchObject({ tool: 'run_sql', text: expect.stringContaining('7') });
  expect(state).toMatchObject({ complete: true, statements: [statement] });
});

test('parallel reads receive numbers from their slots, regardless of which resolves first', async () => {
  let resolveFirst!: (result: ToolResult) => void;
  const first = new Promise<ToolResult>((resolve) => {
    resolveFirst = resolve;
  });
  const fixture = open(
    {
      script: [calls(['find', { text: 'a' }], ['find', { text: 'b' }]), propose, says('Pending more research.')],
    },
    [findTool(async ({ text }) => (text === 'a' ? first : ok('second result')))]
  );
  const state = () => readInvestigation(fixture.session.getSnapshot().entries);
  const turn = fixture.session.send(input('Investigate the errors'));
  await until(() => state().evidence.has(2));
  expect([...state().evidence.keys()]).toEqual([2]);
  resolveFirst(ok('first result'));
  await turn;
  expect([...state().evidence.values()].map(({ number, text }) => [number, text])).toEqual([
    [1, 'first result'],
    [2, 'second result'],
  ]);
  expect(state().hypotheses.get(1)?.number).toBe(1);
});

test('a retry excludes the reused copy of a write result from evidence', async () => {
  const rename = renameTool();
  const write = calls(['rename', { uid: 'dashboard', title: 'New title' }]);
  const fixture = open(
    { script: [write, hangsAfter(), write, propose, says('The hypothesis is open.')], approvalPolicy: () => true },
    [rename]
  );
  const turn = fixture.session.send(input('Investigate the errors'));
  await until(() => fixture.requests.length === 2);
  fixture.session.stop();
  await turn;
  await fixture.session.retry();
  const state = readInvestigation(reopen(fixture.session.getSnapshot().entries));
  expect(rename.execute).toHaveBeenCalledTimes(1);
  expect([...state.evidence.keys()]).toEqual([1]);
  expect(state.hypotheses.get(1)?.number).toBe(1);
});

test('a local investigation update cannot stand in for reading state after an unknown write', async () => {
  const rename = renameTool();
  mocked(rename.execute).mockRejectedValueOnce(new Error('the fake reply was lost'));
  const write = calls(['rename', { uid: 'dashboard', title: 'New title' }]);
  const fixture = open(
    { script: [write, propose, write, query, write, says('Checked and reconciled the fake change.')] },
    [rename, findTool()]
  );
  const turn = fixture.session.send(input('Investigate a change with a missing reply.'));
  await fixture.decide('approve');
  const earlyRetry = await until(() => {
    const item = fixture.tools()[2];
    return item?.state === 'failed' || item?.state === 'awaiting-approval' ? item : undefined;
  });
  expect(earlyRetry).toMatchObject({ state: 'failed', result: { text: answers.readFirst } });
  expect(rename.execute).toHaveBeenCalledTimes(1);
  await fixture.decide('approve');
  await turn;
  expect(fixture.states()).toEqual(['unknown', 'done', 'failed', 'done', 'done']);
  expect(rename.execute).toHaveBeenCalledTimes(2);
});

test('investigation bookkeeping does not count as an available recovery read when no external read is offered', async () => {
  const rename = renameTool();
  mocked(rename.execute).mockRejectedValueOnce(new Error('the fake reply was lost'));
  const write = calls(['rename', { uid: 'dashboard', title: 'New title' }]);
  const fixture = open({ script: [write, write, says('The user declined the retry.')] }, [rename]);
  const turn = fixture.session.send(input('Investigate a change with a missing reply.'));
  await fixture.decide('approve');
  const retry = await until(() => {
    const item = fixture.tools()[1];
    return item?.state === 'failed' || item?.state === 'awaiting-approval' ? item : undefined;
  });
  expect(retry.state).toBe('awaiting-approval');
  await fixture.decide('reject');
  await turn;
  expect(fixture.states()).toEqual(['unknown', 'rejected']);
  expect(rename.execute).toHaveBeenCalledTimes(1);
  expect(readInvestigation(reopen(fixture.session.getSnapshot().entries)).evidence.size).toBe(0);
});

test('equivalent proposals in one parallel round only accept the first', async () => {
  const fixture = open({
    script: [
      calls(
        ['investigation_propose', { text: 'Requests increased' }],
        ['investigation_propose', { text: ' requests  increased ' }]
      ),
      says('The hypothesis is open.'),
    ],
  });
  await fixture.session.send(input('Investigate the errors'));
  expect(fixture.states()).toEqual(['done', 'failed']);
  expect(fixture.tools()[1].result?.text).toContain('Hypothesis 1 is already being proposed.');
  expect(readInvestigation(reopen(fixture.session.getSnapshot().entries)).hypotheses.size).toBe(1);
});

test('every repeat of a proposal in one parallel round is refused with the number of the first', async () => {
  const fixture = open({
    script: [
      calls(
        ['investigation_propose', { text: 'x' }],
        ['investigation_propose', { text: 'X' }],
        ['investigation_propose', { text: ' x ' }]
      ),
      says('The hypothesis is open.'),
    ],
  });
  await fixture.session.send(input('Investigate the errors'));
  expect(fixture.states()).toEqual(['done', 'failed', 'failed']);
  const [first, second, third] = fixture.tools().map(({ result }) => result?.text);
  expect(first).toContain('Hypothesis 1 is open.');
  expect(second).toContain('Hypothesis 1 is already being proposed.');
  expect(third).toContain('Hypothesis 1 is already being proposed.');
});

test('distinct proposals in one parallel round take consecutive numbers after a tool result', async () => {
  const fixture = open({
    script: [
      query,
      calls(
        ['investigation_propose', { text: 'Requests increased' }],
        ['investigation_propose', { text: ' requests  increased ' }],
        ['investigation_propose', { text: 'The disk is full' }]
      ),
      says('Two hypotheses are open.'),
    ],
  });
  await fixture.session.send(input('Investigate the errors'));
  const [, first, second, third] = fixture.tools().map(({ result }) => result?.text);
  expect(first).toContain('Hypothesis 1 is open.');
  expect(second).toContain('Hypothesis 1 is already being proposed.');
  expect(third).toContain('Hypothesis 2 is open.');
});

test('the number the user sees is the number that observe takes, the open result and the state block show', async () => {
  const disk = { ...observation, hypothesis: 2, text: 'The disk has no room', sources: [1] };
  const fixture = open({
    script: [
      query,
      propose,
      calls(['investigation_propose', { text: 'The disk is full' }]),
      calls(['investigation_observe', disk]),
      says('The disk is the cause.'),
    ],
  });
  await fixture.session.send(input('Investigate the errors'));
  const { entries } = fixture.session.getSnapshot();

  // the tool result of the query took slot 1, so the proposals sit in slots 2 and 3 and are still 1 and 2
  const opened = fixture
    .tools()
    .flatMap(({ name, result }) => (name === 'investigation_propose' ? [result?.text] : []));
  expect(opened[0]).toContain('Hypothesis 1 is open.');
  expect(opened[1]).toContain('Hypothesis 2 is open.');
  expect(fixture.tools().find(({ name }) => name === 'investigation_observe')?.result?.text).toContain('hypothesis 2.');

  const state = readInvestigation(entries);
  expect([...state.hypotheses.keys()]).toEqual([1, 2]);
  expect(state.hypotheses.get(1)?.observations).toEqual([]);
  expect(state.hypotheses.get(2)).toMatchObject({ number: 2, text: 'The disk is full', status: 'supported' });

  const { unmount } = render(
    React.createElement(PanelCanvas, {
      session: fixture.session,
      renderPanel: () => null,
      elements: new Map(),
      askInChat: () => {},
    })
  );
  expect(screen.getByText('Hypothesis 1')).toBeVisible();
  expect(screen.getByText('Hypothesis 2')).toBeVisible();
  expect(screen.queryByText('Hypothesis 3')).toBeNull();
  expect(screen.getByRole('button', { name: 'Reject hypothesis 2' })).toBeVisible();
  unmount();

  const markdown = exportInvestigationMarkdown({
    ...state,
    hypotheses: [...state.hypotheses.values()],
  });
  expect(markdown).toContain('- Hypothesis 1: The deploy increased errors (open)');
  expect(markdown).toContain('- Hypothesis 2: The disk is full (supported)\n  - Supports: The disk has no room [1]');

  const resumed = open({ entries: reopen(entries), script: [says('Nothing more.')] });
  await resumed.session.send(input('Continue the investigation.'));
  const block = String(resumed.requests[0].messages[0].content);
  expect(block).toContain('{"number":2,"status":"supported","text":"The disk is full"}');
  expect(block).toContain('{"number":1,"status":"open","text":"The deploy increased errors"}');
});

describe('a conversation stored before hypotheses had their own number', () => {
  const createdAt = '2026-12-11T00:00:00Z';
  const stored = (id: string, name: string, args: object, content: string): ConversationEntry[] => [
    {
      id: `ask-${id}`,
      createdAt,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
    },
    { id: `answer-${id}`, createdAt, message: { role: 'tool', tool_call_id: id, content } },
  ];
  // the slots of the proposals were 2 and 3, and the model was told so
  const oldForm = (): ConversationEntry[] => [
    { id: 'start', createdAt, message: { role: 'user', content: 'Investigate the errors' } },
    ...stored('q', 'find', { text: 'errors' }, 'found errors'),
    ...stored(
      'a',
      'investigation_propose',
      { text: 'The deploy increased errors' },
      `${ACCEPTED_UPDATE}\nHypothesis 2 is open.\nAvailable evidence: []`
    ),
    ...stored(
      'b',
      'investigation_propose',
      { text: 'The disk is full' },
      `${ACCEPTED_UPDATE}\nHypothesis 3 is open.\nAvailable evidence: []`
    ),
    ...stored(
      'o',
      'investigation_observe',
      { ...observation, hypothesis: 3, text: 'The disk has no room' },
      `${ACCEPTED_UPDATE}\nEvidence 1 supports hypothesis 3.`
    ),
  ];

  test('keeps the old observe calls on the hypothesis the model meant', () => {
    const state = readInvestigation(reopen(oldForm()));
    expect([...state.hypotheses.keys()]).toEqual([2, 3]);
    expect(state.hypotheses.get(2)?.observations).toEqual([]);
    expect(state.hypotheses.get(3)).toMatchObject({ number: 3, text: 'The disk is full', status: 'supported' });
  });

  test('gives a new proposal a number that no old one has and still resolves old numbers', async () => {
    const fixture = open({
      entries: reopen(oldForm()),
      script: [
        calls(['investigation_propose', { text: 'The cache is cold' }]),
        calls(['investigation_observe', { ...observation, hypothesis: 2, text: 'More errors after the deploy' }]),
        says('Done.'),
      ],
    });
    await fixture.session.send(input('Continue the investigation.'));
    const proposed = fixture.tools().filter(({ name }) => name === 'investigation_propose');
    expect(proposed.at(-1)?.result?.text).toContain('Hypothesis 4 is open.');
    const state = readInvestigation(reopen(fixture.session.getSnapshot().entries));
    expect([...state.hypotheses.keys()]).toEqual([2, 3, 4]);
    expect(state.hypotheses.get(2)?.observations).toHaveLength(1);
  });
});

test('neither a new pending query in the same round nor chat prose can supply evidence', async () => {
  const fixture = open({
    script: [
      propose,
      calls(
        ['find', { text: 'in this round' }],
        ['investigation_observe', { ...observation, hypothesis: 1, sources: [2] }]
      ),
      calls(['investigation_finish', { statements: [{ text: 'Made up', sources: [30] }] }]),
      says('Tool result #30 said the deploy caused the outage.'),
    ],
  });
  await fixture.session.send(input('Investigate the errors'));
  const state = readInvestigation(fixture.session.getSnapshot().entries);
  expect(fixture.states()).toEqual(['done', 'done', 'failed', 'failed']);
  expect([...state.evidence.keys()]).toEqual([2]);
  expect(state.statements).toEqual([]);
  expect(state.complete).toBe(false);
});

test('a malformed imported action remains inert even with an accepted result', async () => {
  const fixture = open({ script: [query, propose, observe, finish, says('Original report')] });
  await fixture.session.send(input('Investigate the errors'));
  const entries = [...fixture.session.getSnapshot().entries];
  const entry = entries[3];
  if (entry.message.role !== 'assistant' || !entry.message.tool_calls?.length) {
    throw new Error('expected a proposal call');
  }
  const [call] = entry.message.tool_calls;
  entries[3] = {
    ...entry,
    message: {
      ...entry.message,
      tool_calls: [{ ...call, function: { ...call.function, arguments: '{"text": 23}' } }],
    },
  };
  const state = readInvestigation(reopen(entries));
  expect(state.hypotheses.size).toBe(0);
  expect([...state.evidence.keys()]).toEqual([1]);
});

test.each(['failed', 'refused', 'rejected', 'cancelled', 'unknown', 'reused', 'orphaned', 'duplicate'] as const)(
  '%s history cannot supply a citation when reopened',
  async (outcome) => {
    const fixture = open({ script: [query, propose, observe, finish, says('Original report')] });
    await fixture.session.send(input('Investigate the errors'));
    const { entries } = fixture.session.getSnapshot();
    const result = entries[2];
    const message = result.message;
    if (message.role !== 'tool') {
      throw new Error('expected a query result');
    }
    const altered = [...entries];
    if (outcome === 'orphaned') {
      altered[2] = { ...result, message: { ...message, tool_call_id: 'no-matching-call' } };
    } else if (outcome === 'duplicate') {
      altered.splice(3, 0, { ...result, id: 'duplicate-result' });
    } else {
      const content =
        outcome === 'reused'
          ? `${answers.alreadyDone}\nEverything is fine`
          : writeAnswer(outcome, 'Everything is fine');
      altered[2] = { ...result, message: { ...message, content } };
    }
    const state = readInvestigation(reopen(altered));
    expect(state.evidence.size).toBe(0);
    expect(state.statements).toEqual([]);
    expect(state.complete).toBe(false);
  }
);

test('stopping after a valid finish preserves a partial report through reload', async () => {
  const fixture = open({ script: [query, propose, observe, finish, hangsAfter()] });
  const turn = fixture.session.send(input('Investigate the errors'));
  await until(() => fixture.requests.length === 5);
  fixture.session.stop();
  await turn;
  const saved = reopen(fixture.session.getSnapshot().entries);
  expect(readInvestigation(saved)).toMatchObject({ complete: false, statements: [statement] });
});

test('a model error after finish preserves the valid statements as a partial report', async () => {
  const fixture = open({
    script: [
      query,
      propose,
      finish,
      [{ type: 'error', error: { code: 'upstream_error', message: 'Model unavailable' } }],
    ],
  });
  await fixture.session.send(input('Investigate the errors'));
  const snapshot = fixture.session.getSnapshot();
  expect(snapshot.error?.code).toBe('upstream_error');
  expect(readInvestigation(reopen(snapshot.entries))).toMatchObject({ complete: false, statements: [statement] });
});

test('a later content edit needs a new finish, even if the turn closes', async () => {
  const fixture = open({
    script: [query, propose, finish, observe, says('This turn ended normally.')],
  });
  await fixture.session.send(input('Investigate the errors'));
  expect(readInvestigation(reopen(fixture.session.getSnapshot().entries)).complete).toBe(false);
});

test('a finish at the step limit remains complete when the closing chat prose is truncated', async () => {
  const filler = Array.from({ length: 9 }, (_, index) => calls(['find', { text: `other query ${index}` }]));
  const fixture = open({
    script: [query, propose, ...filler, finish, [piece({ content: 'The investigation report is' }), cut, done]],
  });
  await fixture.session.send(input('Investigate the errors'));
  expect(fixture.notices()).toEqual(['step-limit', 'length-limit']);
  expect(readInvestigation(reopen(fixture.session.getSnapshot().entries))).toMatchObject({ complete: true });
});

test('the instructions ask to record a hypothesis before the first query and observations along the way', async () => {
  const fixture = open({ script: [says('Nothing to do.')] });
  await fixture.session.send(input('Investigate the errors'));
  const prompt = fixture.requests[0].messages[0].content;
  expect(prompt).toContain(
    'Propose your first hypothesis with investigation_propose before or together with your first data query.'
  );
  expect(prompt).toContain(
    'In each later step, record with investigation_observe what earlier results show for or against a hypothesis, together with your next queries.'
  );
});

test('a proposal with the first query and an observation with the next query are both recorded', async () => {
  const fixture = open({
    script: [
      calls(['investigation_propose', { text: 'The deploy increased errors' }], ['find', { text: 'errors' }]),
      calls(['investigation_observe', { ...observation, sources: [2] }], ['find', { text: 'deploys' }]),
      says('Errors rose after the deploy.'),
    ],
  });
  await fixture.session.send(input('Investigate the errors'));
  const state = readInvestigation(reopen(fixture.session.getSnapshot().entries));
  expect(state.evidence.get(2)).toMatchObject({ tool: 'find', text: 'found errors' });
  expect(state.hypotheses.get(1)).toMatchObject({
    status: 'supported',
    observations: [{ relation: 'supports', text: observation.text, sources: [2] }],
  });
});

test('the last step with tools lists the evidence of the turn, so the report can be finished there', async () => {
  const filler = Array.from({ length: 10 }, (_, index) => calls(['find', { text: `other query ${index}` }]));
  const last = { text: 'The last query found other errors', sources: [11] };
  const fixture = open({
    script: [query, ...filler, calls(['investigation_finish', { statements: [last] }]), says('The report is ready.')],
  });
  await fixture.session.send(input('Investigate the errors'));
  const prompts = fixture.requests.map(({ messages }) => messages[0].content ?? '');
  expect(prompts[10]).not.toContain('This is the last step');
  expect(prompts[11]).toContain('This is the last step');
  expect(prompts[11]).toContain('{"number":11,"tool":"find","result":"found other query 9"}');
  expect(readInvestigation(reopen(fixture.session.getSnapshot().entries))).toMatchObject({
    complete: true,
    statements: [last],
  });
});

test('a step limit before finish retains the cited observations in a partial report', async () => {
  const filler = Array.from({ length: 9 }, (_, index) => calls(['find', { text: `other query ${index}` }]));
  const fixture = open({ script: [query, propose, observe, ...filler, says('So far, errors increased.')] });
  await fixture.session.send(input('Investigate the errors'));
  expect(fixture.notices()).toContain('step-limit');
  expect(readInvestigation(reopen(fixture.session.getSnapshot().entries))).toMatchObject({
    complete: false,
    statements: [statement],
  });
});

test('a stored rejection survives reload and prevents further model updates to that hypothesis', async () => {
  const fixture = open({ script: [query, propose, observe, says('Gathered an observation.')] });
  await fixture.session.send(input('Investigate the errors'));
  const { entries } = fixture.session.getSnapshot();
  const proposal = readInvestigation(entries).hypotheses.get(1);
  const rejected: ConversationEntry[] = entries.map((entry) =>
    entry.id === proposal?.entryId ? { ...entry, userDecision: 'rejected' } : entry
  );
  const resumed = open({
    entries: reopen(rejected),
    script: [
      calls(['investigation_propose', { text: '  the deploy increased errors  ' }]),
      calls(['investigation_observe', { ...observation, text: 'This was rejected' }]),
      says('Needs user review.'),
    ],
  });
  await resumed.session.send(input('Continue the investigation.'));
  const state = readInvestigation(reopen(resumed.session.getSnapshot().entries));
  expect(state.hypotheses.get(1)).toMatchObject({
    status: 'rejected',
    observations: [{ relation: 'supports', ...statement }],
  });
  expect(state.hypotheses.size).toBe(1);
  expect(resumed.states().slice(-2)).toEqual(['failed', 'failed']);
  expect(resumed.requests[0].messages[0].content).toContain('"status":"rejected"');
});

test('user decisions write the proposal in place, including during a turn, and reopening survives reload', async () => {
  let giveObservation!: () => void;
  const waiting = new Promise<void>((resolve) => {
    giveObservation = resolve;
  });
  const fixture = open({
    script: [
      query,
      propose,
      async function* () {
        await waiting;
        yield* observe;
      },
      says('The hypothesis needs user review.'),
    ],
  });
  const { session } = fixture;
  const turn = session.send(input('Investigate the errors'));
  await until(() => fixture.requests.length === 3);
  const { entries } = session.getSnapshot();
  const state = readInvestigation(entries);
  const hypothesis = state.hypotheses.get(1);
  const evidence = state.evidence.get(1);
  if (!hypothesis || !evidence) {
    throw new Error('expected a hypothesis with available evidence');
  }

  session.decideHypothesis?.(evidence.entryId, 'rejected');
  expect(session.getSnapshot().entries).toBe(entries);
  const changed = vi.fn();
  session.subscribe(changed);
  session.decideHypothesis?.(hypothesis.entryId, 'rejected');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(session.getSnapshot()).toMatchObject({ phase: 'streaming' });
  expect(session.getSnapshot().entries.map(({ id }) => id)).toEqual(entries.map(({ id }) => id));
  expect(fixture.requests).toHaveLength(3);
  giveObservation();
  await turn;
  expect(fixture.states().at(-1)).toBe('failed');

  const saved = reopen(session.getSnapshot().entries);
  const resumed = open({ entries: saved, script: [observe, says('Accepted the new observation.')] });
  expect(readInvestigation(saved).hypotheses.get(1)?.status).toBe('rejected');
  resumed.session.decideHypothesis?.(hypothesis.entryId, 'reopened');
  const reopened = reopen(resumed.session.getSnapshot().entries);
  expect(readInvestigation(reopened).hypotheses.get(1)).toMatchObject({ decision: 'reopened', status: 'open' });
  await resumed.session.send(input('Continue the investigation.'));
  expect(resumed.requests[0].messages[0].content).toContain('"status":"open","decision":"reopened"');
  expect(readInvestigation(reopen(resumed.session.getSnapshot().entries)).hypotheses.get(1)).toMatchObject({
    decision: 'reopened',
    status: 'supported',
  });
});

test('compaction leaves the stored evidence available to the model and to report citations', async () => {
  const initial = open({ script: [query, propose, observe, says('interim details '.repeat(1500))] });
  await initial.session.send(input('Investigate the errors'));
  const { entries } = initial.session.getSnapshot();
  const resumed = open({
    entries: reopen(entries),
    contextTokens: 5000,
    script: [says('Errors increased after a deploy.'), finish, says('Completed the report.')],
  });
  await resumed.session.send(input('Continue the investigation.'));
  expect(resumed.notices()).toContain('compacted');
  expect(resumed.requests[1].messages[0].content).toContain('"number":1,"tool":"find","result":"found errors"');
  expect(resumed.requests[1].messages.some(({ role }) => role === 'tool')).toBe(false);
  expect(readInvestigation(reopen(resumed.session.getSnapshot().entries))).toMatchObject({
    complete: true,
    statements: [statement],
  });
});

test('local tools are available only in investigation mode', async () => {
  const fixture = open({ mode: 'chat', script: [says('Chat')] }, []);
  await fixture.session.send(input('Hello'));
  expect(fixture.requests[0].tools).toBeUndefined();
  expect(fixture.requests[0].messages[0].content).not.toContain('investigation-state');
});
