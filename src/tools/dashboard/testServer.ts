import { GrafanaError } from '../query';
import type { DashboardServer, ServerRequest } from './access';
import { getIn, objectOf, omit, textOf, type JsonObject } from './json';

interface Stored {
  version: string;
  spec: JsonObject;
  annotations: JsonObject;
  resourceVersion: number;
  generation: number;
  objectUid: string;
}

export interface FakeServer extends DashboardServer {
  requests: ServerRequest[];
  /** Without the reads. */
  writes(): ServerRequest[];
  dashboards: Map<string, Stored>;
  /** Puts a dashboard there, or saves one again as somebody else. */
  put(uid: string, spec: JsonObject, changes?: { version?: string; annotations?: JsonObject }): void;
  /** By uid. False for a folder that the user can only see. */
  folders: Map<string, { title: string; canSave: boolean }>;
  /** Answers for `canSave` of a dashboard, used up one by one. Then it is true. */
  rights: boolean[];
  canCreateInRoot: boolean;
  /** Definitions of library panels by uid. */
  library: Map<string, JsonObject>;
  /** Runs before each request. What it throws is the answer. */
  before?: (request: ServerRequest) => void | Promise<void>;
  /** Puts something else in the place of an answer. */
  instead?: (request: ServerRequest, answer: any) => unknown;
}

/** Behaves like Grafana 13.4.0 as far as testdata/dashboards/api.json and the facts about its versions go. */
export function fakeServer(): FakeServer {
  let counter = 100;
  const server: FakeServer = {
    requests: [],
    writes: () => server.requests.filter(({ method }) => method !== 'GET'),
    dashboards: new Map(),
    folders: new Map([
      ['open-folder', { title: 'Open folder', canSave: true }],
      ['view-folder', { title: 'View folder', canSave: false }],
    ]),
    rights: [],
    canCreateInRoot: true,
    library: new Map(),
    namespace: () => 'default',
    put: (uid, spec, { version, annotations } = {}) => {
      const old = server.dashboards.get(uid);
      counter++;
      server.dashboards.set(uid, {
        version: version ?? old?.version ?? 'v1',
        spec,
        annotations: annotations ?? old?.annotations ?? {},
        resourceVersion: counter,
        generation: (old?.generation ?? 0) + 1,
        objectUid: old?.objectUid ?? `object-${counter}`,
      });
    },
    send: async (request, signal) => {
      server.requests.push(request);
      await server.before?.(request);
      if (signal.aborted) {
        throw signal.reason;
      }
      // what is sent and what comes back are never the same objects
      const given = JSON.parse(JSON.stringify(answer(request)));
      return server.instead ? server.instead(request, given) : given;
    },
  };
  return server;

  function answer({ method, path, body }: ServerRequest): unknown {
    const [, version = '', uid] =
      /^\/apis\/dashboard\.grafana\.app\/(\w+)\/.*\/dashboards(?:\/([^/]+))?/.exec(path) ?? [];
    if (version) {
      return method === 'POST' ? create(version, body) : change(method, version, uid, body);
    }
    if (path === '/api/access-control/user/permissions') {
      return { 'dashboards:create': server.canCreateInRoot ? ['folders:uid:general'] : ['folders:uid:open-folder'] };
    }
    const folder = path.startsWith('/api/folders/') ? path.slice('/api/folders/'.length) : undefined;
    if (folder !== undefined) {
      const found = server.folders.get(folder);
      if (!found) {
        throw new GrafanaError(404, { message: 'folder not found' });
      }
      return { uid: folder, ...found };
    }
    const element = path.startsWith('/api/library-elements/') ? path.slice('/api/library-elements/'.length) : undefined;
    if (element !== undefined) {
      const model = server.library.get(element);
      if (!model) {
        throw new GrafanaError(404, { message: 'library element could not be found' });
      }
      return { result: { uid: element, model } };
    }
    return [];
  }

  function create(version: string, body: JsonObject | undefined): unknown {
    const uid = `dnew${counter}`;
    server.put(uid, objectOf(body?.spec), { version, annotations: storedAnnotations(body) });
    return object(uid);
  }

  function change(
    method: ServerRequest['method'],
    version: string,
    uid: string,
    body: JsonObject | undefined
  ): unknown {
    const stored = server.dashboards.get(uid);
    if (method === 'GET') {
      if (!stored) {
        throw new GrafanaError(404, { message: 'not found' });
      }
      return {
        ...object(uid),
        status: stored.version === version ? {} : { conversion: { failed: false, storedVersion: stored.version } },
        // the first read of a dashboard only finds out its version
        access: { canSave: stored.version === version ? (server.rights.shift() ?? true) : true },
      };
    }
    const at = method === 'PUT' ? ['metadata'] : ['preconditions'];
    const sent = textOf(getIn(body, [...at, 'resourceVersion']));
    if (!stored || sent !== String(stored.resourceVersion)) {
      throw new GrafanaError(409, { reason: 'Conflict', message: 'the object has been modified' });
    }
    if (method === 'DELETE') {
      server.dashboards.delete(uid);
      return { status: 'Success' };
    }
    server.put(uid, objectOf(body?.spec), { version, annotations: storedAnnotations(body) });
    return object(uid);
  }

  function object(uid: string) {
    const { spec, annotations, resourceVersion, generation, objectUid } = server.dashboards.get(uid)!;
    return {
      metadata: { name: uid, uid: objectUid, resourceVersion: String(resourceVersion), generation, annotations },
      spec,
    };
  }
}

const storedAnnotations = (body: JsonObject | undefined) =>
  omit(objectOf(getIn(body, ['metadata', 'annotations'])), ['grafana.app/grant-permissions']);
