import { config, getBackendSrv, isFetchError } from '@grafana/runtime';

import { isObject } from '../../contracts/parse';
import { GrafanaError, ToolFailure } from '../query';
import { pathSegment } from '../query/request';
import { quoted, quotedName } from '../query/text';
import { DEADLINE_TEXT, withDeadline } from './deadline';
import { openDashboard, type DashboardDocument, type DashboardFormat } from './document';
import { DashboardError } from './error';
import { getIn, listOf, objectOf, omit, textOf, type JsonObject } from './json';

/** What this file needs from Grafana. Every request runs in the session of the user. */
export interface DashboardServer {
  namespace(): string;
  /** Rejects with a GrafanaError when an error status came back, and with anything else when no answer came. */
  send(request: ServerRequest, signal: AbortSignal): Promise<unknown>;
}

export interface ServerRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Starts with /api. */
  path: string;
  body?: JsonObject;
}

export const defaultDashboardServer: DashboardServer = {
  namespace: () => config.namespace,
  send: ({ method, path, body }, signal) =>
    new Promise((resolve, reject) => {
      // without a request id, because a second request with the same id cancels the first
      getBackendSrv()
        .fetch({
          method,
          url: path,
          data: body,
          // a delete would go out as a form without this
          ...(body && { headers: { 'Content-Type': 'application/json' } }),
          abortSignal: signal,
          showErrorAlert: false,
          showSuccessAlert: false,
        })
        .subscribe({
          next: ({ data }) => resolve(data),
          error: (error: unknown) => {
            // a cancelled request and a lost connection have the same shape, without an http status
            const isAnswer = isFetchError(error) && !error.cancelled && error.status >= 400;
            reject(isAnswer ? new GrafanaError(error.status, error.data) : error);
          },
        });
    }),
};

const GROUP = 'dashboard.grafana.app';
const FOLDER = 'grafana.app/folder';
const MESSAGE = 'grafana.app/message';
const FORMATS: ReadonlyMap<string, DashboardFormat> = new Map([
  ['v0alpha1', 'classic'],
  ['v1beta1', 'classic'],
  ['v1', 'classic'],
  ['v2beta1', 'v2'],
  ['v2', 'v2'],
]);

/** One saved state of a dashboard, as a save returns it. */
export interface SavedState {
  /** The uid in the address of the dashboard. */
  uid: string;
  /** The uid of the stored object. Another one means that the dashboard was deleted and created again. */
  objectUid: string;
  /** Names this state. A save or a delete needs it, so that it cannot replace the work of somebody else. */
  resourceVersion: string;
  /** The version number in the history of Grafana. The open page shows it too. */
  generation: number;
}

export interface StoredDashboard extends SavedState {
  document: DashboardDocument;
  /** The API version it is stored with. Another one would convert the dashboard when it is saved. */
  version: string;
  /** Undefined in the root. */
  folderUid?: string;
  /** Why this user or this plugin must not save it, as a sentence for the model. */
  readOnly?: string;
  /** Everything else that Grafana keeps beside the spec. A save has to send it back. */
  metadata: JsonObject;
}

/** Reads a dashboard in the format it is stored in. */
export async function loadDashboard(
  server: DashboardServer,
  uid: string,
  signal: AbortSignal
): Promise<StoredDashboard> {
  if (!/^[\w-][\w.-]*$/.test(uid)) {
    throw await noSuchDashboard(server, uid, 404, signal);
  }
  let version = 'v2';
  // any version can be read, and the answer names the stored one. a save in between can change that
  for (let attempt = 0; attempt < 3; attempt++) {
    const path = `${dashboardsPath(server, version)}/${uid}/dto`;
    const answer = await send(server, { method: 'GET', path }, signal);
    if (answer instanceof GrafanaError) {
      throw [403, 404].includes(answer.status)
        ? await noSuchDashboard(server, uid, answer.status, signal)
        : failure(answer, 'The dashboard was not read', {});
    }
    const name = textOf(getIn(answer, ['metadata', 'name']));
    if (name && name !== uid) {
      throw otherAnswer('dashboard', uid);
    }
    const stored = textOf(getIn(answer, ['status', 'conversion', 'storedVersion'])) || version;
    if (stored === version) {
      return readStored(answer, version);
    }
    if (!FORMATS.has(stored)) {
      throw new ToolFailure(
        `The dashboard ${quoted(uid, 100)} is stored in the format ${quoted(stored, 40)}, which this assistant cannot read. Ask the user to open it in Grafana and to save it once.`
      );
    }
    version = stored;
  }
  throw new ToolFailure('The dashboard is being saved by somebody else right now. Read it again.');
}

/** With the uids of dashboards whose title fits, because a model often sends a title. */
async function noSuchDashboard(
  server: DashboardServer,
  uid: string,
  status: number,
  signal: AbortSignal
): Promise<ToolFailure> {
  const similar = await searchDashboards(server, { search: uid, limit: 20 }, signal);
  const names = similar.map((found) => `${quoted(found.title, 100)} has the uid ${quotedName(found.uid)}`);
  const reason =
    status === 403
      ? `The user has no right to read the dashboard ${quoted(uid, 100)}.`
      : `There is no dashboard with the uid ${quoted(uid, 100)}.`;
  const hint = names.length > 0 ? `By title: ${names.join(', ')}.` : 'Find others with find_dashboards.';
  return new ToolFailure(`${reason} ${hint}`);
}

/** A cache or a proxy can give the answer to another request. What it names is not what was asked for. */
function otherAnswer(kind: 'dashboard' | 'folder' | 'library panel', asked: string): ToolFailure {
  return new ToolFailure(
    `Grafana answered with another ${kind} than ${quoted(asked, 100)}, so it was not read. Make the call again.`
  );
}

function readStored(answer: unknown, version: string): StoredDashboard {
  const state = readState(answer);
  const format = FORMATS.get(version);
  if (!state || !format) {
    throw new ToolFailure('Grafana sent an answer that is not a dashboard.');
  }
  const metadata = omit(objectOf(getIn(answer, ['metadata'])), ['managedFields']);
  const folderUid = textOf(getIn(metadata, ['annotations', FOLDER]));
  const readOnly = whyReadOnly(objectOf(metadata.annotations), getIn(answer, ['access', 'canSave']) === true);
  return {
    ...state,
    document: readDocument(format, getIn(answer, ['spec'])),
    version,
    ...(folderUid && { folderUid }),
    ...(readOnly !== undefined && { readOnly }),
    metadata,
  };
}

function readDocument(format: DashboardFormat, spec: unknown): DashboardDocument {
  try {
    return openDashboard(format, spec);
  } catch (error) {
    throw error instanceof DashboardError ? new ToolFailure(error.message) : error;
  }
}

/** Grafana saves a dashboard that comes from a file without any complaint, and one from Git as a commit. */
function whyReadOnly(annotations: JsonObject, canSave: boolean): string | undefined {
  const manager = textOf(annotations['grafana.app/managedBy']);
  if (manager && (manager === 'repo' || annotations['grafana.app/managerAllowsEdits'] !== 'true')) {
    return `This dashboard is managed outside of Grafana (${quoted(manager, 60)}), so a change has to be made there.`;
  }
  return canSave ? undefined : 'The user has no right to save this dashboard.';
}

function readState(answer: unknown): SavedState | undefined {
  const text = (name: string) => textOf(getIn(answer, ['metadata', name]));
  const [uid, objectUid, resourceVersion] = [text('name'), text('uid'), text('resourceVersion')];
  const generation = getIn(answer, ['metadata', 'generation']);
  return uid && objectUid && resourceVersion && typeof generation === 'number'
    ? { uid, objectUid, resourceVersion, generation }
    : undefined;
}

/**
 * Saves another spec for a dashboard that was read before. `resourceVersion` is the state that the user saw: Grafana
 * refuses the save when the dashboard is in another one. Rejects with `outcomeUnknown` when no answer tells the result.
 */
export async function saveDashboard(
  server: DashboardServer,
  { version, uid, objectUid, metadata }: StoredDashboard,
  change: { spec: JsonObject; resourceVersion: string; message: string },
  signal: AbortSignal
): Promise<SavedState> {
  const body = {
    apiVersion: `${GROUP}/${version}`,
    kind: 'Dashboard',
    metadata: {
      ...metadata,
      resourceVersion: requireVersion(change.resourceVersion),
      annotations: withMessage(objectOf(metadata.annotations), change.message),
    },
    spec: change.spec,
  };
  const path = `${dashboardsPath(server, version)}/${pathSegment(uid)}`;
  const answer = await ask(server, { method: 'PUT', path, body }, signal, NOT_SAVED, {
    403: `${NOT_SAVED}: the user has no right to save this dashboard.`,
    409: `${NOT_SAVED}: the dashboard was changed or deleted after it was read. Read it again and repeat the change.`,
  });
  const saved = requireState(answer);
  if (saved.uid !== uid || saved.objectUid !== objectUid) {
    throw notCertain();
  }
  return saved;
}

/** In the root only an admin could open a new dashboard without the grant. A folder gives its own rights. */
export function placeOfNew(folderUid: string | undefined): JsonObject {
  return folderUid && folderUid !== ROOT ? { [FOLDER]: folderUid } : { [GRANT]: 'default' };
}

export const GRANT = 'grafana.app/grant-permissions';

/** Saves a new dashboard in a folder, or in the root without one. Grafana chooses its uid. */
export async function saveNewDashboard(
  server: DashboardServer,
  { document, folderUid, message }: { document: DashboardDocument; folderUid?: string; message: string },
  signal: AbortSignal
): Promise<SavedState> {
  const version = document.format === 'v2' ? 'v2' : 'v1';
  const place = placeOfNew(folderUid);
  const body = {
    apiVersion: `${GROUP}/${version}`,
    kind: 'Dashboard',
    metadata: { generateName: 'd', annotations: withMessage(place, message) },
    spec: document.spec,
  };
  const path = dashboardsPath(server, version);
  const answer = await ask(server, { method: 'POST', path, body }, signal, NOT_SAVED, {
    403: `${NOT_SAVED}: the user has no right to create a dashboard there. Choose another folder.`,
    404: `${NOT_SAVED}: the folder does not exist any more. Choose another one.`,
    409: `${NOT_SAVED}: Grafana chose a uid that is in use. Make the call again.`,
  });
  const saved = requireState(answer);
  // nobody knows the uid before, so only what was sent can be compared
  const savedIn = textOf(getIn(answer, ['metadata', 'annotations', FOLDER])) || ROOT;
  const [title, savedTitle] = [document.spec.title, getIn(answer, ['spec', 'title'])].map((text) =>
    textOf(text).trim()
  );
  if (savedIn !== (folderUid || ROOT) || savedTitle !== title) {
    throw notCertain();
  }
  return saved;
}

/** Deletes a dashboard only when it is still in the given state. */
export async function deleteDashboard(
  server: DashboardServer,
  { uid, objectUid, resourceVersion }: Omit<SavedState, 'generation'>,
  signal: AbortSignal
): Promise<void> {
  const preconditions = { uid: objectUid, resourceVersion: requireVersion(resourceVersion) };
  const body = { kind: 'DeleteOptions', apiVersion: 'v1', preconditions };
  const path = `${dashboardsPath(server, 'v2')}/${pathSegment(uid)}`;
  await ask(server, { method: 'DELETE', path, body }, signal, 'Nothing was deleted', {
    403: 'Nothing was deleted: the user has no right to delete this dashboard.',
    404: 'Nothing was deleted: the dashboard does not exist any more.',
    409: 'Nothing was deleted: the dashboard was changed or deleted in the meantime.',
  });
}

const NOT_SAVED = 'Nothing was saved';

/** Without a version Grafana overwrites what is there, and creates a deleted dashboard again. */
function requireVersion(resourceVersion: string): string {
  if (!/^\d+$/.test(resourceVersion)) {
    throw new ToolFailure(`${NOT_SAVED}: the version of the dashboard is not known. Read it again.`);
  }
  return resourceVersion;
}

/** The message of the save before stays on the dashboard and would be taken for the one of this save. */
function withMessage(annotations: JsonObject, message: string): JsonObject {
  return { ...omit(annotations, [MESSAGE]), ...(message && { [MESSAGE]: message }) };
}

function notCertain(): ToolFailure {
  return new ToolFailure(
    'Grafana answered the save with another dashboard, so it is not certain what was saved. Read the dashboard before anything else.',
    true
  );
}

function requireState(answer: unknown): SavedState {
  const state = readState(answer);
  if (!state) {
    throw new ToolFailure('Grafana did not say which version it saved.', true);
  }
  return state;
}

export interface FoundDashboard {
  uid: string;
  title: string;
  /** Empty in the root. */
  folder: string;
  tags: string[];
}

/** At most `limit` dashboards that this user can see. Grafana finds `search` as a part of the title. */
export async function searchDashboards(
  server: DashboardServer,
  { search = '', tag, folderUid, limit }: { search?: string; tag?: string; folderUid?: string; limit: number },
  signal: AbortSignal
): Promise<FoundDashboard[]> {
  const hits = await searchHits(server, 'dash-db', { query: search, tag, folderUIDs: folderUid, limit }, signal);
  return hits.map((hit) => ({
    uid: textOf(getIn(hit, ['uid'])),
    title: textOf(getIn(hit, ['title'])),
    folder: textOf(getIn(hit, ['folderTitle'])),
    tags: listOf(getIn(hit, ['tags'])).filter((item) => typeof item === 'string'),
  }));
}

export interface Folder {
  /** `general` is the root. */
  uid: string;
  title: string;
  /** Whether this user can save a dashboard there. Undefined for the root, see `canCreateInRoot`. */
  canSave?: boolean;
}

/** Finds a folder by its uid, else by its exact title when only one has it. */
export async function findFolder(server: DashboardServer, uidOrTitle: string, signal: AbortSignal): Promise<Folder> {
  const byUid = await readFolder(server, uidOrTitle, signal);
  if (byUid) {
    return byUid;
  }
  const hits = (await searchHits(server, 'dash-folder', { query: uidOrTitle, limit: MAX_FOLDERS }, signal)).map(
    (hit) => ({ uid: textOf(getIn(hit, ['uid'])), title: textOf(getIn(hit, ['title'])) })
  );
  const exact = hits.filter(({ title }) => title === uidOrTitle);
  const found = exact.length === 1 && (await readFolder(server, exact[0].uid, signal));
  if (found) {
    return found;
  }
  const names = (exact.length > 0 ? exact : hits).slice(0, 20);
  const list = names.map(({ uid, title }) => `${quoted(title, 100)} (uid ${quoted(uid, 100)})`).join(', ');
  const name = quoted(uidOrTitle, 100);
  throw new ToolFailure(
    exact.length > 1
      ? `${exact.length} folders have the title ${name}. Send the uid of one: ${list}.`
      : `The user sees no folder with the uid or the exact title ${name}. ${names.length > 0 ? `Similar ones: ${list}.` : 'The uid of the root is general.'}`
  );
}

const MAX_FOLDERS = 100;
/** The uid of the place outside of all folders. */
export const ROOT = 'general';

/** Undefined when the user cannot see such a folder. An editor gets the status 403 also for one that does not exist. */
export async function readFolder(
  server: DashboardServer,
  uid: string,
  signal: AbortSignal
): Promise<Folder | undefined> {
  if (!/^[\w-]+$/.test(uid)) {
    return undefined;
  }
  const answer = await send(server, { method: 'GET', path: `/api/folders/${uid}` }, signal);
  if (answer instanceof GrafanaError) {
    if ([403, 404].includes(answer.status)) {
      return undefined;
    }
    throw failure(answer, 'The folder was not read', {});
  }
  if (getIn(answer, ['uid']) !== uid) {
    throw otherAnswer('folder', uid);
  }
  const right = uid === ROOT ? {} : { canSave: getIn(answer, ['canSave']) === true };
  return { uid, title: textOf(getIn(answer, ['title'])), ...right };
}

/** The folder object denies it for the root also to an editor who can, so this asks for the rights of the user. */
export async function canCreateInRoot(server: DashboardServer, signal: AbortSignal): Promise<boolean> {
  const path = '/api/access-control/user/permissions';
  const answer = await ask(server, { method: 'GET', path }, signal, 'The rights of the user were not read', {});
  return listOf(getIn(answer, ['dashboards:create'])).some(
    (scope) => scope === `folders:uid:${ROOT}` || ['*', 'folders:*', 'folders:uid:*'].includes(textOf(scope))
  );
}

async function searchHits(
  server: DashboardServer,
  type: 'dash-db' | 'dash-folder',
  parameters: Record<string, string | number | undefined>,
  signal: AbortSignal
): Promise<unknown[]> {
  const given = Object.entries(parameters).flatMap(([name, value]) => (value ? [[name, String(value)]] : []));
  const path = `/api/search?${new URLSearchParams([['type', type], ...given])}`;
  const answer = await ask(server, { method: 'GET', path }, signal, 'The search failed', {});
  if (!Array.isArray(answer)) {
    throw new ToolFailure('Grafana sent an answer that is not a list of dashboards.');
  }
  return answer;
}

/** The definition of a library panel: classic JSON without a place. */
export async function loadLibraryPanel(server: DashboardServer, uid: string, signal: AbortSignal): Promise<JsonObject> {
  const path = `/api/library-elements/${pathSegment(uid)}`;
  const answer = await ask(server, { method: 'GET', path }, signal, 'The library panel was not read', {
    403: 'The user has no right to read the library panel.',
    404: 'The library panel does not exist any more.',
  });
  const model = getIn(answer, ['result', 'model']);
  if (!isObject(model)) {
    throw new ToolFailure('Grafana sent an answer that is not a library panel.');
  }
  if (getIn(answer, ['result', 'uid']) !== uid) {
    throw otherAnswer('library panel', uid);
  }
  return model;
}

function dashboardsPath(server: DashboardServer, version: string): string {
  return `/apis/${GROUP}/${version}/namespaces/${encodeURIComponent(server.namespace())}/dashboards`;
}

/** `failed` starts the message for a status that `sentences` does not name. */
async function ask(
  server: DashboardServer,
  request: ServerRequest,
  signal: AbortSignal,
  failed: string,
  sentences: Record<number, string>
): Promise<unknown> {
  const answer = await send(server, request, signal);
  if (answer instanceof GrafanaError) {
    throw failure(answer, failed, sentences);
  }
  return answer;
}

/** Gives an answer with an error status as a value. Rejects when there is no answer. */
function send(server: DashboardServer, request: ServerRequest, signal: AbortSignal): Promise<unknown> {
  return withDeadline<unknown>(
    (deadline) =>
      server.send(request, deadline).catch((error: unknown) => {
        if (error instanceof GrafanaError) {
          return error;
        }
        throw deadline.aborted
          ? deadline.reason
          : new ToolFailure('The connection failed before an answer came back.', true);
      }),
    signal,
    () => new ToolFailure(DEADLINE_TEXT, true)
  );
}

function failure({ status, body }: GrafanaError, failed: string, sentences: Record<number, string>): ToolFailure {
  // a timeout or a fault on the way does not say whether the request took effect
  if (status >= 500 || status === 408 || status === 499) {
    return new ToolFailure(`Grafana answered with status ${status}${detail(body)}.`, true);
  }
  return new ToolFailure(sentences[status] ?? `${failed}: Grafana answered with status ${status}${detail(body)}.`);
}

/** The reason that Grafana gives. It can be empty, and a gateway answers with a page. */
function detail(body: unknown): string {
  const text = textOf(getIn(body, ['message']));
  return text ? `: ${quoted(text, 500)}` : '';
}
