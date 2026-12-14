import { describe, expect, test, vi } from 'bun:test';
import { findMismatch } from '../../agent/schema';
import { parseToolDisplay, type ToolResult, type WriteTool } from '../../contracts';
import { ToolFailure } from '../query/request';
import { testContext, testMarks, withoutTimes } from '../query/testGrafana';
import {
  changed,
  fakeAlerting,
  findTool,
  LOST,
  readRecorded,
  requestsOf,
  type Exchange,
  type FakeAlerting,
} from './testAlerting';

const CREATE = {
  title: 'Scrape target up',
  folder: 'Payments alerts',
  datasource: 'lab-prometheus',
  query: 'up',
  operator: '>',
  threshold: 0.5,
  interval: '10s',
  pending_period: '0s',
  labels: { severity: 'warning' },
  summary: 'A target answers',
  contact_point: 'ops hook',
};
const SQL = 'SELECT region, count(*) AS orders\nFROM public.orders\nGROUP BY 1';
const CREATE_SQL = {
  title: 'Orders by region',
  folder: 'f-u11',
  datasource: 'lab-postgres-reader',
  query: SQL,
  operator: '>=',
  threshold: 100,
  reducer: 'max',
};
const UPDATE = {
  uid: '046153d53c5bfd38',
  threshold: 2,
  operator: '<',
  labels: { severity: '', team: 'pay' },
  pending_period: '90s',
  interval: '20s',
};
const RENAME = { uid: UPDATE.uid, title: 'Mine' };

const isRule = ({ method, path }: Exchange) => method === 'GET' && path.includes('/alertrules/');
const isSequences = ({ path }: Exchange) => path.includes('/rulesequences');
const isWrite = ({ method, path }: Exchange) => method !== 'GET' && !/dryRun=All$|\/eval$/.test(path);

/** The answer of the test run is one for another query, and only its form counts. */
const SQL_TESTED = [...readRecorded('create-sql'), readRecorded('create')[2]];
const testRuns = ({ sent }: FakeAlerting) => sent.filter(({ path }) => path === '/api/v1/eval').length;

function setUp(name: string, exchanges: Exchange[], marks = testMarks()) {
  const client = fakeAlerting(exchanges);
  return { client, tool: findTool<WriteTool>(client, name, marks), context: testContext() };
}

/** One call in one turn, as the loop makes it after the user approved the card. */
async function approveAndRun({ tool, context }: ReturnType<typeof setUp>, args: object): Promise<ToolResult> {
  await tool.preview(args, context);
  return tool.execute(args, context);
}

/** Changes the answers that `matches` picks, from the `from`th on. */
function alter(
  exchanges: Exchange[],
  matches: (exchange: Exchange) => boolean,
  path: string[],
  next: unknown,
  from = 0
) {
  let seen = 0;
  return exchanges.map((exchange) =>
    matches(exchange) && seen++ >= from ? changed(exchange, ['answer', ...path], next) : exchange
  );
}

const lines = (changes: Array<{ setting: string; before: string | null; after: string | null }>) =>
  Object.fromEntries(changes.map(({ setting, before, after }) => [setting, [before, after]]));

test.each([
  ['create_alert_rule', CREATE],
  ['create_alert_rule', CREATE_SQL],
  ['update_alert_rule', UPDATE],
])('the loop takes every parameter of %s', (name, args) => {
  expect(findMismatch(args, setUp(name, []).tool.parameters)).toBeUndefined();
});

describe('create_alert_rule', () => {
  test('shows every setting, and sends exactly what the dry run checked', async () => {
    const recorded = readRecorded('create');
    const { client, tool, context } = setUp('create_alert_rule', recorded);
    const card = await tool.preview(CREATE, context);
    expect(client.writes()).toEqual([]);
    expect(lines(card.changes)).toEqual({
      title: [null, 'Scrape target up'],
      folder: [null, '"Payments alerts" (uid "f-u11")'],
      'evaluation group': [null, 'none, the rule has its own interval'],
      'evaluated every': [null, '10s'],
      fires: [null, 'at once'],
      paused: [null, 'no'],
      'data source of "A"': [null, 'data source "Prometheus" (type "prometheus", uid "lab-prometheus")'],
      'query "A"': [null, 'up'],
      'time range of "A"': [null, 'last 10m'],
      'settings of "A"': [
        null,
        '{"editorMode":"code","instant":false,"intervalMs":1000,"maxDataPoints":43200,"range":true}',
      ],
      condition: [null, 'the last value of a series is > 0.5'],
      'without data': [null, 'NoData'],
      'when the query fails': [null, 'Error'],
      'label "severity"': [null, 'warning'],
      'annotation "summary"': [null, 'A target answers'],
      notifications: [null, 'to the contact point "ops hook"'],
      test: [null, 'In a test run the condition was true for 4 of 4 series.'],
    });

    const result = await tool.execute(CREATE, context);
    expect(result.isError).toBe(false);
    expect(parseToolDisplay(result.display)).toBeDefined();
    const [, dryRun, , write] = client.sent;
    expect(write.body).toEqual(dryRun.body);
    expect(client.writes()).toEqual([`POST ${recorded[3].path}`]);
    const { metadata } = write.body as { metadata: { name: string } };
    expect(card.target).toContain(`(new uid "${metadata.name}")`);
    expect(result.text).toContain(`"${metadata.name}"`);
    // only the uid is another one than in the recording
    expect(write.body).toEqual(changed(recorded[3].body, ['metadata', 'name'], metadata.name));
  });

  test('does not run SQL on a source without a mark, and says so', async () => {
    const confirmUnseen = vi.fn<() => Promise<void>>();
    const { client, tool, context } = setUp('create_alert_rule', readRecorded('create-sql'), {
      ...testMarks(),
      confirmUnseen,
    });
    const { changes } = await tool.preview(CREATE_SQL, context);
    expect(lines(changes)).toMatchObject({
      'query "A"': [null, SQL],
      test: [null, expect.stringMatching(/was not tested: this session could not confirm a current read-only mark/)],
    });
    expect(testRuns(client)).toBe(0);
    expect(confirmUnseen).not.toHaveBeenCalled();
  });

  test('tests SQL on a marked source, with the proof of the mark as the last step before the query', async () => {
    const marks = testMarks(() => [CREATE_SQL.datasource]);
    const confirmUnseen = vi.fn<() => Promise<void>>(async () => {
      expect(client.sent.at(-1)?.path).toMatch(/dryRun=All$/);
    });
    const { client, tool, context } = setUp('create_alert_rule', SQL_TESTED, { ...marks, confirmUnseen });
    const { changes } = await tool.preview(CREATE_SQL, context);
    expect(confirmUnseen).toHaveBeenCalledWith(expect.objectContaining({ uid: CREATE_SQL.datasource }), context.signal);
    expect(lines(changes).test[1]).toContain('In a test run');
    expect(client.sent.at(-1)?.path).toBe('/api/v1/eval');
  });

  test('without the proof no query runs, and the card still appears and says why', async () => {
    const marks = testMarks(() => [CREATE_SQL.datasource]);
    const confirmUnseen = () => Promise.reject(new ToolFailure('Nothing ran. Make the call again for approval.'));
    const run = setUp('create_alert_rule', SQL_TESTED, { ...marks, confirmUnseen });
    const { changes } = await run.tool.preview(CREATE_SQL, run.context);
    expect(lines(changes).test[1]).toMatch(/was not tested: .*could not be confirmed/);
    expect(lines(changes).test[1]).not.toContain('Make the call again');
    await expect(run.tool.execute(CREATE_SQL, run.context)).resolves.toMatchObject({
      isError: false,
      text: expect.stringContaining('was not tested'),
    });
    expect(testRuns(run.client)).toBe(0);
  });

  test('a turn that was stopped during the proof gets no card', async () => {
    const turn = new AbortController();
    const marks = testMarks(() => [CREATE_SQL.datasource]);
    const confirmUnseen = async () => {
      turn.abort(new Error('stopped'));
      throw new ToolFailure('Nothing ran.');
    };
    const { client, tool } = setUp('create_alert_rule', SQL_TESTED, { ...marks, confirmUnseen });
    await expect(tool.preview(CREATE_SQL, testContext({ signal: turn.signal }))).rejects.toThrow('stopped');
    expect(testRuns(client)).toBe(0);
  });

  test('a query language that cannot write needs no proof', async () => {
    const confirmUnseen = vi.fn<() => Promise<void>>();
    const marks = { ...testMarks(), confirmUnseen };
    const { client, tool, context } = setUp('create_alert_rule', readRecorded('create'), marks);
    await tool.preview(CREATE, context);
    expect(testRuns(client)).toBe(1);
    expect(confirmUnseen).not.toHaveBeenCalled();
  });

  test('a folder lookup must return the requested UID', async () => {
    const exchanges = alter(readRecorded('create-sql'), ({ path }) => path === '/api/folders/f-u11', ['uid'], 'other');
    const run = setUp('create_alert_rule', exchanges);
    await expect(run.tool.preview(CREATE_SQL, run.context)).rejects.toThrow('a folder in a form');
    expect(run.client.sent).toHaveLength(1);
    expect(run.client.writes()).toEqual([]);
  });

  test.each([
    ['create-wrong-query', { query: 'rate(up' }, /failed in a test run: .*unclosed left parenthesis/],
    ['create-wrong-receiver', { contact_point: 'nobody' }, /receiver nobody does not exist/],
    ['create-viewer', {}, /status 403.*may not have the right/],
  ])('%s: there is no card', async (name, args, message) => {
    const { client, tool, context } = setUp('create_alert_rule', readRecorded(name));
    await expect(tool.preview({ ...CREATE, ...args }, context)).rejects.toThrow(message);
    expect(client.writes()).toEqual([]);
    await expect(tool.execute({ ...CREATE, ...args }, context)).resolves.toMatchObject({ isError: true });
    expect(client.writes()).toEqual([]);
  });

  test('says which folders there are', async () => {
    const { tool, context } = setUp('create_alert_rule', readRecorded('rules-wrong-folder'));
    await expect(tool.preview({ ...CREATE, folder: 'Nope' }, context)).rejects.toThrow(
      'There is no folder "Nope". Send the uid of one of these: "Lab"'
    );
  });

  test.each([
    [{ datasource: 'lab-testdata' }, /only for Prometheus, Loki and SQL/],
    [{ datasource: 'lab-tempo' }, /only for Prometheus, Loki and SQL/],
    [{ datasource: 'nope' }, /nope/],
    [{ query: ' ' }, /query is empty/],
    [{ query: 'up{job="$job"}' }, /variable/],
    [{ title: '' }, /title is empty/],
    [{ title: 'a'.repeat(200) }, /limit is 190/],
    [{ title: 'a\nb' }, /one line/],
    [{ interval: '5 minutes' }, /interval is not a duration/],
    [{ interval: '0s' }, /interval is not a duration/],
    [{ window: '0s' }, /window is not a duration/],
    [{ labels: { __grafana_origin: 'x' } }, /belongs to Grafana/],
    [{ labels: { alertname: 'x' } }, /belongs to Grafana/],
    [{ title: 'a\u200bb' }, /invisible character \\u200b/],
    [{ query: 'up\u202e' }, /invisible character \\u202e/],
    [{ summary: 'a\u200bb' }, /invisible character/],
    [{ description: 'a\u200bb' }, /invisible character/],
    [{ contact_point: 'a\u200bb' }, /invisible character/],
    [{ labels: { a: 'a\u200bb' } }, /invisible character/],
    [{ labels: { 'a\u200bb': 'a' } }, /invisible character/],
  ])('refuses %j without a request', async (args, message) => {
    const { client, tool, context } = setUp('create_alert_rule', []);
    await expect(tool.preview({ ...CREATE, ...args }, context)).rejects.toThrow(message);
    expect(client.sent).toEqual([]);
  });

  test('refuses when Grafana would store something else', async () => {
    const exchanges = alter(readRecorded('create'), ({ path }) => path.endsWith('dryRun=All'), ['spec', 'for'], '5m');
    const { tool, context } = setUp('create_alert_rule', exchanges);
    await expect(tool.preview(CREATE, context)).rejects.toThrow('"spec.for": nothing would become "5m"');
  });

  test('a lost answer of the write rejects', async () => {
    const exchanges = readRecorded('create').map((exchange) =>
      isWrite(exchange) ? { ...exchange, status: LOST } : exchange
    );
    await expect(approveAndRun(setUp('create_alert_rule', exchanges), CREATE)).rejects.toMatchObject({
      outcomeUnknown: true,
    });
  });
});

describe('update_alert_rule', () => {
  test('shows what changes beside the condition as it is, and sends only the changes for this version', async () => {
    const recorded = readRecorded('update');
    const { client, tool, context } = setUp('update_alert_rule', recorded);
    const { target, changes } = await tool.preview(UPDATE, context);
    expect(client.writes()).toEqual([]);
    expect(target).toBe('Alert rule "Scrape target up" (uid "046153d53c5bfd38")');
    const card = lines(changes);
    expect(card).toMatchObject({
      'evaluated every': ['10s', '20s'],
      fires: ['at once', 'after the condition was true for 1m30s'],
      'query "A"': ['up', 'up'],
      condition: ['the last value of a series is > 0.5', 'the last value of a series is < 2'],
      'label "team"': [null, 'pay'],
      'label "severity"': ['warning', null],
    });
    expect(Object.keys(card)).not.toContain('title');

    await expect(tool.execute(UPDATE, context)).resolves.toMatchObject({ isError: false });
    expect(withoutTimes(client.sent)).toEqual(withoutTimes(requestsOf(recorded)));
    expect(client.sent[7].body).toEqual({
      metadata: { uid: '7201c077-f673-4875-afd3-dab2ad8ab911', resourceVersion: '1' },
      spec: {
        trigger: { interval: '20s' },
        for: '1m30s',
        labels: { severity: null, team: 'pay' },
        expressions: { C: { model: { conditions: [{ evaluator: { type: 'lt', params: [2] } }] } } },
      },
    });
  });

  test('changes simple settings of a rule with other queries in a group', async () => {
    const uid = 'fg6ysxyq02l8gc';
    const args = { uid, title: 'Grouped one, renamed', paused: true };
    const run = setUp('update_alert_rule', readRecorded('update-grouped'));
    await expect(approveAndRun(run, args)).resolves.toMatchObject({ isError: false });
    expect(run.client.sent.at(-1)?.body).toMatchObject({ spec: { title: args.title, paused: true } });

    const other = setUp('update_alert_rule', readRecorded('update-grouped'));
    await expect(other.tool.preview({ uid, threshold: 4 }, other.context)).rejects.toThrow('another structure');
    expect(other.client.writes()).toEqual([]);
  });

  test('refuses the interval of a rule in a group', async () => {
    const { client, tool, context } = setUp('update_alert_rule', readRecorded('update-grouped-interval'));
    await expect(tool.preview({ uid: 'fg6ysxyq02l8gc', interval: '5m' }, context)).rejects.toThrow(
      'The interval belongs to the evaluation group "g1"'
    );
    expect(client.sent.every(({ method }) => method === 'GET')).toBe(true);
  });

  test('refuses a change that changes nothing, also when every parameter is empty', async () => {
    const empty = { uid: UPDATE.uid, title: '', query: '', interval: '', labels: {}, summary: '', contact_point: '' };
    for (const args of [{ uid: UPDATE.uid, threshold: 0.5 }, empty]) {
      const { tool, context } = setUp('update_alert_rule', readRecorded('update'));
      await expect(tool.preview(args, context)).rejects.toThrow('nothing to change');
    }
  });

  test('does not overwrite a rule that changed after the card', async () => {
    const run = setUp('update_alert_rule', readRecorded('update-race'));
    await expect(approveAndRun(run, RENAME)).resolves.toMatchObject({
      isError: true,
      text: expect.stringMatching(/^Nothing was changed\. Somebody changed this rule.*get_alert_rule/),
    });
    expect(run.client.writes()).toEqual([]);
  });

  test('a conflict at the write is an error that tells to read the rule again', async () => {
    const exchanges = readRecorded('update').map((exchange) =>
      isWrite(exchange) ? { ...exchange, status: 409, answer: { message: 'conflict' } } : exchange
    );
    await expect(approveAndRun(setUp('update_alert_rule', exchanges), UPDATE)).resolves.toMatchObject({
      isError: true,
      text: expect.stringContaining('Read it again with get_alert_rule'),
    });
  });

  test('refuses when Grafana would store something else', async () => {
    const exchanges = alter(readRecorded('update'), ({ method }) => method === 'PATCH', ['spec', 'trigger'], {
      interval: '10s',
    });
    const { tool, context } = setUp('update_alert_rule', exchanges);
    await expect(tool.preview(UPDATE, context)).rejects.toThrow('"spec.trigger.interval": "20s" would become "10s"');
  });

  test('a viewer gets no card', async () => {
    const { tool, context } = setUp('update_alert_rule', readRecorded('update-viewer'));
    await expect(tool.preview({ uid: UPDATE.uid, title: 'v' }, context)).rejects.toThrow('status 403');
  });

  test('shows hidden characters of the stored rule', async () => {
    const hostile = 'up # \u202eevil\u200b\n| end';
    const exchanges = alter(readRecorded('update'), isRule, ['spec', 'title'], hostile);
    const { tool, context } = setUp(
      'update_alert_rule',
      alter(exchanges, ({ path }) => path.endsWith('All'), ['spec', 'title'], hostile)
    );
    const card = await tool.preview(UPDATE, context);
    expect(JSON.stringify(card)).not.toMatch(/[\u200b\u202e]/);
    const remove = setUp('delete_alert_rule', exchanges);
    const { changes } = await remove.tool.preview({ uid: UPDATE.uid }, remove.context);
    expect(lines(changes).title).toEqual(['up # \\u202eevil\\u200b\n| end', null]);
  });
});

describe('delete_alert_rule', () => {
  const ORDERS = { uid: 'de9b9f5d1a1b04d4' };

  test('shows the whole rule and deletes it', async () => {
    const recorded = readRecorded('delete');
    const { client, tool, context } = setUp('delete_alert_rule', recorded);
    const { changes } = await tool.preview(ORDERS, context);
    expect(changes.every(({ after }) => after === null)).toBe(true);
    expect(lines(changes)).toMatchObject({ title: ['Orders by region', null], 'query "A"': [SQL, null] });
    expect(client.writes()).toEqual([]);
    await expect(tool.execute(ORDERS, context)).resolves.toMatchObject({
      isError: false,
      text: 'The alert rule "de9b9f5d1a1b04d4" was deleted.',
    });
    expect(client.sent).toEqual(requestsOf(recorded));
  });

  test('does not delete a rule that changed after the card', async () => {
    const run = setUp('delete_alert_rule', readRecorded('delete-race'));
    await expect(approveAndRun(run, { uid: UPDATE.uid })).resolves.toMatchObject({ isError: true });
    expect(run.client.writes()).toEqual([]);
  });

  test('a read naming a different rule gives no approval card', async () => {
    const run = setUp('delete_alert_rule', alter(readRecorded('delete'), isRule, ['metadata', 'name'], 'other'));
    await expect(run.tool.preview(ORDERS, run.context)).rejects.toThrow('the rule "other" instead of');
    expect(run.client.sent).toHaveLength(1);
    expect(run.client.writes()).toEqual([]);
  });

  test('identifies a replacement in the delete response and asks the user to reconcile', async () => {
    const run = setUp('delete_alert_rule', alter(readRecorded('delete'), isWrite, ['metadata', 'uid'], 'replacement'));
    const result = await approveAndRun(run, ORDERS);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(
      /Grafana deleted rule .*immutable UID "replacement".*approval was for immutable UID "b899cdd1-80a6-45f3-b356-88d16dfaab71".*Check the deletion with the user/
    );
    expect(run.client.writes()).toHaveLength(1);
  });

  test('reports a deletion of the same rule in a version that nobody approved', async () => {
    const path = ['metadata', 'resourceVersion'];
    const run = setUp('delete_alert_rule', alter(readRecorded('delete'), isWrite, path, '7'));
    await expect(approveAndRun(run, ORDERS)).resolves.toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /^Grafana deleted rule .*UID "(b899cdd1-80a6-45f3-b356-88d16dfaab71)", version "7"\)\. The approval was for immutable UID "\1", version "1"/
      ),
    });
    expect(run.client.writes()).toHaveLength(1);
  });

  test('does not delete another rule that got the same uid', async () => {
    const run = setUp('delete_alert_rule', alter(readRecorded('delete'), isRule, ['metadata', 'uid'], 'another', 1));
    await expect(approveAndRun(run, ORDERS)).resolves.toMatchObject({ isError: true });
    expect(run.client.writes()).toEqual([]);
  });

  test.each<[string, string, object]>([
    ['delete_alert_rule', 'delete', ORDERS],
    ['update_alert_rule', 'update', UPDATE],
  ])('%s reads the rule last, so one that was replaced during the scan stays', async (name, recording, args) => {
    const recorded = readRecorded(recording);
    const pages = recorded.filter(isSequences).flatMap((page) => {
      const first = changed(page, ['answer', 'metadata', 'continue'], 'next');
      return [first, { ...page, path: `${page.path}&continue=next` }];
    });
    const run = setUp(name, [...recorded.filter((exchange) => !isSequences(exchange)), ...pages]);
    const { get } = run.client;
    let scans = 0;
    run.client.get = async (path, signal) => {
      const answer = await get(path, signal);
      scans += path.endsWith('continue=next') ? 1 : 0;
      // the second scan is the one after the approval
      return scans === 2 && path.includes('/alertrules/') ? changed(answer, ['metadata', 'uid'], 'replaced') : answer;
    };
    await expect(approveAndRun(run, args)).resolves.toMatchObject({
      isError: true,
      text: expect.stringMatching(/^Nothing was changed\. Somebody changed this rule/),
    });
    expect(run.client.writes()).toEqual([]);
  });

  test('a refusal of Grafana is an error, and a missing rule gives no card', async () => {
    const exchanges = readRecorded('delete-viewer');
    const card = [...exchanges.slice(0, 2), ...readRecorded('update').slice(2, 3), ...exchanges];
    await expect(approveAndRun(setUp('delete_alert_rule', card), { uid: UPDATE.uid })).resolves.toMatchObject({
      isError: true,
      text: expect.stringContaining('status 403'),
    });
    const missing = setUp('delete_alert_rule', readRecorded('rule-missing'));
    await expect(missing.tool.preview({ uid: 'nope' }, missing.context)).rejects.toThrow('There is no Grafana-managed');
  });
});

describe('what Grafana would store is not what was asked', () => {
  const isDryRun = ({ path }: Exchange) => path.endsWith('dryRun=All');
  const GROUPED = { uid: 'fg6ysxyq02l8gc', title: 'Grouped one, renamed', paused: true };
  const annotation = ['metadata', 'annotations', 'grafana.app/folder'];

  test.each<[string, string, object, string[], unknown, string]>([
    ['create_alert_rule', 'create', CREATE, annotation, 'other', '"folder": "f-u11" would become "other"'],
    ['update_alert_rule', 'update', UPDATE, annotation, 'other', '"folder": "f-u11" would become "other"'],
    ['create_alert_rule', 'create', CREATE, ['metadata', 'name'], 'other', 'the rule "other" instead of'],
    ['update_alert_rule', 'update', UPDATE, ['metadata', 'name'], 'other', 'the rule "other" instead of'],
    [
      'update_alert_rule',
      'update-grouped',
      GROUPED,
      ['metadata', 'labels', 'grafana.com/group'],
      'g2',
      '"metadata.labels.grafana.com/group": "g1" would become "g2"',
    ],
    // the card has no line for it
    [
      'update_alert_rule',
      'update-grouped',
      GROUPED,
      ['spec', 'expressions', 'A', 'model', 'datasource'],
      undefined,
      '"spec.expressions.A.model.datasource"',
    ],
    ['create_alert_rule', 'create', CREATE, ['spec', 'trigger', 'other'], 1, '"spec.trigger.other": nothing would'],
    ['create_alert_rule', 'create', CREATE, ['spec', 'other'], {}, '"spec.other": nothing would become "{}"'],
  ])('%s with %s %j: %j as %j gives no card', async (name, recording, args, path, value, message) => {
    const exchanges = alter(readRecorded(recording), isDryRun, path, value);
    const { client, tool, context } = setUp(name, exchanges);
    await expect(tool.preview(args, context)).rejects.toThrow(message);
    expect(client.writes()).toEqual([]);
  });

  test('a difference in the contact point shows no address', async () => {
    const path = ['spec', 'notificationSettings', 'receiver'];
    const exchanges = alter(readRecorded('update'), isDryRun, path, 'oncall@example.com');
    const { tool, context } = setUp('update_alert_rule', exchanges);
    await expect(tool.preview(UPDATE, context)).rejects.toThrow('"ops hook" would become "[address omitted]"');
  });

  test('a patch must return the instance from the approval in its dry run and its committed response', async () => {
    const path = ['metadata', 'uid'];
    const before = setUp('update_alert_rule', alter(readRecorded('update'), isDryRun, path, 'other'));
    await expect(before.tool.preview(UPDATE, before.context)).rejects.toThrow('another instance');
    expect(before.client.writes()).toEqual([]);
    const after = setUp('update_alert_rule', alter(readRecorded('update'), isWrite, path, 'other'));
    await expect(approveAndRun(after, UPDATE)).rejects.toMatchObject({ outcomeUnknown: true });
    expect(after.client.writes()).toHaveLength(1);
  });

  test.each<[string, string, object, string]>([
    ['create_alert_rule', 'create', CREATE, '10s'],
    ['update_alert_rule', 'update', UPDATE, '20s'],
  ])('%s compares the answer to its write too', async (name, recording, args, interval) => {
    const exchanges = alter(readRecorded(recording), isWrite, ['spec', 'trigger', 'interval'], '5m');
    const run = setUp(name, exchanges);
    const result = await approveAndRun(run, args);
    expect(result).toEqual(
      expect.objectContaining({
        isError: true,
        text: expect.stringContaining(
          `not store it as asked. "spec.trigger.interval": "${interval}" became "5m". Read`
        ),
      })
    );
    expect(result.text).toMatch(/the rule "[0-9a-f]{16}" with get_alert_rule/);
    expect(run.client.writes()).toHaveLength(1);
  });

  test('refuses a change of paused alone, which Grafana does not store', async () => {
    const { client, tool, context } = setUp('update_alert_rule', readRecorded('update'));
    await expect(tool.preview({ uid: UPDATE.uid, paused: true }, context)).rejects.toThrow('does not store a change');
    expect(client.sent.every(({ method }) => method === 'GET')).toBe(true);
  });
});

test('changes the query of a stored Loki rule, where Grafana repeats the type of the query', async () => {
  const args = {
    uid: 'e9ca1da266eacddd',
    query: 'sum(count_over_time({env="lab"}[10m]))',
    window: '20m',
    reducer: 'max',
    interval: '2m',
  };
  const recorded = readRecorded('update-loki');
  const run = setUp('update_alert_rule', recorded);
  await expect(approveAndRun(run, args)).resolves.toMatchObject({ isError: false });
  expect(withoutTimes(run.client.sent)).toEqual(withoutTimes(requestsOf(recorded)));
});

describe('the test run of the query', () => {
  const run = (results: unknown) => {
    const exchanges = alter(readRecorded('create'), ({ path }) => path === '/api/v1/eval', ['results'], results);
    const { tool, context } = setUp('create_alert_rule', exchanges);
    return tool.preview(CREATE, context);
  };
  const ok = { status: 200, frames: [] };
  const broken = { error: 'C is broken', frames: [] };

  test.each<[string, object, RegExp]>([
    ['an error of C behind a missing A', { B: ok, C: broken }, /A has no result.*; C: "C is broken"/],
    ['an error of C behind a missing B', { A: ok, C: broken }, /B has no result.*; C: "C is broken"/],
    ['a missing A', { B: ok, C: ok }, /A has no result/],
    ['a missing B', { A: ok, C: ok }, /B has no result/],
    ['a missing C', { A: ok, B: ok }, /C has no result/],
    ['a result without frames', { A: ok, B: {}, C: ok }, /B has no result/],
    [
      'values that cannot be read',
      { A: ok, B: ok, C: { ...ok, frames: [{ schema: { refId: 'C' }, data: {} }] } },
      /form that this tool does not know/,
    ],
  ])('%s gives no card', async (_, results, message) => {
    await expect(run(results)).rejects.toThrow(message);
  });

  test.each(['A', 'B', 'C'])(
    'requires numeric status 200 and matching frame IDs for %s inside HTTP 200',
    async (refId) => {
      for (const status of [500, 201, '200', undefined]) {
        await expect(run({ A: ok, B: ok, C: ok, [refId]: { frames: [], status } })).rejects.toThrow(
          new RegExp(refId + ' .*status')
        );
      }
      const frame = { schema: { refId: 'other' }, data: { values: [] } };
      await expect(run({ A: ok, B: ok, C: ok, [refId]: { ...ok, frames: [frame] } })).rejects.toThrow(
        refId + ' has a frame'
      );
    }
  );

  test('an answer without results gives no card, and no data is not an error', async () => {
    await expect(run([])).rejects.toThrow('form that this tool does not know');
    const { changes } = await run({
      A: ok,
      B: ok,
      C: { ...ok, frames: [{ schema: { refId: 'C' }, data: { values: [] } }] },
    });
    expect(lines(changes).test[1]).toContain('found no data');
  });
});

describe('a contact point whose name is an address', () => {
  const args = { ...CREATE, contact_point: 'oncall@example.com' };

  test('stands in the card, and not in the refusal of Grafana', async () => {
    const path = ['spec', 'notificationSettings', 'receiver'];
    const exchanges = alter(
      readRecorded('create'),
      ({ path: to }) => to.includes('/alertrules'),
      path,
      args.contact_point
    );
    const { tool, context } = setUp('create_alert_rule', exchanges);
    const { changes } = await tool.preview(args, context);
    expect(lines(changes).notifications).toEqual([null, 'to the contact point "oncall@example.com"']);
    await expect(tool.execute(args, context)).resolves.toMatchObject({ isError: false });

    const refusal = { message: 'receiver oncall@example.com (https://hooks.example.com/in) does not exist' };
    const refused = readRecorded('create-wrong-receiver').map((exchange) =>
      exchange.status === 403 ? { ...exchange, answer: refusal } : exchange
    );
    const other = setUp('create_alert_rule', refused);
    await expect(other.tool.preview(args, other.context)).rejects.toThrow(
      'status 403: "receiver [address omitted] ([address omitted]) does not exist"'
    );
  });
});

describe('a rule that somebody else owns', () => {
  const mark = (path: string[], value: unknown) => (exchanges: Exchange[], from: number) =>
    alter(exchanges, isRule, path, value, from);
  const MARKS: Array<[string, RegExp, ReturnType<typeof mark>]> = [
    ['provenance file', /provenance "file"/, mark(['metadata', 'annotations', 'grafana.com/provenance'], 'file')],
    ['provenance api', /provenance "api"/, mark(['metadata', 'annotations', 'grafana.com/provenance'], 'api')],
    ['managedBy', /managed by "repo"/, mark(['metadata', 'annotations', 'grafana.app/managedBy'], 'repo')],
    ['managerId', /managed by "x"/, mark(['metadata', 'annotations', 'grafana.app/managerId'], 'x')],
    ['the origin label', /"__grafana_origin"/, mark(['spec', 'labels', '__grafana_origin'], 'plugin/some-app')],
    ['an unknown annotation', /"grafana.app\/new"/, mark(['metadata', 'annotations', 'grafana.app/new'], 'x')],
    ['an unknown label', /"grafana.app\/owner"/, mark(['metadata', 'labels', 'grafana.app/owner'], 'x')],
    ['an owner reference', /"ownerReferences"/, mark(['metadata', 'ownerReferences'], [{}])],
    [
      'a rule sequence',
      /member of the rule sequence "seq"/,
      (exchanges, from) => {
        const items = [
          {
            metadata: { name: 'seq' },
            spec: { recordingRules: [{ name: 'r' }], alertRules: [{ name: 'x' }, { name: UPDATE.uid }] },
          },
        ];
        return alter(exchanges, isSequences, ['items'], items, from);
      },
    ],
    [
      'sequences that cannot be read',
      /not known whether it belongs to a rule sequence/,
      (exchanges, from) => {
        let seen = 0;
        return exchanges.map((exchange) =>
          isSequences(exchange) && seen++ >= from ? { ...exchange, status: 403, answer: {} } : exchange
        );
      },
    ],
  ];
  const CALLS: Array<[string, string, object]> = [
    ['update_alert_rule', 'update', UPDATE],
    ['delete_alert_rule', 'update', { uid: UPDATE.uid }],
  ];

  test.each(CALLS.flatMap((call) => MARKS.map((marked) => [...call, ...marked] as const)))(
    '%s with %s %j is refused before the card: %s',
    async (name, recording, args, _, reason, alterRule) => {
      const { client, tool, context } = setUp(name, alterRule(readRecorded(recording), 0));
      await expect(tool.preview(args, context)).rejects.toThrow(reason);
      expect(client.sent.every(({ method }) => method === 'GET')).toBe(true);
    }
  );

  test.each(CALLS.flatMap((call) => MARKS.map((marked) => [...call, ...marked] as const)))(
    '%s with %s %j is refused right before the write: %s',
    async (name, recording, args, _, reason, alterRule) => {
      const run = setUp(name, alterRule(readRecorded(recording), 1));
      const result = await approveAndRun(run, args);
      expect(result).toEqual(
        expect.objectContaining({ isError: true, text: expect.stringMatching(/^Nothing was changed\./) })
      );
      expect(result.text).toMatch(reason);
      expect(run.client.writes()).toEqual([]);
    }
  );

  const UNREADABLE: Array<[string, (exchange: Exchange) => boolean, string[], unknown]> = [
    ['the labels of the metadata', isRule, ['metadata', 'labels'], []],
    ['the annotations', isRule, ['metadata', 'annotations'], 'x'],
    ['a provenance', isRule, ['metadata', 'annotations', 'grafana.com/provenance'], { name: 'file' }],
    ['an empty provenance', isRule, ['metadata', 'annotations', 'grafana.com/provenance'], null],
    ['a manager', isRule, ['metadata', 'annotations', 'grafana.app/managedBy'], false],
    ['the folder', isRule, ['metadata', 'annotations', 'grafana.app/folder'], undefined],
    ['the labels of the rule', isRule, ['spec', 'labels'], [{ __grafana_origin: 'plugin/x' }]],
    ['the notifications', isRule, ['spec', 'notificationSettings'], 'x'],
    ['paused', isRule, ['spec', 'paused'], 'yes'],
    ['the list of sequences', isSequences, ['items'], {}],
    ['a missing list of sequences', isSequences, ['items'], undefined],
    ['a sequence', isSequences, ['items'], ['x']],
    ['a sequence without a name', isSequences, ['items'], [{ spec: { recordingRules: [] } }]],
    ['the content of a sequence', isSequences, ['items'], [{ metadata: { name: 's' }, spec: 'x' }]],
    ['a sequence without members', isSequences, ['items'], [{ metadata: { name: 's' }, spec: {} }]],
    [
      'the members of a sequence',
      isSequences,
      ['items'],
      [{ metadata: { name: 's' }, spec: { recordingRules: [{ name: 'r' }], alertRules: { name: UPDATE.uid } } }],
    ],
    [
      'a member of a sequence',
      isSequences,
      ['items'],
      [{ metadata: { name: 's' }, spec: { recordingRules: [{ name: 'r' }], alertRules: [UPDATE.uid] } }],
    ],
    ['the mark of the next page', isSequences, ['metadata', 'continue'], 1],
    ['the metadata of the list', isSequences, ['metadata'], undefined],
  ];

  test.each(CALLS.flatMap((call) => UNREADABLE.map((part) => [...call, ...part] as const)))(
    '%s with %s %j sends nothing when %s cannot be read',
    async (name, recording, args, _, matches, path, value) => {
      const before = setUp(name, alter(readRecorded(recording), matches, path, value));
      await expect(before.tool.preview(args, before.context)).rejects.toThrow('form that this tool does not know');
      expect(before.client.sent.every(({ method }) => method === 'GET')).toBe(true);

      const run = setUp(name, alter(readRecorded(recording), matches, path, value, 1));
      await expect(approveAndRun(run, args)).resolves.toMatchObject({
        isError: true,
        text: expect.stringMatching(/^Nothing was changed\..*form that this tool does not know/),
      });
      expect(run.client.writes()).toEqual([]);
    }
  );

  test('is refused with the recorded answers too', async () => {
    const provisioned = setUp('update_alert_rule', readRecorded('update-provisioned'));
    await expect(provisioned.tool.preview({ uid: 'lab-plain', title: 'x' }, provisioned.context)).rejects.toThrow(
      'because it is provisioned (provenance "file")'
    );
    const member = setUp('update_alert_rule', readRecorded('update-sequence'));
    await expect(member.tool.preview({ uid: 'u11-member', title: 'x' }, member.context)).rejects.toThrow(
      'because it is a member of the rule sequence "u11-seq"'
    );
  });

  test('finds a sequence on a later page', async () => {
    const [rule, sequences, ...others] = readRecorded('update-sequence');
    const first = changed(changed(sequences, ['answer', 'items'], []), ['answer', 'metadata', 'continue'], 'next');
    const second = { ...sequences, path: `${sequences.path}&continue=next` };
    const { tool, context } = setUp('delete_alert_rule', [rule, first, second, ...others]);
    await expect(tool.preview({ uid: 'u11-member' }, context)).rejects.toThrow('"u11-seq"');
  });
});

describe('nothing is sent without its card', () => {
  const DELETE = { uid: 'de9b9f5d1a1b04d4' };

  test('a call without a card, with other arguments, in another turn, or a second time', async () => {
    const { client, tool, context } = setUp('delete_alert_rule', [
      ...readRecorded('delete'),
      ...readRecorded('delete'),
    ]);
    const refused = { isError: true, text: expect.stringContaining('has not seen this change') };
    await expect(tool.execute(DELETE, context)).resolves.toMatchObject(refused);
    await tool.preview(DELETE, context);
    await expect(tool.execute({ uid: UPDATE.uid }, context)).resolves.toMatchObject(refused);
    await expect(tool.execute(DELETE, testContext())).resolves.toMatchObject(refused);
    expect(client.writes()).toEqual([]);

    const again = setUp('delete_alert_rule', [...readRecorded('delete'), ...readRecorded('delete')]);
    await expect(approveAndRun(again, DELETE)).resolves.toMatchObject({ isError: false });
    await expect(again.tool.execute(DELETE, again.context)).resolves.toMatchObject(refused);
    expect(again.client.writes()).toHaveLength(1);
  });

  test.each([LOST, 500, 504])('a write that ends with %s rejects, so that its outcome is unknown', async (status) => {
    const exchanges = readRecorded('delete').map((exchange) =>
      isWrite(exchange) ? { ...exchange, status } : exchange
    );
    await expect(approveAndRun(setUp('delete_alert_rule', exchanges), DELETE)).rejects.toMatchObject({
      outcomeUnknown: true,
    });
  });

  test.each<[string, string, object]>([
    ['create_alert_rule', 'create', CREATE],
    ['update_alert_rule', 'update', UPDATE],
    ['delete_alert_rule', 'delete', DELETE],
  ])('%s rejects when the answer to its write cannot be read', async (name, recording, args) => {
    const recorded = readRecorded(recording);
    for (const answer of [
      '<html>',
      {},
      undefined,
      changed(recorded.find(isWrite)?.answer, ['metadata', 'name'], 'x'),
    ]) {
      const exchanges = recorded.map((exchange) => (isWrite(exchange) ? { ...exchange, answer } : exchange));
      const run = setUp(name, exchanges);
      await expect(approveAndRun(run, args)).rejects.toMatchObject({ outcomeUnknown: true });
      expect(run.client.writes()).toHaveLength(1);
    }
  });

  test('a lost answer of the check before the write says that nothing was changed', async () => {
    let reads = 0;
    const exchanges = readRecorded('delete').map((exchange) =>
      isRule(exchange) && reads++ > 0 ? { ...exchange, status: LOST } : exchange
    );
    const run = setUp('delete_alert_rule', exchanges);
    await expect(approveAndRun(run, DELETE)).resolves.toMatchObject({
      isError: true,
      text: expect.stringMatching(/^Nothing was changed\./),
    });
    expect(run.client.writes()).toEqual([]);
  });
});
