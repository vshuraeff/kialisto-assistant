import React, { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  ConfirmModal,
  Field,
  Input,
  Stack,
  Switch,
  Text,
  useStyles2,
} from '@grafana/ui';

import { boundText, type McpServer, type McpServerFields, type McpToolsResponse, type Scope } from '../contracts';
import { useEditorDraft } from './useEditorDraft';

const MAX_DESCRIPTION_CHARS = 600;

interface Props {
  scope: Scope;
  server?: McpServer;
  readOnly: boolean;
  busy: boolean;
  saveBlocked: boolean;
  discovery?: McpToolsResponse;
  onSave: (fields: McpServerFields) => void;
  onClose: () => void;
}

interface HeaderRow {
  key: number;
  name: string;
  saved?: boolean;
  enterValue: boolean;
  hasValue: boolean;
}

const getStyles = (theme: GrafanaTheme2) => ({
  fieldset: css({ border: 0, margin: 0, padding: 0, minWidth: 0 }),
  wrapText: css({ minWidth: 0, overflowWrap: 'anywhere' }),
  credentials: css({ maxWidth: 420 }),
  advanced: css({
    '& > summary': { cursor: 'pointer', fontWeight: theme.typography.fontWeightMedium },
    '&[open] > summary': { marginBottom: theme.spacing(1) },
  }),
});

function endpointOrigin(value: string): string | undefined {
  const authority = /^(https?):\/\/([a-z0-9._-]+|\[[a-f0-9:.]+\])(?::([0-9]+))?(?:\/|$)/i.exec(value);
  if (!authority || /[\s\\?#]/.test(value)) {
    return undefined;
  }
  const [, rawScheme, rawHost, rawPort] = authority;
  const scheme = rawScheme.toLowerCase();
  const port = rawPort === undefined ? (scheme === 'https' ? 443 : 80) : Number(rawPort);
  if (port < 1 || port > 65535) {
    return undefined;
  }
  // preserve Go's DNS spelling for numeric hostnames and normalize only IPv6 literals.
  let host = rawHost.toLowerCase();
  if (host.startsWith('[')) {
    try {
      host = new URL(`http://${host}`).hostname;
    } catch {
      return undefined;
    }
  }
  return `${scheme}://${host}:${port}`;
}

export function McpServerForm({ scope, server, readOnly, busy, saveBlocked, discovery, onSave, onClose }: Props) {
  const styles = useStyles2(getStyles);
  const approvalId = useId();
  const heading = useRef<HTMLDivElement>(null);
  const advanced = useRef<HTMLDetailsElement>(null);
  const nextHeader = useRef(server?.headers.length ?? 0);
  const [name, setName] = useState(server?.name ?? '');
  const [url, setUrl] = useState(server?.url ?? '');
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [headers, setHeaders] = useState<HeaderRow[]>(
    () =>
      server?.headers.map(({ name, isSet }, key) => ({
        name,
        saved: isSet,
        key,
        enterValue: false,
        hasValue: false,
      })) ?? []
  );
  const [exceptions, setExceptions] = useState(server?.autoApprovedTools ?? []);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [missingValue, setMissingValue] = useState(false);
  const origin = endpointOrigin(url);
  const originChanged = Boolean(server && origin !== endpointOrigin(server.url));
  const changed =
    name !== (server?.name ?? '') ||
    url !== (server?.url ?? '') ||
    enabled !== (server?.enabled ?? true) ||
    headers.length !== (server?.headers.length ?? 0) ||
    headers.some((header) => header.hasValue || header.name !== server?.headers[header.key]?.name) ||
    exceptions.length !== (server?.autoApprovedTools.length ?? 0) ||
    exceptions.some((tool) => !server?.autoApprovedTools.includes(tool));

  useEffect(() => {
    heading.current?.focus();
  }, []);

  useEditorDraft(changed, busy);

  function changeUrl(value: string) {
    if (endpointOrigin(value) !== origin) {
      setHeaders((rows) => rows.map((row) => ({ ...row, enterValue: row.saved === undefined, hasValue: false })));
      setMissingValue(false);
    }
    setUrl(value);
  }

  function changeHeader(key: number, fields: Partial<Omit<HeaderRow, 'key' | 'saved'>>) {
    setHeaders((rows) => rows.map((row) => (row.key === key ? { ...row, ...fields } : row)));
  }

  function showAdvanced() {
    if (advanced.current) {
      advanced.current.open = true;
    }
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || busy || saveBlocked || !origin) {
      return;
    }
    const inputs: McpServerFields['headers'] = [];
    for (const header of headers) {
      if (!header.enterValue) {
        inputs.push({ name: header.name });
        continue;
      }
      const value = event.currentTarget.querySelector<HTMLInputElement>(`[data-header-value="${header.key}"]`)?.value;
      if (!header.hasValue || !value) {
        showAdvanced();
        setMissingValue(true);
        return;
      }
      inputs.push({ name: header.name, value });
    }
    setMissingValue(false);
    onSave({ name, url, enabled, headers: inputs, autoApprovedTools: originChanged ? [] : exceptions });
  }

  const serverTools = originChanged ? [] : (discovery?.items.filter(({ serverId }) => serverId === server?.id) ?? []);
  const toolsByName = new Map(serverTools.map((tool) => [tool.name, tool]));
  const toolNames = [...new Set([...(server?.autoApprovedTools ?? []), ...exceptions, ...toolsByName.keys()])];
  const discoveryFailure = !originChanged && discovery?.failures.find(({ serverId }) => serverId === server?.id);

  return (
    <>
      <form onSubmit={submit} autoComplete="off" className={styles.wrapText}>
        <Stack direction="column" gap={2}>
          <div ref={heading} tabIndex={-1}>
            <Text element="h4" variant="h6">
              {server ? (readOnly ? 'View service' : 'Edit service') : 'Add service'}
            </Text>
            <Text color="secondary">
              {scope === 'user' ? 'Personal · Visible only to you' : 'Shared with this organization'}
              {readOnly && ' · Only organization admins can make changes'}
            </Text>
          </div>
          <fieldset disabled={busy} className={styles.fieldset}>
            <Field label="Name">
              <Input
                value={name}
                placeholder="Ticket system"
                onChange={(event) => setName(event.currentTarget.value)}
                required
                readOnly={readOnly}
              />
            </Field>
            <Field
              label="Service address"
              description="Use the MCP address from the service owner. Your Grafana operator must allow it."
              invalid={url !== '' && !origin}
              error="Enter an HTTP or HTTPS URL without credentials, a query, or a fragment."
            >
              <Input
                value={url}
                placeholder="https://tickets.example/mcp"
                onChange={(event) => changeUrl(event.currentTarget.value)}
                required
                readOnly={readOnly}
              />
            </Field>
            <Field label="Enabled" description="Offer this service’s tools to the assistant.">
              <Switch
                value={enabled}
                onChange={(event) => setEnabled(event.currentTarget.checked)}
                disabled={readOnly}
              />
            </Field>
            {originChanged && (
              <Banner
                variant="warning"
                title="Saving this address change clears saved header values and approval exceptions."
              >
                Enter new values or remove any headers you no longer need. Save the new address before adding approval
                exceptions again.
              </Banner>
            )}
            {discoveryFailure && <Banner variant="warning" title={discoveryFailure.error.message} />}
            {missingValue && <Banner variant="warning" title="Enter the new header value before saving." />}
            <details ref={advanced} onInvalid={showAdvanced} className={styles.advanced}>
              <summary>Advanced</summary>
              <Stack direction="column" gap={2}>
                <Stack direction="column" gap={1}>
                  <Text element="h5" variant="h6">
                    Request headers
                  </Text>
                  <Text color="secondary" variant="bodySmall">
                    Add headers only if the service owner provides them. Saved values stay hidden.
                  </Text>
                  {!headers.length && <Text color="secondary">No request headers.</Text>}
                  {headers.map((header) => {
                    const saved = header.saved !== undefined;
                    return (
                      <Stack direction="column" gap={1} key={header.key}>
                        <Stack alignItems="center" gap={1} wrap="wrap">
                          {saved ? (
                            <>
                              <Text weight="medium">{header.name}</Text>
                              <Badge
                                text={header.saved && !originChanged ? 'Set' : 'Unset'}
                                color={header.saved && !originChanged ? 'green' : 'blue'}
                              />
                            </>
                          ) : (
                            <Field label="Header name" className={styles.credentials}>
                              <Input
                                value={header.name}
                                required
                                onChange={(event) => changeHeader(header.key, { name: event.currentTarget.value })}
                              />
                            </Field>
                          )}
                          {!readOnly && (
                            <Stack gap={1} wrap="wrap">
                              {saved && (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  disabled={!origin}
                                  aria-label={
                                    header.enterValue
                                      ? `Cancel replacement for ${header.name}`
                                      : `Enter value for ${header.name}`
                                  }
                                  onClick={() =>
                                    changeHeader(header.key, { enterValue: !header.enterValue, hasValue: false })
                                  }
                                >
                                  {header.enterValue ? 'Cancel replacement' : 'Enter value'}
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                aria-label={header.name ? `Remove header ${header.name}` : 'Remove header'}
                                onClick={() => setHeaders((rows) => rows.filter((row) => row.key !== header.key))}
                              >
                                Remove
                              </Button>
                            </Stack>
                          )}
                        </Stack>
                        {header.enterValue && origin && (
                          <Field
                            key={origin}
                            label={header.name ? `New value for ${header.name}` : 'Header value'}
                            className={styles.credentials}
                          >
                            <Input
                              type="password"
                              data-header-value={header.key}
                              autoComplete="new-password"
                              required
                              onChange={(event) => {
                                changeHeader(header.key, { hasValue: event.currentTarget.value !== '' });
                                setMissingValue(false);
                              }}
                            />
                          </Field>
                        )}
                      </Stack>
                    );
                  })}
                  {!readOnly && (
                    <div>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        icon="plus"
                        disabled={!origin || headers.length >= 32}
                        onClick={() => {
                          const key = nextHeader.current++;
                          setHeaders((rows) => [...rows, { key, name: '', enterValue: true, hasValue: false }]);
                        }}
                      >
                        Add header
                      </Button>
                    </div>
                  )}
                </Stack>
                <Stack direction="column" gap={1}>
                  <Text element="h5" variant="h6">
                    Tool approvals
                  </Text>
                  <Text color="secondary" variant="bodySmall">
                    The assistant normally asks before using a tool, including tools that only read data.
                  </Text>
                  {!toolNames.length && (
                    <Text color="secondary">
                      {!server
                        ? 'Save this service, then check its connection to see the tools here.'
                        : !server.enabled
                          ? 'Enable this service and save to check its connection.'
                          : discoveryFailure
                            ? 'No saved exceptions.'
                            : discovery
                              ? 'The check found no tools. No exceptions are saved.'
                              : 'Check connections to see which approvals are required.'}
                    </Text>
                  )}
                  {toolNames.map((toolName, index) => {
                    const tool = toolsByName.get(toolName);
                    const exception = exceptions.includes(toolName) && !originChanged;
                    const savedException = !originChanged && server?.autoApprovedTools.includes(toolName);
                    const hintId = `${approvalId}-${index}`;
                    return (
                      <Stack key={toolName} direction="column" gap={0.5}>
                        <Stack alignItems="center" gap={1} wrap="wrap">
                          <Text weight="medium">{toolName}</Text>
                          <Badge
                            text={
                              tool
                                ? tool.requiresApproval
                                  ? 'Approval required'
                                  : 'Approval skipped'
                                : savedException
                                  ? 'Saved exception · Tool not discovered'
                                  : 'Tool not discovered'
                            }
                            color="blue"
                          />
                          {tool?.readOnlyHint && (
                            <Text color="secondary" variant="bodySmall">
                              Service reports read-only
                            </Text>
                          )}
                        </Stack>
                        {tool?.description && (
                          <Text color="secondary" variant="bodySmall">
                            {boundText(tool.description, MAX_DESCRIPTION_CHARS).text}
                          </Text>
                        )}
                        {!readOnly && (
                          <Checkbox
                            label="Skip approval"
                            aria-label={`Skip approval for ${toolName}`}
                            aria-describedby={hintId}
                            description={
                              <span id={hintId}>
                                The assistant can then run this tool with any inputs it chooses, including inputs that
                                make changes.
                              </span>
                            }
                            checked={exception}
                            disabled={originChanged}
                            onChange={(event) =>
                              setExceptions(
                                event.currentTarget.checked
                                  ? [...exceptions, toolName]
                                  : exceptions.filter((name) => name !== toolName)
                              )
                            }
                          />
                        )}
                      </Stack>
                    );
                  })}
                </Stack>
              </Stack>
            </details>
          </fieldset>
          <Stack gap={1} wrap="wrap">
            {!readOnly && (
              <Button type="submit" disabled={busy || saveBlocked || !origin}>
                {busy ? 'Saving…' : 'Save service'}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => (changed ? setConfirmDiscard(true) : onClose())}
            >
              {readOnly || saveBlocked ? 'Close' : 'Cancel'}
            </Button>
          </Stack>
        </Stack>
      </form>
      {confirmDiscard && (
        <ConfirmModal
          isOpen
          title="Discard service changes?"
          body="Your unsaved changes will be lost."
          confirmText="Discard changes"
          confirmVariant="destructive"
          onConfirm={onClose}
          onDismiss={() => setConfirmDiscard(false)}
        />
      )}
    </>
  );
}
