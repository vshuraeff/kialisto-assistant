import { describe, expect, test, vi } from 'bun:test';
import { installClock, clock, restoreClock } from '../../testClock';
import { type AnyMock } from '../../testMocks';
import { of, throwError } from 'rxjs';

import { setBackendSrv, type BackendSrv } from '@grafana/runtime';

import { GrafanaError, ToolFailure } from '../query';
import {
  canCreateInRoot,
  defaultDashboardServer,
  deleteDashboard,
  findFolder,
  loadDashboard,
  loadLibraryPanel,
  saveDashboard,
  saveNewDashboard,
  searchDashboards,
  type ServerRequest,
  type StoredDashboard,
} from './access';
import { classicWith, readFixture, v2Sample } from './testDashboards';

interface Answer {
  status: number;
  answer: unknown;
}

const RECORDED: Record<string, Answer> = readFixture('api.json');
const signal = new AbortController().signal;

/** Plays answers back in their order. */
function server(...answers: Array<string | Answer>) {
  const sent: ServerRequest[] = [];
  return {
    sent,
    namespace: () => 'default',
    send: async (request: ServerRequest) => {
      sent.push(request);
      const next = answers.shift();
      const { status, answer } = typeof next === 'string' ? RECORDED[next] : (next ?? { status: 0, answer: undefined });
      if (status >= 400) {
        throw new GrafanaError(status, answer);
      }
      if (status === 0) {
        throw new TypeError('no answer');
      }
      return answer;
    },
  };
}

const failed = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('nothing failed');
    },
    (error: ToolFailure) => ({ message: error.message, outcomeUnknown: error.outcomeUnknown })
  );

const PATH = '/apis/dashboard.grafana.app';

describe('load', () => {
  test('reads the dashboard again in the format it is stored in', async () => {
    const grafana = server('load as v2', 'load as stored');
    const stored = await loadDashboard(grafana, 'recorded', signal);
    expect(grafana.sent.map(({ path }) => path)).toEqual([
      `${PATH}/v2/namespaces/default/dashboards/recorded/dto`,
      `${PATH}/v0alpha1/namespaces/default/dashboards/recorded/dto`,
    ]);
    expect(stored).toMatchObject({
      uid: 'recorded',
      objectUid: expect.any(String),
      resourceVersion: expect.stringMatching(/^\d+$/),
      generation: 1,
      version: 'v0alpha1',
      folderUid: 'open-folder',
      document: { format: 'classic', spec: { title: 'Recorded', schemaVersion: 42 } },
      metadata: { annotations: { 'grafana.app/folder': 'open-folder', 'grafana.app/message': 'first' } },
    });
    expect(stored.readOnly).toBeUndefined();
  });

  const withStatus = (storedVersion: string) => ({
    status: 200,
    answer: { ...(RECORDED['load as v2'].answer as object), status: { conversion: { storedVersion } } },
  });

  test('a format that the document layer does not know is refused', async () => {
    expect((await failed(loadDashboard(server(withStatus('v2alpha1')), 'recorded', signal))).message).toContain(
      'is stored in the format "v2alpha1", which this assistant cannot read'
    );
  });

  test('a stored version that changes with each read ends', async () => {
    const grafana = server(withStatus('v1'), withStatus('v2'), withStatus('v1'));
    expect((await failed(loadDashboard(grafana, 'recorded', signal))).message).toContain('is being saved by somebody');
    expect(grafana.sent).toHaveLength(3);
  });

  test.each([
    ['the first read', ['load as v2'], 1],
    ['the read in the stored format', [withStatus('v0alpha1'), 'load as stored'], 2],
  ])('an answer about another dashboard is a failure: %s', async (_, answers, count) => {
    const other = (answer: string | Answer) => {
      const { status, answer: body } = typeof answer === 'string' ? RECORDED[answer] : answer;
      const { metadata } = body as { metadata: object };
      return { status, answer: { ...(body as object), metadata: { ...metadata, name: 'other' } } };
    };
    const grafana = server(...answers.slice(0, -1), other(answers.at(-1)!));
    expect(await failed(loadDashboard(grafana, 'recorded', signal))).toEqual({
      message: 'Grafana answered with another dashboard than "recorded", so it was not read. Make the call again.',
      outcomeUnknown: false,
    });
    expect(grafana.sent).toHaveLength(count);
  });

  test.each<[string, string, string]>([
    ['load missing', 'missing', 'There is no dashboard with the uid "missing".'],
    ['load forbidden', 'secret', 'The user has no right to read the dashboard "secret".'],
  ])('%s: names dashboards whose title fits', async (answer, uid, message) => {
    const grafana = server(answer, 'search');
    expect(await failed(loadDashboard(grafana, uid, signal))).toEqual({
      message: `${message} By title: "Recorded again" has the uid "recorded".`,
      outcomeUnknown: false,
    });
    expect(grafana.sent[1].path).toBe(`/api/search?type=dash-db&query=${uid}&limit=20`);
  });

  test.each(['../Sales / EU', '..', ''])('what cannot be a uid is only searched: %j', async (uid) => {
    const grafana = server({ status: 200, answer: [] });
    expect((await failed(loadDashboard(grafana, uid, signal))).message).toBe(
      `There is no dashboard with the uid "${uid}". Find others with find_dashboards.`
    );
    expect(grafana.sent).toHaveLength(1);
    expect(grafana.sent[0].path).toMatch(/^\/api\/search\?/);
  });

  const loaded = (annotations: object, canSave = true) => {
    const { metadata, ...rest } = RECORDED['load as v2'].answer as { metadata: object };
    return loadDashboard(
      server({
        status: 200,
        answer: { ...rest, metadata: { ...metadata, annotations }, status: {}, access: { canSave } },
      }),
      'recorded',
      signal
    );
  };

  test.each<[string, Record<string, string>, boolean, RegExp | undefined]>([
    ['a normal one', {}, true, undefined],
    ['no right', {}, false, /no right to save/],
    ['a file', { managedBy: 'classic-file-provisioning' }, true, /outside of Grafana \("classic-file-provisioning"\)/],
    [
      'a file that allows edits',
      { managedBy: 'classic-file-provisioning', managerAllowsEdits: 'true' },
      true,
      undefined,
    ],
    ['a repository', { managedBy: 'repo', managerAllowsEdits: 'true' }, true, /outside of Grafana \("repo"\)/],
  ])('says why a dashboard must not be saved: %s', async (_, managed, canSave, expected) => {
    const annotations = Object.fromEntries(
      Object.entries(managed).map(([key, value]) => [`grafana.app/${key}`, value])
    );
    const { readOnly } = await loaded(annotations, canSave);
    if (expected) {
      expect(readOnly).toMatch(expected);
    } else {
      expect(readOnly).toBeUndefined();
    }
  });

  test('an answer of another shape is a failure and not a dashboard', async () => {
    for (const answer of [undefined, 'page', {}, { metadata: { name: 'x' } }]) {
      expect((await failed(loadDashboard(server({ status: 200, answer }), 'x', signal))).message).toContain(
        'not a dashboard'
      );
    }
  });
});

describe('save', () => {
  const OBJECT: string = (RECORDED.save.answer as { metadata: { uid: string } }).metadata.uid;
  const stored: StoredDashboard = {
    uid: 'recorded',
    objectUid: OBJECT,
    resourceVersion: '100',
    generation: 1,
    version: 'v0alpha1',
    document: classicWith([]),
    metadata: {
      name: 'recorded',
      uid: OBJECT,
      resourceVersion: '100',
      annotations: { 'grafana.app/folder': 'open-folder', 'grafana.app/message': 'first', other: 'kept' },
    },
  };
  const spec = { title: 'Next' };
  const save = (grafana: ReturnType<typeof server>, change = {}) =>
    saveDashboard(grafana, stored, { spec, resourceVersion: '100', message: 'second', ...change }, signal);

  test('sends back what was read, with the given version and a new message', async () => {
    const grafana = server('save');
    expect(await save(grafana)).toMatchObject({ uid: 'recorded', generation: 2, resourceVersion: expect.any(String) });
    expect(grafana.sent).toEqual([
      {
        method: 'PUT',
        path: `${PATH}/v0alpha1/namespaces/default/dashboards/recorded`,
        body: {
          apiVersion: 'dashboard.grafana.app/v0alpha1',
          kind: 'Dashboard',
          metadata: {
            name: 'recorded',
            uid: OBJECT,
            resourceVersion: '100',
            annotations: { 'grafana.app/folder': 'open-folder', other: 'kept', 'grafana.app/message': 'second' },
          },
          spec,
        },
      },
    ]);
  });

  test('without a message the one of the save before goes away', async () => {
    const grafana = server('save');
    await save(grafana, { message: '', resourceVersion: '200' });
    expect(grafana.sent[0].body?.metadata).toMatchObject({ resourceVersion: '200' });
    expect(JSON.stringify(grafana.sent[0].body)).not.toContain('grafana.app/message');
  });

  test.each(['', 'abc', undefined])('without a version nothing is sent: %j', async (resourceVersion) => {
    const grafana = server();
    expect((await failed(save(grafana, { resourceVersion }))).message).toContain('Nothing was saved');
    expect(
      (await failed(deleteDashboard(grafana, { ...stored, resourceVersion: resourceVersion as string }, signal)))
        .message
    ).toContain('the version of the dashboard is not known');
    expect(grafana.sent).toEqual([]);
  });

  test.each<[string | Answer, string, boolean]>([
    ['save stale', 'Nothing was saved: the dashboard was changed or deleted after it was read.', false],
    ['save forbidden', 'Nothing was saved: the user has no right to save this dashboard.', false],
    [{ status: 422, answer: { message: 'spec.title: wrong' } }, 'status 422: "spec.title: wrong"', false],
    [{ status: 413, answer: '<html>' }, 'Nothing was saved: Grafana answered with status 413.', false],
    [{ status: 500, answer: { message: 'broken' } }, 'Grafana answered with status 500: "broken".', true],
    [{ status: 408, answer: undefined }, 'Grafana answered with status 408.', true],
    [{ status: 0, answer: undefined }, 'The connection failed before an answer came back.', true],
    [{ status: 200, answer: {} }, 'did not say which version', true],
  ])('%j tells what happened, and whether that is certain', async (answer, message, outcomeUnknown) => {
    const result = await failed(save(server(answer)));
    expect(result.message).toContain(message);
    expect(result.outcomeUnknown).toBe(outcomeUnknown);
  });

  test.each([
    ['name', { ...stored, uid: 'asked' }],
    ['object', { ...stored, objectUid: 'object-1' }],
  ])('an answer with another %s leaves the outcome unknown', async (_, asked) => {
    const change = { spec, resourceVersion: '100', message: '' };
    expect(await failed(saveDashboard(server('save'), asked, change, signal))).toEqual({
      message: expect.stringContaining('it is not certain what was saved'),
      outcomeUnknown: true,
    });
  });

  /** The recorded answer, as Grafana gives it for another title and place. */
  const madeAs = (title: unknown, folder: string | undefined): Answer => {
    const answer = RECORDED.create.answer as { metadata: object; spec: object };
    const annotations = folder === undefined ? {} : { 'grafana.app/folder': folder };
    const metadata = { ...answer.metadata, annotations };
    return { status: 201, answer: { ...answer, metadata, spec: { ...answer.spec, title } } };
  };

  test.each([
    ['another title', madeAs('Other', 'open-folder'), 'open-folder'],
    ['another folder', madeAs('Test', 'other'), 'open-folder'],
    ['a folder in place of the root', madeAs('Test', 'other'), undefined],
    ['the root in place of a folder', madeAs('Test', undefined), 'open-folder'],
  ])('a new dashboard that comes back with %s leaves the outcome unknown', async (_, answer, folderUid) => {
    const made = { document: classicWith([]), folderUid, message: '' };
    expect(await failed(saveNewDashboard(server(answer), made, signal))).toEqual({
      message: expect.stringContaining('it is not certain what was saved'),
      outcomeUnknown: true,
    });
  });

  test.each<[StoredDashboard['document'], string | undefined, string, Record<string, string>]>([
    [classicWith([]), 'open-folder', 'v1', { 'grafana.app/folder': 'open-folder' }],
    [v2Sample(), undefined, 'v2', { 'grafana.app/grant-permissions': 'default' }],
    [v2Sample(), 'general', 'v2', { 'grafana.app/grant-permissions': 'default' }],
  ])(
    'a new dashboard goes into its folder, or into the root with rights for others',
    async (document, folderUid, version, annotations) => {
      const grafana = server(madeAs(document.spec.title, annotations['grafana.app/folder']));
      expect(await saveNewDashboard(grafana, { document, folderUid, message: 'made' }, signal)).toMatchObject({
        uid: 'recorded',
        generation: 1,
      });
      expect(grafana.sent).toMatchObject([
        {
          method: 'POST',
          path: `${PATH}/${version}/namespaces/default/dashboards`,
          body: { metadata: { generateName: 'd', annotations: { ...annotations, 'grafana.app/message': 'made' } } },
        },
      ]);
    }
  );

  test('a refused new dashboard', async () => {
    const create = (answer: string | Answer) =>
      failed(saveNewDashboard(server(answer), { document: classicWith([]), message: '' }, signal));
    expect(await create('create forbidden')).toMatchObject({
      message: expect.stringContaining('Choose another folder'),
    });
    expect(await create({ status: 404, answer: {} })).toMatchObject({
      message: expect.stringContaining('folder does not exist'),
    });
    expect(await create({ status: 409, answer: {} })).toMatchObject({
      message: expect.stringContaining('Make the call again'),
    });
  });

  test('a delete names the object and its version', async () => {
    const grafana = server('delete', 'delete stale');
    await deleteDashboard(grafana, stored, signal);
    expect(grafana.sent[0]).toEqual({
      method: 'DELETE',
      path: `${PATH}/v2/namespaces/default/dashboards/recorded`,
      body: { kind: 'DeleteOptions', apiVersion: 'v1', preconditions: { uid: OBJECT, resourceVersion: '100' } },
    });
    expect((await failed(deleteDashboard(grafana, stored, signal))).message).toContain(
      'changed or deleted in the meantime'
    );
  });
});

describe('search and folders', () => {
  test('a search', async () => {
    const grafana = server('search');
    expect(await searchDashboards(grafana, { search: 'a&b', tag: 'x', folderUid: 'f', limit: 5 }, signal)).toEqual([
      { uid: 'recorded', title: 'Recorded again', folder: 'Open folder', tags: ['recorded'] },
    ]);
    expect(grafana.sent[0].path).toBe('/api/search?type=dash-db&query=a%26b&tag=x&folderUIDs=f&limit=5');
    expect(
      (await failed(searchDashboards(server({ status: 200, answer: {} }), { limit: 1 }, signal))).message
    ).toContain('not a list');
    expect(
      (await failed(searchDashboards(server({ status: 422, answer: {} }), { limit: 1 }, signal))).message
    ).toContain('The search failed');
  });

  test('a folder by its uid, with the right to save', async () => {
    expect(await findFolder(server('folder'), 'open-folder', signal)).toEqual({
      uid: 'open-folder',
      title: 'Open folder',
      canSave: false,
    });
    expect(await findFolder(server('folder root'), 'general', signal)).toEqual({ uid: 'general', title: 'Dashboards' });
  });

  test.each([
    ['open-folder', 'open-folder', [{ ...RECORDED.folder, answer: { uid: 'other', title: 'Other', canSave: true } }]],
    ['general', 'general', ['folder']],
    ['open-folder', 'open-folder', [{ status: 200, answer: {} }]],
    // a title is no uid, so it is searched first
    ['Open folder', 'other', [{ status: 200, answer: [{ uid: 'other', title: 'Open folder' }] }, 'folder']],
  ])('an answer about another folder than %s is a failure and not a missing folder', async (asked, uid, answers) => {
    const grafana = server(...answers);
    expect(await failed(findFolder(grafana, asked, signal))).toEqual({
      message: `Grafana answered with another folder than "${uid}", so it was not read. Make the call again.`,
      outcomeUnknown: false,
    });
    expect(grafana.sent).toHaveLength(answers.length);
  });

  test('a folder by its exact title', async () => {
    const hits = {
      status: 200,
      answer: [
        { uid: 'other', title: 'Open folder 2' },
        { uid: 'open-folder', title: 'Open folder' },
      ],
    };
    const grafana = server(hits, 'folder');
    expect(await findFolder(grafana, 'Open folder', signal)).toMatchObject({ uid: 'open-folder' });
    expect(grafana.sent.map(({ path }) => path)).toEqual([
      '/api/search?type=dash-folder&query=Open+folder&limit=100',
      '/api/folders/open-folder',
    ]);
  });

  test('an ambiguous title and one that nobody has', async () => {
    expect((await failed(findFolder(server('folder missing', 'search folders'), 'Twin', signal))).message).toBe(
      '2 folders have the title "Twin". Send the uid of one: "Twin" (uid "twin-1"), "Twin" (uid "twin-2").'
    );
    expect(
      (await failed(findFolder(server('folder missing, editor', 'search folders'), 'Twi', signal))).message
    ).toContain('no folder with the uid or the exact title "Twi". Similar ones: "Twin" (uid "twin-1")');
    expect((await failed(findFolder(server({ status: 500, answer: {} }), 'x', signal))).message).toContain(
      'status 500'
    );
  });

  test.each<[unknown, boolean]>([
    [{ 'dashboards:create': ['folders:uid:open-folder', 'folders:uid:general'] }, true],
    [{ 'dashboards:create': ['folders:*'] }, true],
    [{ 'dashboards:create': ['folders:uid:open-folder'] }, false],
    [{ 'dashboards:write': ['folders:uid:general'] }, false],
    ['a page', false],
  ])('the right to create outside of all folders: %j', async (answer, expected) => {
    const grafana = server({ status: 200, answer });
    expect(await canCreateInRoot(grafana, signal)).toBe(expected);
    expect(grafana.sent[0].path).toBe('/api/access-control/user/permissions');
  });

  test('a library panel', async () => {
    expect(await loadLibraryPanel(server('library panel'), 'lib1', signal)).toMatchObject({ type: 'timeseries' });
    expect((await failed(loadLibraryPanel(server({ status: 404, answer: {} }), 'x', signal))).message).toContain(
      'does not exist any more'
    );
    expect((await failed(loadLibraryPanel(server({ status: 200, answer: {} }), 'x', signal))).message).toContain(
      'not a library panel'
    );
    expect((await failed(loadLibraryPanel(server('library panel'), 'lib2', signal))).message).toBe(
      'Grafana answered with another library panel than "lib2", so it was not read. Make the call again.'
    );
  });
});

describe('the end of a request', () => {
  const waiting = () => {
    const signals: AbortSignal[] = [];
    return {
      signals,
      namespace: () => 'default',
      send: (_: ServerRequest, given: AbortSignal) => {
        signals.push(given);
        return new Promise<never>(() => {});
      },
    };
  };

  test('an abort rejects with its reason and reaches the request', async () => {
    const controller = new AbortController();
    const grafana = waiting();
    const result = loadDashboard(grafana, 'x', controller.signal);
    const reason = new Error('the user stopped');
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(grafana.signals[0].aborted).toBe(true);
    await expect(loadDashboard(grafana, 'x', controller.signal)).rejects.toBe(reason);
    expect(grafana.signals).toHaveLength(1);
  });

  test('a deadline leaves the outcome unknown', async () => {
    installClock();
    const grafana = waiting();
    const result = failed(deleteDashboard(grafana, { uid: 'x', objectUid: 'y', resourceVersion: '1' }, signal));
    await clock.tickAsync(60_000);
    expect(await result).toEqual({ message: 'No answer within 60 s.', outcomeUnknown: true });
    expect(grafana.signals[0].aborted).toBe(true);
    restoreClock();
  });
});

describe('the requests of the browser', () => {
  const sendWith = (fetch: AnyMock, request: ServerRequest) => {
    setBackendSrv({ fetch } as unknown as BackendSrv);
    return defaultDashboardServer.send(request, signal);
  };

  test('show no message of Grafana, can be aborted and send JSON', async () => {
    const fetch = vi.fn(() => of({ data: { ok: true } }));
    const body = { kind: 'DeleteOptions' };
    expect(await sendWith(fetch, { method: 'DELETE', path: '/api/x', body })).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledWith({
      method: 'DELETE',
      url: '/api/x',
      data: body,
      headers: { 'Content-Type': 'application/json' },
      abortSignal: signal,
      showErrorAlert: false,
      showSuccessAlert: false,
    });
  });

  test('only an answer with a status is an error of Grafana', async () => {
    const reject = (error: object) =>
      sendWith(
        vi.fn(() => throwError(() => error)),
        { method: 'GET', path: '/api/x' }
      );
    const answer = { status: 403, statusText: 'Forbidden', data: { message: '' }, config: { url: '' } };
    await expect(reject(answer)).rejects.toBeInstanceOf(GrafanaError);
    const lost = { ...answer, status: 0 };
    await expect(reject(lost)).rejects.toBe(lost);
    const cancelled = { ...answer, cancelled: true };
    await expect(reject(cancelled)).rejects.toBe(cancelled);
  });
});
