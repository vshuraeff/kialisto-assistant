import React, { useEffect, useId, useRef, useState } from 'react';
import { css } from '@emotion/css';
import { OrgRole, type GrafanaTheme2 } from '@grafana/data';
import { config, getBackendSrv } from '@grafana/runtime';
import { Badge, Banner, Button, ConfirmModal, Stack, Text, useStyles2 } from '@grafana/ui';

import { isOtherUser, OTHER_USER } from '../assistant/viewer';
import { requestOptions } from '../chat/backendStorage';
import { PLUGIN_ID } from '../constants';
import {
  SCOPES,
  parseList,
  parseMcpServer,
  parseMcpTools,
  toErrorBody,
  type CreateInput,
  type McpServer,
  type McpServerFields,
  type McpToolsResponse,
  type Scope,
  type UpdateInput,
} from '../contracts';
import { isObject } from '../contracts/parse';
import { mcpSource } from '../tools/mcp';
import { McpServerForm } from './McpServerForm';

const resources = `/api/plugins/${PLUGIN_ID}/resources/v1/mcp`;
const scopeLabel = { user: 'Personal', org: 'Shared' } satisfies Record<Scope, string>;
const parseServers = parseList(parseMcpServer);

type ServerList = { items: McpServer[] } | { error: string };
type Catalog = { result: McpToolsResponse } | { error: string } | 'loading' | undefined;
type Selection = { scope: Scope; server?: McpServer };
type Problem = { message: string; reviewList?: boolean };

const getStyles = (theme: GrafanaTheme2) => ({
  root: css({ width: '100%', maxWidth: 760, minWidth: 0 }),
  scope: css({ borderTop: `1px solid ${theme.colors.border.weak}`, paddingTop: theme.spacing(2), minWidth: 0 }),
  server: css({
    padding: theme.spacing(1, 1.5),
    background: theme.colors.background.secondary,
    borderRadius: theme.shape.radius.default,
    overflowWrap: 'anywhere',
  }),
});

function saveProblem(failure: unknown, creating: boolean): Problem {
  const code =
    isObject(failure) && typeof failure.status === 'number'
      ? toErrorBody(failure.status, failure.data).code
      : 'internal';
  switch (code) {
    case 'version_conflict':
      return {
        message: 'This service changed since you opened it. Reopen it before saving.',
        reviewList: true,
      };
    case 'not_found':
      return { message: 'This service is no longer available. Check the refreshed list.', reviewList: true };
    case 'identity_missing':
      return {
        message: 'Grafana could not verify your identity. Check the refreshed list and your Grafana session.',
        reviewList: true,
      };
    case 'identity_changed':
      return { message: OTHER_USER };
    case 'forbidden':
      return { message: 'You no longer have permission to manage this service.', reviewList: true };
    case 'invalid_request':
      return { message: 'Check the service name, address and any headers, then save again.' };
    case 'not_configured':
    case 'storage_unavailable':
      return {
        message:
          'The service settings could not be saved. Ask your Grafana operator to check storage and the header encryption key.',
      };
    case 'payload_too_large':
      return {
        message: 'The service or list exceeds its size limit. Use fewer settings or remove an unused service.',
      };
    case 'too_many_requests':
      return { message: 'Too many changes are running. Wait for one to finish, then try again.' };
    default:
      return {
        message: creating
          ? 'Could not confirm creation. Check the refreshed list before adding this service again.'
          : 'Could not confirm the change. Check the refreshed list before trying again.',
        reviewList: true,
      };
  }
}

function listProblem(failure: unknown, scope: Scope): string {
  if (isObject(failure) && typeof failure.status === 'number') {
    const error = toErrorBody(failure.status, failure.data);
    if (error.code === 'identity_changed') {
      return OTHER_USER;
    }
    if (scope === 'user' && error.code === 'identity_missing') {
      return 'Private identity unavailable. Check your Grafana session and retry.';
    }
    if (error.code === 'storage_unavailable') {
      return 'Service storage is unavailable. Ask your Grafana operator to check storage or signing keys.';
    }
  }
  return `Could not load ${scopeLabel[scope].toLowerCase()} services.`;
}

export function McpServerEditor() {
  const user = config.bootData.user;
  return (
    <Manager
      key={JSON.stringify([user.orgId, user.id, user.orgRole, user.isSignedIn])}
      admin={user.isSignedIn && user.orgRole === OrgRole.Admin}
    />
  );
}

function Manager({ admin }: { admin: boolean }) {
  const styles = useStyles2(getStyles);
  const title = useId();
  const checkHelp = useId();
  const [lists, setLists] = useState<Partial<Record<Scope, ServerList>>>({});
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState<Selection>();
  const [deleting, setDeleting] = useState<McpServer>();
  const [catalog, setCatalog] = useState<Catalog>();
  const discoveryRequest = useRef<AbortController>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [notice, setNotice] = useState('');
  const canManage = (scope: Scope) => scope === 'user' || admin;
  const result = typeof catalog === 'object' && 'result' in catalog ? catalog.result : undefined;

  useEffect(() => {
    const abort = new AbortController();
    for (const scope of SCOPES) {
      getBackendSrv()
        .get<unknown>(`${resources}/servers?scope=${scope}`, undefined, undefined, {
          ...requestOptions(),
          abortSignal: abort.signal,
        })
        .then((body) => {
          if (!abort.signal.aborted) {
            const list = parseServers(body);
            if (list.items.some((server) => server.scope !== scope)) {
              setLists((lists) => ({ ...lists, [scope]: { error: 'Grafana returned servers in the wrong scope.' } }));
              return;
            }
            setLists((lists) => ({ ...lists, [scope]: list }));
          }
        })
        .catch((failure) => {
          if (!abort.signal.aborted) {
            setLists((lists) => ({ ...lists, [scope]: { error: listProblem(failure, scope) } }));
          }
        });
    }
    return () => abort.abort();
  }, [refresh]);

  useEffect(() => () => discoveryRequest.current?.abort(), []);

  function invalidateDiscovery() {
    discoveryRequest.current?.abort();
    discoveryRequest.current = undefined;
    setCatalog(undefined);
  }

  function reloadLists() {
    invalidateDiscovery();
    setLists({});
    setRefresh((value) => value + 1);
  }

  async function discover() {
    if (discoveryRequest.current) {
      return;
    }
    const abort = new AbortController();
    discoveryRequest.current = abort;
    setCatalog('loading');
    try {
      const body = await getBackendSrv().get<unknown>(`${resources}/tools`, undefined, undefined, {
        ...requestOptions(),
        abortSignal: abort.signal,
      });
      if (!abort.signal.aborted) {
        setCatalog({ result: parseMcpTools(body) });
      }
    } catch (failure) {
      if (!abort.signal.aborted) {
        setCatalog({
          error: isOtherUser(failure)
            ? OTHER_USER
            : 'Could not check service connections. Check your Grafana session and try again.',
        });
      }
    } finally {
      if (discoveryRequest.current === abort) {
        discoveryRequest.current = undefined;
      }
    }
  }

  function updateList(scope: Scope, id: string, replacement?: McpServer) {
    setLists((lists) => {
      const list = lists[scope];
      if (!list || 'error' in list) {
        return lists;
      }
      const others = list.items.filter((server) => server.id !== id);
      return { ...lists, [scope]: { items: replacement ? [replacement, ...others] : others } };
    });
    invalidateDiscovery();
    mcpSource.registrationsChanged();
  }

  function select(next?: Selection) {
    setSelection(next);
    setProblem(undefined);
    setNotice('');
  }

  function reportFailure(failure: unknown, creating: boolean) {
    const issue = saveProblem(failure, creating);
    setProblem(issue);
    if (issue.reviewList) {
      reloadLists();
      mcpSource.registrationsChanged();
    }
  }

  async function save(fields: McpServerFields) {
    if (!selection || busy || !canManage(selection.scope) || problem?.reviewList) {
      return;
    }
    const { server, scope } = selection;
    setBusy(true);
    setProblem(undefined);
    try {
      const backend = getBackendSrv();
      const body = server
        ? await backend.put<unknown>(
            `${resources}/servers/${encodeURIComponent(server.id)}`,
            { ...fields, version: server.version } satisfies UpdateInput<McpServerFields>,
            requestOptions()
          )
        : await backend.post<unknown>(
            `${resources}/servers`,
            { ...fields, scope } satisfies CreateInput<McpServerFields>,
            requestOptions()
          );
      const saved = parseMcpServer(body);
      if (saved.scope !== scope || (server && saved.id !== server.id)) {
        throw new Error('Unexpected server in save response');
      }
      updateList(scope, saved.id, saved);
      select();
      setNotice(server ? 'Service saved.' : 'Service added.');
    } catch (failure) {
      reportFailure(failure, !server);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!deleting || busy || !canManage(deleting.scope)) {
      return;
    }
    const { id, scope, version } = deleting;
    setBusy(true);
    setProblem(undefined);
    setNotice('');
    try {
      await getBackendSrv().delete(
        `${resources}/servers/${encodeURIComponent(id)}?version=${version}`,
        undefined,
        requestOptions()
      );
      updateList(scope, id);
      setNotice('Service deleted.');
    } catch (failure) {
      reportFailure(failure, false);
    } finally {
      setBusy(false);
      setDeleting(undefined);
    }
  }

  const hasEnabledServer = Object.values(lists).some(
    (list) => 'items' in list && list.items.some((server) => server.enabled)
  );

  return (
    <section aria-labelledby={title} className={styles.root}>
      <Stack direction="column" gap={2}>
        <Stack alignItems="center" justifyContent="space-between" gap={1} wrap="wrap">
          <Stack alignItems="center" gap={1}>
            <Text id={title} element="h3" variant="h5">
              Extra services
            </Text>
            <Badge color="blue" text="Optional" />
          </Stack>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            icon="sync"
            aria-describedby={checkHelp}
            disabled={busy || catalog === 'loading' || !hasEnabledServer}
            onClick={discover}
          >
            {catalog === 'loading' ? 'Checking connections…' : 'Check connections'}
          </Button>
        </Stack>
        <Text element="p">
          Connect a service such as a ticket system so the assistant can use its tools. Grafana data, dashboards and
          queries are built in.
        </Text>
        <div>
          <Text id={checkHelp} element="p" color="secondary" variant="bodySmall">
            {hasEnabledServer
              ? 'Checks saved, enabled connections. Open a service and expand Advanced to see its tools.'
              : 'Save and enable a service to check its connection.'}
          </Text>
          <div role="status">
            {result && (
              <Text color="secondary" variant="bodySmall">
                {result.items.length} {result.items.length === 1 ? 'tool' : 'tools'} available.
                {result.failures.length > 0 && ' Some connections failed. Check the messages for each service.'}
              </Text>
            )}
          </div>
        </div>
        {typeof catalog === 'object' && 'error' in catalog && <Banner variant="warning" title={catalog.error} />}
        {problem && (
          <Banner variant="error" title={problem.message}>
            {selection &&
              (problem.reviewList
                ? 'Your draft is still open. Close it to check the refreshed list.'
                : 'Your draft is still open.')}
          </Banner>
        )}
        {notice && <Banner variant="success" title={notice} />}
        {selection ? (
          <McpServerForm
            scope={selection.scope}
            server={selection.server}
            readOnly={!canManage(selection.scope)}
            busy={busy}
            saveBlocked={Boolean(problem?.reviewList)}
            discovery={result}
            onSave={save}
            onClose={() => select()}
          />
        ) : (
          SCOPES.map((scope) => {
            const list = lists[scope];
            const canEdit = canManage(scope);
            const label = scopeLabel[scope];
            return (
              <div className={styles.scope} key={scope}>
                <Stack direction="column" gap={1}>
                  <Stack alignItems="center" justifyContent="space-between" gap={1} wrap="wrap">
                    <div>
                      <Text element="h4" variant="h6">
                        {label}
                      </Text>
                      <Text color="secondary" variant="bodySmall">
                        {scope === 'user'
                          ? 'Only you can use and manage these connections.'
                          : 'Everyone in this organization can use enabled connections. Only admins can change them.'}
                      </Text>
                    </div>
                    {canEdit && (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="plus"
                        aria-label={`Add ${label.toLowerCase()} service`}
                        disabled={!list || 'error' in list || busy}
                        onClick={() => select({ scope })}
                      >
                        Add service
                      </Button>
                    )}
                  </Stack>
                  {!list ? (
                    <Text color="secondary">Loading services…</Text>
                  ) : 'error' in list ? (
                    <Banner variant="warning" title={list.error}>
                      <Button size="sm" variant="secondary" disabled={busy} onClick={reloadLists}>
                        Retry loading services
                      </Button>
                    </Banner>
                  ) : !list.items.length ? (
                    <Text color="secondary">
                      {scope === 'user'
                        ? 'No personal services. You can still use Grafana and any enabled shared services.'
                        : 'No shared services. Admins can share a service such as an inventory system.'}
                    </Text>
                  ) : (
                    <Stack role="list" direction="column" gap={1}>
                      {list.items.map((server) => {
                        const failure = result?.failures.find(({ serverId }) => serverId === server.id);
                        const toolCount = result?.items.filter(({ serverId }) => serverId === server.id).length;
                        return (
                          <div role="listitem" className={styles.server} key={server.id}>
                            <Stack direction="column" gap={1}>
                              <Stack alignItems="center" justifyContent="space-between" gap={1} wrap="wrap">
                                <div>
                                  <Text weight="medium">{server.name}</Text>{' '}
                                  <Text color="secondary" variant="bodySmall">
                                    {server.enabled ? 'Enabled' : 'Disabled'}
                                    {server.enabled &&
                                      !failure &&
                                      toolCount !== undefined &&
                                      ` · ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`}
                                  </Text>
                                </div>
                                <Stack gap={1} wrap="wrap">
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={busy}
                                    aria-label={`${canEdit ? 'Edit' : 'View'} ${server.name}`}
                                    onClick={() => select({ scope, server })}
                                  >
                                    {canEdit ? 'Edit' : 'View'}
                                  </Button>
                                  {canEdit && (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      disabled={busy}
                                      aria-label={`Delete ${server.name}`}
                                      onClick={() => setDeleting(server)}
                                    >
                                      Delete
                                    </Button>
                                  )}
                                </Stack>
                              </Stack>
                              {failure && (
                                <Text color="warning" variant="bodySmall">
                                  {failure.error.message}
                                </Text>
                              )}
                            </Stack>
                          </div>
                        );
                      })}
                    </Stack>
                  )}
                </Stack>
              </div>
            );
          })
        )}
      </Stack>
      {deleting && (
        <ConfirmModal
          isOpen
          title="Delete service?"
          body={`Delete “${deleting.name}” and its saved headers and approval exceptions?`}
          confirmText="Delete"
          confirmVariant="destructive"
          disabled={busy}
          onConfirm={remove}
          onDismiss={() => {
            if (!busy) {
              setDeleting(undefined);
            }
          }}
        />
      )}
    </section>
  );
}
