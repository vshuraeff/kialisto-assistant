import { getBackendSrv } from '@grafana/runtime';

import { untilAborted } from '../../agent/modelRequest';
import { canonicalJson } from '../../agent/schema';
import type { AssistantSource } from '../../assistant/source';
import { isOtherUser, OTHER_USER, pageIdentityHeaders, viewer, type Viewer } from '../../assistant/viewer';
import {
  parseList,
  parseMcpServer,
  parseMcpTools,
  SCOPES,
  type AssistantTool,
  type McpServer,
  type McpTool,
  type WriteTool,
} from '../../contracts';
import { isObject } from '../../contracts/parse';
import { mcpResources, orgHeader, remoteTool } from './remoteTool';

const CATALOG_TTL = 60_000;
const FAILURE_BACKOFF = 15_000;
const DISCOVERY_TIMEOUT = 70_000;
const PARTIAL_CATALOG = 'Some MCP tools could not be discovered.';
const UNVERIFIED_CATALOG =
  'MCP tools in chat require a verified Grafana user, so ask your administrator to check identity verification.';
const HASH_START = BigInt('0xcbf29ce484222325');
const HASH_PRIME = BigInt('0x100000001b3');
const parseServers = parseList(parseMcpServer);

interface Offered {
  signature: string;
  tool: WriteTool;
}

export function createMcpSource(): AssistantSource & { registrationsChanged(): void } {
  const listeners = new Set<() => void>();
  let owner: string | undefined;
  let offered = new Map<string, Offered>();
  /** The tools that their manager exempted, each with the check that its offer still holds. */
  const exempt = new WeakMap<AssistantTool, () => boolean>();
  let issue: string | undefined;
  let flight: AbortController | undefined;
  let refreshAfter = 0;
  let catalogEpoch = 0;

  function notify() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // a subscriber cannot prevent the source from publishing.
      }
    }
  }

  function startDiscovery(actor: Viewer) {
    // discovery has its own deadline because it can outlive the turn that started it.
    flight = new AbortController();
    void discover(actor, flight);
  }

  function discardCatalog() {
    catalogEpoch++;
    flight?.abort();
    flight = undefined;
    offered.clear();
    issue = undefined;
    refreshAfter = 0;
  }

  function reload(actor: Viewer) {
    discardCatalog();
    startDiscovery(actor);
    notify();
  }

  async function discover(actor: Viewer, controller: AbortController) {
    const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT);
    try {
      const next = await untilAborted(readCatalog(actor, controller.signal), controller.signal);
      if (flight !== controller || viewer()?.key !== actor.key) {
        return;
      }
      const tools = new Map<string, Offered>();
      const epoch = catalogEpoch;
      const sameViewer = () => viewer()?.key === actor.key;
      for (const { tool, server } of next.tools) {
        const name = modelName(tool, tools);
        const signature = canonicalJson([
          tool.serverId,
          tool.name,
          tool.description,
          tool.parameters,
          tool.requiresApproval,
          server.name,
          server.url,
          server.version,
          next.actor,
        ]);
        const isSameCatalog = () => sameViewer() && catalogEpoch === epoch;
        const isOffered = () => isSameCatalog() && offered.get(name)?.signature === signature;
        const remote = remoteTool(
          name,
          tool,
          server,
          { ...actor, actor: next.actor },
          () => {
            if (isOffered()) {
              return true;
            }
            if (isSameCatalog()) {
              reload(actor);
            }
            return false;
          },
          () => {
            if (sameViewer()) {
              reload(actor);
            }
          }
        );
        if (!tool.requiresApproval) {
          exempt.set(remote, isOffered);
        }
        tools.set(name, { signature, tool: remote });
      }
      offered = tools;
      issue = next.problem;
      refreshAfter = Date.now() + (issue ? FAILURE_BACKOFF : CATALOG_TTL);
    } catch (error) {
      if (flight !== controller || viewer()?.key !== actor.key) {
        return;
      }
      issue = isOtherUser(error)
        ? OTHER_USER
        : offered.size
          ? 'MCP tool discovery failed. The last tool list is still shown.'
          : 'MCP tools could not be loaded.';
      refreshAfter = Date.now() + FAILURE_BACKOFF;
    } finally {
      clearTimeout(timer);
      if (flight === controller) {
        flight = undefined;
      }
    }
    notify();
  }

  return {
    async refresh(signal) {
      if (signal.aborted) {
        return;
      }
      const actor = viewer();
      if (owner !== actor?.key) {
        const changed = offered.size > 0 || issue !== undefined;
        discardCatalog();
        owner = actor?.key;
        if (changed) {
          notify();
        }
      }
      if (actor && !flight && Date.now() >= refreshAfter) {
        startDiscovery(actor);
      }
    },
    registrationsChanged() {
      const actor = viewer();
      if (actor && owner === actor.key) {
        reload(actor);
      }
    },
    tools: () => (owner === viewer()?.key ? Array.from(offered.values(), ({ tool }) => tool) : []),
    runsWithoutApproval: (tool) => exempt.get(tool)?.() === true,
    problem: () => (owner === viewer()?.key ? issue : undefined),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const mcpSource = createMcpSource();

async function readCatalog(actor: Viewer, signal: AbortSignal) {
  const backend = getBackendSrv();
  const options = {
    abortSignal: signal,
    // the catalog and the name of the user in it must be those of the user of this page
    headers: { ...orgHeader(actor.orgId), ...pageIdentityHeaders(actor) },
    showErrorAlert: false,
    showSuccessAlert: false,
    validatePath: true,
  };
  const lists = await Promise.all(
    SCOPES.map(async (scope) => {
      try {
        const body = await backend.get<unknown>(
          `${mcpResources}/servers?scope=${scope}`,
          undefined,
          undefined,
          options
        );
        const { items } = parseServers(body);
        return items.every((server) => server.scope === scope) ? items : undefined;
      } catch (error) {
        if (isOtherUser(error)) {
          throw error;
        }
        return undefined;
      }
    })
  );
  signal.throwIfAborted();
  if (lists.every((list) => list === undefined)) {
    throw new Error('MCP server registrations could not be loaded.');
  }

  const servers = new Map<string, McpServer>();
  for (const server of lists.flatMap((list) => list ?? [])) {
    if (server.enabled) {
      servers.set(server.id, server);
    }
  }
  const partial = lists.some((list) => list === undefined);
  if (servers.size === 0) {
    return { tools: [], problem: partial ? PARTIAL_CATALOG : undefined, actor: '' };
  }
  const body = await backend.get<unknown>(`${mcpResources}/tools`, undefined, undefined, options);
  if (!isObject(body) || !Array.isArray(body.items)) {
    throw new Error('The MCP tool catalog could not be read.');
  }
  if (body.actor === '') {
    return { tools: [], problem: UNVERIFIED_CATALOG, actor: '' };
  }
  // discard unmatched registrations before the strict list parser reads tool metadata.
  const matches = body.items.flatMap((item: unknown) => {
    if (isObject(item) && typeof item.serverId === 'string') {
      const server = servers.get(item.serverId);
      if (server && item.serverVersion === server.version) {
        return [{ item, server }];
      }
    }
    return [];
  });
  const catalog = parseMcpTools({ ...body, items: matches.map(({ item }) => item) });
  const byTarget = new Map<string, { tool: McpTool; server: McpServer }>();
  for (const [i, tool] of catalog.items.entries()) {
    const { server } = matches[i];
    const key = targetKey(tool);
    if (!byTarget.has(key)) {
      byTarget.set(key, { tool, server });
    }
  }
  const tools = Array.from(byTarget)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, entry]) => entry);
  const problem =
    partial || catalog.failures.length > 0 || matches.length !== body.items.length ? PARTIAL_CATALOG : undefined;
  return { tools, problem, actor: catalog.actor };
}

function targetKey(tool: McpTool): string {
  return JSON.stringify([tool.serverId, tool.name]);
}

function modelName(tool: McpTool, offered: Map<string, Offered>): string {
  const slug = tool.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40);
  const target = targetKey(tool);
  let hash = HASH_START;
  for (let i = 0; i < target.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(target.charCodeAt(i))) * HASH_PRIME);
  }
  const base = `mcp_${slug}_${hash.toString(36)}`;
  let name = base;
  for (let i = 2; offered.has(name); i++) {
    name = `${base}_${i}`;
  }
  return name;
}
