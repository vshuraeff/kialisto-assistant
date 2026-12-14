import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { installClock, clock, restoreClock } from '../../testClock';
import type { ToolResult, WriteTool } from '../../contracts';
import { testContext, withoutTimes } from '../query/testGrafana';
import { parseMatcher, writeMatcher } from './matchers';
import { changed, fakeAlerting, findTool, LOST, readRecorded, requestsOf, type Exchange } from './testAlerting';

const ID = '45bdf5a6-7afc-49d0-94a4-00e2a47eef09';
const CREATE = {
  rule_uid: '046153d53c5bfd38',
  matchers: ['job=~"prometheus|loki"'],
  end: 'now+2h',
  comment: 'Planned work',
};

beforeEach(() => installClock({ now: new Date('2026-12-11T16:05:00Z') }));
afterEach(() => restoreClock());

function setUp(name: string, exchanges: Exchange[]) {
  const client = fakeAlerting(exchanges);
  return { client, tool: findTool<WriteTool>(client, name), context: testContext() };
}

async function approveAndRun({ tool, context }: ReturnType<typeof setUp>, args: object): Promise<ToolResult> {
  await tool.preview(args, context);
  return tool.execute(args, context);
}

const isRead = ({ method, path }: Exchange) => method === 'GET' && path.includes('/silence/');

/** The silence of a recording, changed from the `from`th time on that it is read. */
function alter(exchanges: Exchange[], path: string[], next: unknown, from = 0): Exchange[] {
  let seen = 0;
  return exchanges.map((exchange) =>
    isRead(exchange) && seen++ >= from ? changed(exchange, ['answer', ...path], next) : exchange
  );
}

const lines = (changes: Array<{ setting: string; before: string | null; after: string | null }>) =>
  Object.fromEntries(changes.map(({ setting, before, after }) => [setting, [before, after]]));

test.each([
  ['severity=critical', 'severity="critical"'],
  ['env != prod', 'env!="prod"'],
  ['job=~"api|web"', 'job=~"api|web"'],
  ['path!~/a/.*', 'path!~"/a/.*"'],
  ['alertname=High CPU = bad', 'alertname="High CPU = bad"'],
  ['my label="a \\"b\\""', '"my label"="a \\"b\\""'],
  ['empty=', 'empty=""'],
])('reads the matcher %s', (text, written) => {
  expect(writeMatcher(parseMatcher(text))).toBe(written);
  expect(parseMatcher(text)).toEqual({ ...parseMatcher(text), name: text.split(/\s*[!=]/)[0] });
});

test.each(['High CPU', '=a', '{a="b"}', 'a="b\\"', 'a=b\nc=d', 'a=\u200b', ''])('refuses the matcher %j', (text) => {
  expect(() => parseMatcher(text)).toThrow();
});

describe('create_silence', () => {
  test('shows the matchers, the end and what it covers, and sends the same', async () => {
    const recorded = readRecorded('silence-create');
    const { client, tool, context } = setUp('create_silence', recorded);
    const { target, changes } = await tool.preview(CREATE, context);
    expect(target).toBe('Alerts of the rule "Somebody else 2"');
    expect(lines(changes)).toEqual({
      matchers: [null, '__alert_rule_uid__="046153d53c5bfd38"\njob=~"prometheus|loki"'],
      start: [null, '2026-12-11T16:05:00Z'],
      end: [null, '2026-12-11T18:05:00Z'],
      comment: [null, 'Planned work'],
      author: [null, 'u11-editor'],
      note: [null, expect.stringContaining('at once')],
      'end note': [null, '2 hours from the approval; if approved now, until 2026-12-11T18:05:00Z'],
      'covers now': [null, '1 firing alerts of "Somebody else 2".'],
    });
    expect(client.writes()).toEqual([]);

    // now+2h counts from the approval, however long the user thinks
    clock.setSystemTime(new Date('2026-12-11T16:30:00Z'));
    await expect(tool.execute(CREATE, context)).resolves.toMatchObject({ isError: false });
    expect(withoutTimes(client.sent)).toEqual(withoutTimes(requestsOf(recorded)));
    expect(client.sent[2].body).toMatchObject({ endsAt: '2026-12-11T18:30:00.000Z' });
  });

  test.each([
    [{ matchers: [], rule_uid: '' }, 'one or more matchers'],
    [{ rule_uid: '', matchers: ['High CPU'] }, 'not a matcher'],
    [{ rule_uid: '', comment: ' ' }, 'comment is empty'],
    [{ rule_uid: '', comment: 'a\u200b' }, 'invisible character'],
    [{ rule_uid: '', end: 'now-1h' }, 'end is in the past'],
    [{ rule_uid: '', end: 'soon' }, 'end is not a time'],
    [{ rule_uid: '', start: 'now+3h' }, 'is not after the start'],
  ])('refuses %j without a request', async (args, message) => {
    const { client, tool, context } = setUp('create_silence', []);
    await expect(tool.preview({ ...CREATE, ...args }, context)).rejects.toThrow(message);
    expect(client.sent).toEqual([]);
  });

  test('a refusal of Grafana is an error, and a lost answer rejects', async () => {
    const ending = (status: number) =>
      readRecorded('silence-create').map((exchange) =>
        exchange.method === 'POST' ? { ...exchange, status, answer: { message: 'no' } } : exchange
      );
    await expect(approveAndRun(setUp('create_silence', ending(403)), CREATE)).resolves.toMatchObject({
      isError: true,
      text: expect.stringContaining('status 403'),
    });
    await expect(approveAndRun(setUp('create_silence', ending(LOST)), CREATE)).rejects.toMatchObject({
      outcomeUnknown: true,
    });
  });
});

describe('update_silence', () => {
  const UPDATE = { id: ID, end: 'now+5h' };

  test('a read naming a different silence gives no approval card', async () => {
    const run = setUp('update_silence', alter(readRecorded('silence-update'), ['id'], 'other'));
    await expect(run.tool.preview(UPDATE, run.context)).rejects.toThrow('silence "other" instead of');
    expect(run.client.sent).toHaveLength(1);
    expect(run.client.writes()).toEqual([]);
  });

  test('shows the old and the new end, and keeps the rest', async () => {
    const recorded = readRecorded('silence-update');
    const { client, tool, context } = setUp('update_silence', recorded);
    const { changes } = await tool.preview(UPDATE, context);
    const card = lines(changes);
    expect(card.end).toEqual(['2026-12-11T18:02:20.717Z', '2026-12-11T21:05:00Z']);
    expect(['matchers', 'start', 'comment', 'author'].every((name) => card[name][0] === card[name][1])).toBe(true);
    await expect(tool.execute(UPDATE, context)).resolves.toMatchObject({ isError: false });
    expect(withoutTimes(client.sent)).toEqual(withoutTimes(requestsOf(recorded)));
  });

  test('keeps the matcher of the rule, which Grafana does not let go', async () => {
    const alerts = (filters: string[]) => ({
      ...readRecorded('silence-update')[1],
      path: `/api/alertmanager/grafana/api/v2/alerts?${new URLSearchParams(filters.map((filter) => ['filter', filter]))}`,
    });
    const rule = '__alert_rule_uid__="046153d53c5bfd38"';
    for (const matchers of [['team=pay'], [rule, 'team=pay']]) {
      const exchanges = [...readRecorded('silence-update'), alerts([rule, 'team="pay"'])];
      const { tool, context } = setUp('update_silence', exchanges);
      const { changes } = await tool.preview({ id: ID, matchers }, context);
      expect(lines(changes).matchers[1]).toBe(`${rule}\nteam="pay"`);
    }
  });

  test('says when Grafana made a new silence', async () => {
    const exchanges = readRecorded('silence-update').map((exchange) =>
      exchange.method === 'POST' ? { ...exchange, answer: { silenceID: 'another' } } : exchange
    );
    const { text } = await approveAndRun(setUp('update_silence', exchanges), UPDATE);
    expect(text).toContain(`Grafana ended the silence "${ID}" and made a new one with the changes: "another"`);
  });

  test('refuses another start of an active silence, and a change that changes nothing', async () => {
    const start = setUp('update_silence', readRecorded('silence-update'));
    await expect(start.tool.preview({ id: ID, start: 'now+1h' }, start.context)).rejects.toThrow('already begun');
    const nothing = setUp('update_silence', readRecorded('silence-update'));
    await expect(nothing.tool.preview({ id: ID, matchers: [], end: '', comment: '' }, nothing.context)).rejects.toThrow(
      'nothing to change'
    );
  });

  test('does not overwrite a silence that changed after the card', async () => {
    const run = setUp('update_silence', readRecorded('silence-race'));
    await expect(approveAndRun(run, { id: ID, end: 'now+6h' })).resolves.toMatchObject({
      isError: true,
      text: expect.stringMatching(/^Nothing was changed\. Somebody changed this silence/),
    });
    expect(run.client.writes()).toEqual([]);
  });
});

describe('a silence and the time that the user takes', () => {
  const pending = (from: number, to: number) =>
    ['pending', 'active'].reduce(
      (exchanges, state, index) => alter(exchanges, ['status', 'state'], state, [from, to][index]),
      alter(readRecorded('silence-update'), ['startsAt'], '2026-12-11T17:00:00.000Z')
    );

  test('its start moves only while it is pending', async () => {
    const args = { id: ID, start: 'now+80m' };
    const run = setUp('update_silence', pending(0, 2));
    await expect(approveAndRun(run, args)).resolves.toMatchObject({ isError: false });
    expect(run.client.sent.at(-1)?.body).toMatchObject({ startsAt: '2026-12-11T17:25:00.000Z' });

    const late = setUp('update_silence', pending(0, 1));
    await expect(approveAndRun(late, args)).resolves.toMatchObject({
      isError: true,
      text: expect.stringMatching(/^Nothing was changed\. The silence has begun in the meantime/),
    });
    expect(late.client.writes()).toEqual([]);
  });

  test('another change goes on when it became active', async () => {
    const run = setUp('update_silence', pending(0, 1));
    await expect(approveAndRun(run, { id: ID, end: 'now+5h' })).resolves.toMatchObject({ isError: false });
    expect(run.client.writes()).toHaveLength(1);
  });

  test.each<[string, string, object]>([
    ['create_silence', 'silence-create', { ...CREATE, end: '2026-12-11T16:10:00Z' }],
    ['update_silence', 'silence-update', { id: ID, end: '2026-12-11T16:10:00Z' }],
  ])('%s sends nothing when the new end has passed', async (name, recording, args) => {
    const { client, tool, context } = setUp(name, readRecorded(recording));
    await tool.preview(args, context);
    clock.setSystemTime(new Date('2026-12-11T16:15:00Z'));
    await expect(tool.execute(args, context)).resolves.toMatchObject({
      isError: true,
      text: 'Nothing was changed. The end is in the past: 2026-12-11T16:10:00.000Z.',
    });
    expect(client.writes()).toEqual([]);
  });
});

describe('a time relative to now counts from the approval', () => {
  const MINUTES = { end: 'now+10m' };
  const approvedAfter39s = async (name: string, recording: string, args: object, exchanges?: Exchange[]) => {
    const run = setUp(name, exchanges ?? readRecorded(recording));
    const { changes } = await run.tool.preview(args, run.context);
    clock.setSystemTime(new Date('2026-12-11T16:05:39Z'));
    await expect(run.tool.execute(args, run.context)).resolves.toMatchObject({ isError: false });
    return { body: run.client.sent.at(-1)?.body, changes: lines(changes) };
  };

  test('create_silence ends 10 minutes after the approval, and begins at the approval', async () => {
    const { body, changes } = await approvedAfter39s('create_silence', 'silence-create', { ...CREATE, ...MINUTES });
    expect(body).toMatchObject({ startsAt: '2026-12-11T16:05:39.000Z', endsAt: '2026-12-11T16:15:39.000Z' });
    expect(changes['end note'][1]).toBe('10 minutes from the approval; if approved now, until 2026-12-11T16:15:00Z');
  });

  test('create_silence keeps an absolute end, and a start of now stays at the approval', async () => {
    const absolute = { ...CREATE, end: '2026-12-11T18:05:00Z', start: 'now' };
    const { body, changes } = await approvedAfter39s('create_silence', 'silence-create', absolute);
    expect(body).toMatchObject({ startsAt: '2026-12-11T16:05:39.000Z', endsAt: '2026-12-11T18:05:00.000Z' });
    expect(changes['start note'][1]).toBe('at the approval; if approved now, at 2026-12-11T16:05:00Z');
    expect(changes).not.toHaveProperty('end note');
  });

  test('update_silence ends 10 minutes after the approval', async () => {
    const { body } = await approvedAfter39s('update_silence', 'silence-update', { id: ID, ...MINUTES });
    expect(body).toMatchObject({ endsAt: '2026-12-11T16:15:39.000Z' });
  });

  test('update_silence keeps an absolute end, and moves a relative start of a pending silence', async () => {
    const absolute = await approvedAfter39s('update_silence', 'silence-update', {
      id: ID,
      end: '2026-12-11T21:00:00Z',
    });
    expect(absolute.body).toMatchObject({ endsAt: '2026-12-11T21:00:00.000Z' });
    const start = await approvedAfter39s(
      'update_silence',
      'silence-update',
      { id: ID, start: 'now+80m' },
      alter(
        alter(readRecorded('silence-update'), ['startsAt'], '2026-12-11T17:00:00.000Z'),
        ['status', 'state'],
        'pending'
      )
    );
    expect(start.body).toMatchObject({ startsAt: '2026-12-11T17:25:39.000Z' });
  });
});

describe('an answer that cannot be read', () => {
  const CALLS: Array<[string, string, object]> = [
    ['create_silence', 'silence-create', CREATE],
    ['update_silence', 'silence-update', { id: ID, end: 'now+5h' }],
    ['expire_silence', 'silence-expire', { id: 'e4453c45-e586-4b8b-8ddf-3a4c816c248e' }],
  ];

  test.each(CALLS)('%s rejects when it is the one to the write', async (name, recording, args) => {
    for (const answer of [
      '<html>',
      {},
      undefined,
      { silenceID: '' },
      { silenceID: 1, message: 1 },
      { message: 'refused' },
    ]) {
      const exchanges = readRecorded(recording).map((exchange) =>
        exchange.method === 'GET' ? exchange : { ...exchange, answer }
      );
      const run = setUp(name, exchanges);
      await expect(approveAndRun(run, args)).rejects.toMatchObject({ outcomeUnknown: true });
      expect(run.client.writes()).toHaveLength(1);
    }
  });

  test.each(CALLS)('%s shows no card when it is the list of alerts', async (name, recording, args) => {
    for (const answer of [{}, '<html>', ['x'], [{}], [{ labels: { alertname: 1 } }]]) {
      const exchanges = readRecorded(recording).map((exchange) =>
        exchange.path.includes('/alerts?') ? { ...exchange, answer } : exchange
      );
      const { tool, context } = setUp(name, exchanges);
      await expect(tool.preview(args, context)).rejects.toThrow('the firing alerts in a form');
    }
  });

  test.each([
    [['status', 'state'], 'other'],
    [['status'], undefined],
    [['endsAt'], 'soon'],
    [['updatedAt'], undefined],
    [['matchers'], {}],
  ])('nothing is sent when it is the silence, with %j as %j', async (path, value) => {
    const [, [name, recording, args]] = CALLS;
    const before = setUp(name, alter(readRecorded(recording), path, value));
    await expect(before.tool.preview(args, before.context)).rejects.toThrow('a silence in a form');
    const run = setUp(name, alter(readRecorded(recording), path, value, 1));
    await expect(approveAndRun(run, args)).resolves.toMatchObject({ isError: true });
    expect(run.client.writes()).toEqual([]);
  });
});

describe('expire_silence', () => {
  const EXPIRE = { id: 'e4453c45-e586-4b8b-8ddf-3a4c816c248e' };

  test('shows the silence and what is covered, and ends it', async () => {
    const recorded = readRecorded('silence-expire');
    const { client, tool, context } = setUp('expire_silence', recorded);
    const { changes } = await tool.preview(EXPIRE, context);
    expect(lines(changes)).toMatchObject({
      matchers: ['team="pay"', null],
      'covers now': [expect.stringContaining('firing alerts of'), null],
    });
    await expect(tool.execute(EXPIRE, context)).resolves.toMatchObject({ isError: false });
    expect(client.sent).toEqual(requestsOf(recorded));
  });

  test('a pending silence that became active is still the same', async () => {
    const run = setUp('expire_silence', alter(readRecorded('silence-expire'), ['status', 'state'], 'active', 1));
    await expect(approveAndRun(run, EXPIRE)).resolves.toMatchObject({ isError: false });
  });

  test.each([
    [['updatedAt'], '2026-12-11T16:04:59.000Z'],
    [['endsAt'], '2026-12-12T16:04:59.000Z'],
    [['startsAt'], '2026-12-11T17:04:59.000Z'],
    [['comment'], 'other'],
    [['createdBy'], 'other'],
    [['matchers'], []],
    [['status', 'state'], 'expired'],
  ])('refuses when %j changed after the card', async (path, value) => {
    const run = setUp('expire_silence', alter(readRecorded('silence-expire'), path, value, 1));
    await expect(approveAndRun(run, EXPIRE)).resolves.toMatchObject({ isError: true });
    expect(run.client.writes()).toEqual([]);
  });

  test('refuses an ended and an unknown silence', async () => {
    const ended = setUp('expire_silence', alter(readRecorded('silence-expire'), ['status', 'state'], 'expired'));
    await expect(ended.tool.preview(EXPIRE, ended.context)).rejects.toThrow('has already ended');
    const missing = setUp('expire_silence', readRecorded('silence-missing'));
    const unknown = { id: '00000000-0000-4000-8000-000000000000' };
    await expect(missing.tool.preview(unknown, missing.context)).rejects.toThrow('Call list_silences for the ids');
  });

  test('shows hidden characters of a comment', async () => {
    const { tool, context } = setUp('expire_silence', alter(readRecorded('silence-expire'), ['comment'], 'a\u202eb'));
    const { changes } = await tool.preview(EXPIRE, context);
    expect(lines(changes).comment).toEqual(['a\\u202eb', null]);
  });
});
