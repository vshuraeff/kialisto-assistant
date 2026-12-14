import React, { useState } from 'react';
import { type AppPluginMeta, OrgRole } from '@grafana/data';
import { config, getBackendSrv, updateAppPluginSettings } from '@grafana/runtime';
import { Button, Checkbox, Field, Input, Stack, Text } from '@grafana/ui';
import { viewer } from '../assistant/viewer';
import { requestOptions } from '../chat/backendStorage';

type Settings = Pick<AppPluginMeta, 'id' | 'enabled' | 'jsonData' | 'secureJsonFields'>;
type Scope = { keys: string[]; workspaces: string[] };
type Choice = { id: string; name: string; partial_key_hint?: string };
type Options = { keys: Choice[] | null; workspaces: Choice[] | null; match?: string };
const empty: Scope = { keys: [], workspaces: [] };

export default function BillingSettings({ meta }: { meta: Settings }) {
  const page = viewer();
  if (!page || config.bootData.user.orgRole !== OrgRole.Admin) {
    return null;
  }
  return <BillingForm key={page.key} initial={meta} identity={page.key} />;
}

function BillingForm({ initial, identity }: { initial: Settings; identity: string }) {
  const [meta, setMeta] = useState(initial);
  const [key, setKey] = useState('');
  const [options, setOptions] = useState<Options>();
  const [scope, setScope] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const stored = meta.secureJsonFields?.anthropicAdminKey === true;
  const selected = scope.keys.length + scope.workspaces.length;
  const tooMany = scope.keys.length > 100 || scope.workspaces.length > 100;
  async function test() {
    setBusy(true);
    setMessage('');
    setOptions(undefined);
    try {
      const response = await getBackendSrv().post<Options>(
        '/api/plugins/' + meta.id + '/resources/v1/billing/anthropic/test',
        { key: key.trim() },
        requestOptions()
      );
      if (viewer()?.key !== identity) {
        return;
      }
      const saved = key.trim() ? undefined : (meta.jsonData?.anthropicBilling as Scope | undefined);
      const next = saved ?? { keys: response.match ? [response.match] : [], workspaces: [] };
      setScope({
        keys: (response.keys ?? []).filter((x) => next.keys.includes(x.id)).map((x) => x.id),
        workspaces: (response.workspaces ?? []).filter((x) => next.workspaces.includes(x.id)).map((x) => x.id),
      });
      setOptions(response);
      setMessage('Connection successful. Review your selection before saving.');
    } catch {
      setMessage('Could not list keys and workspaces. Check the Admin API key and network access to Anthropic.');
    } finally {
      setBusy(false);
    }
  }
  async function save(remove: boolean) {
    setBusy(true);
    setMessage('');
    try {
      const latest = await getBackendSrv().get<AppPluginMeta>(
        '/api/plugins/' + meta.id + '/settings',
        undefined,
        undefined,
        { showErrorAlert: false, validatePath: true }
      );
      if (
        viewer()?.key !== identity ||
        JSON.stringify(latest.jsonData?.anthropicBilling) !== JSON.stringify(meta.jsonData?.anthropicBilling) ||
        Boolean(latest.secureJsonFields?.anthropicAdminKey) !== stored
      ) {
        setMessage('Settings changed. Reload the page before saving.');
        return;
      }
      const jsonData = { ...latest.jsonData };
      if (remove) {
        delete jsonData.anthropicBilling;
      } else {
        jsonData.anthropicBilling = scope;
      }
      const result = await updateAppPluginSettings(meta.id, {
        enabled: latest.enabled ?? false,
        jsonData,
        ...((remove || key.trim()) && { secureJsonData: { anthropicAdminKey: remove ? '' : key.trim() } }),
      });
      setMeta(result);
      setKey('');
      setOptions(undefined);
      setMessage(remove ? 'Billing sync stopped. The Admin API key was removed.' : 'Billing settings saved.');
    } catch {
      setMessage('Grafana could not save billing settings.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Anthropic billing">
      <Stack direction="column">
        <Text element="h3" variant="h5">
          Anthropic billing
        </Text>
        <p>
          Compare Anthropic charges with the assistant’s cost estimates. Billing access requires a dedicated Admin API
          key. Standard API keys cannot access billing data.
        </p>
        <Field label="Anthropic Admin API key">
          <Input
            aria-label="Anthropic Admin API key"
            disabled={busy}
            type="password"
            autoComplete="new-password"
            placeholder={stored ? 'Leave blank to keep the saved key.' : 'Enter an Admin API key'}
            value={key}
            onChange={(e) => {
              setKey(e.currentTarget.value);
              setOptions(undefined);
              setMessage('');
            }}
          />
        </Field>
        <Stack>
          <Button type="button" disabled={busy || (!key.trim() && !stored)} onClick={test}>
            Test
          </Button>
          {stored && (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => save(true)}>
              Disconnect billing
            </Button>
          )}
        </Stack>
        {message && <div role="status">{message}</div>}
        {options && (
          <>
            <p>
              Select the API keys used by the assistant. Selecting workspaces alone includes all their keys. If you
              select both, only the selected keys in those workspaces are included.
            </p>
            {(['keys', 'workspaces'] as const).map((kind) => (
              <fieldset key={kind} disabled={busy}>
                <legend>{kind === 'keys' ? 'API keys' : 'Workspaces'}</legend>
                {options[kind]?.map((item) => (
                  <Checkbox
                    key={item.id}
                    label={[item.name || item.id, item.partial_key_hint].filter(Boolean).join(' · ')}
                    checked={scope[kind].includes(item.id)}
                    onChange={(e) =>
                      setScope({
                        ...scope,
                        [kind]: e.currentTarget.checked
                          ? [...scope[kind], item.id]
                          : scope[kind].filter((id) => id !== item.id),
                      })
                    }
                  />
                ))}
              </fieldset>
            ))}
            {tooMany && <div role="alert">Select up to 100 keys and 100 workspaces.</div>}
            <Button type="button" disabled={busy || !selected || tooMany} onClick={() => save(false)}>
              Save billing settings
            </Button>
          </>
        )}
      </Stack>
    </section>
  );
}
