import { config } from '@grafana/runtime';

import { GRAFANA_SESSION_ENDED, renewSession } from '../../agent/chatTransport';
import { PLUGIN_ID } from '../../constants';
import {
  parseErrorBody,
  parseMcpCallResult,
  toolResult,
  type ErrorCode,
  type McpCallRequest,
  type McpServer,
  type McpTool,
  type WriteTool,
} from '../../contracts';
import { isObject } from '../../contracts/parse';
import { pageIdentityHeaders } from '../../assistant/viewer';

export const mcpResources = `/api/plugins/${PLUGIN_ID}/resources/v1/mcp`;

export function orgHeader(orgId: number) {
  return { 'X-Grafana-Org-Id': String(orgId) };
}

const PRE_DISPATCH = new Map<ErrorCode, number>([
  ['approval_required', 403],
  ['not_found', 404],
  ['not_configured', 503],
  ['invalid_request', 400],
  ['version_conflict', 409],
  ['too_many_requests', 429],
  ['destination_denied', 403],
  ['identity_missing', 403],
  ['identity_changed', 403],
]);

const CHANGED =
  'The MCP tool list changed, so this tool cannot run any more in this answer. Do not call it again now and do not look for the answer elsewhere. Ask the user to send the message again, because the tool can be used again after that.';
const STALE_ERRORS: ErrorCode[] = ['version_conflict', 'not_found', 'approval_required'];

export function remoteTool(
  name: string,
  tool: McpTool,
  server: McpServer,
  /** For whom the tool was listed. `actor` is the name that the backend gave to this user in the list. */
  { orgId, userId, login, actor }: { orgId: number; userId: number; login: string; actor: string },
  isCurrent: () => boolean,
  onStale: () => void
): WriteTool<Record<string, unknown>> {
  const target = { actor, serverId: server.id, serverVersion: server.version, tool: tool.name };
  return {
    name,
    effect: 'write',
    description: `On MCP server ${server.name}. ${tool.description || tool.name}`,
    parameters: tool.parameters,
    async preview(args, context) {
      context.signal.throwIfAborted();
      if (!isCurrent()) {
        throw new Error(CHANGED);
      }
      return {
        title: `Run ${tool.name}`,
        target: `${server.name} (${server.url})`,
        changes: Object.entries(args).map(([setting, value]) => ({
          setting,
          before: null,
          after: JSON.stringify(value),
        })),
      };
    },
    async execute(args, { signal, maxResultChars }) {
      signal.throwIfAborted();
      const refused = (message: string) => toolResult(message, { maxChars: maxResultChars, isError: true });
      if (!isCurrent()) {
        return refused(CHANGED);
      }
      // never true for an exempt tool, also after a question, so that the backend refuses an exemption that was taken back
      const input: McpCallRequest = { ...target, arguments: args, approved: tool.requiresApproval };
      // a direct request avoids the backend client's login renewal or retry after dispatch.
      const bodyJson = JSON.stringify(input);
      const send = () =>
        fetch(`${config.appSubUrl}${mcpResources}/call`, {
          method: 'POST',
          mode: 'same-origin',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            ...orgHeader(orgId),
            ...pageIdentityHeaders({ orgId, login }),
          },
          body: bodyJson,
          signal,
        });
      let response = await send();
      signal.throwIfAborted();
      // the plugin never returns 401, so Grafana refused this request before dispatch.
      if (response.status === 401) {
        const renewal = await renewSession(signal);
        signal.throwIfAborted();
        const user = renewal?.user;
        if (!isObject(user) || user.id !== userId || user.orgId !== orgId) {
          return refused(GRAFANA_SESSION_ENDED);
        }
        if (!isCurrent()) {
          return refused(CHANGED);
        }
        response = await send();
        signal.throwIfAborted();
        if (response.status === 401) {
          return refused(GRAFANA_SESSION_ENDED);
        }
      }
      const body: unknown = await response.json();
      signal.throwIfAborted();
      if (!response.ok) {
        const error = parseErrorBody(isObject(body) ? body.error : undefined);
        if (PRE_DISPATCH.get(error.code) !== response.status) {
          throw new Error('The MCP tool outcome is unknown.');
        }
        if (STALE_ERRORS.includes(error.code)) {
          onStale();
          return refused(CHANGED);
        }
        if (error.code === 'identity_missing') {
          onStale();
        }
        return refused(error.message);
      }
      const result = parseMcpCallResult(body);
      const bounded = toolResult(result.text, { maxChars: maxResultChars, isError: result.isError });
      return { ...bounded, truncated: bounded.truncated || result.truncated };
    },
  };
}
