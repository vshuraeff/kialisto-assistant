import React, { useEffect, useState } from 'react';
import { OrgRole, type AppPluginMeta, type PluginConfigPageProps } from '@grafana/data';
import { config, getBackendSrv } from '@grafana/runtime';
import { defaultRetentionDays, loadPluginSettings, savePluginSettings } from './pluginSettings';
import { Banner, Box, Button, Checkbox, Field, Input, RadioButtonList, Stack, TextArea } from '@grafana/ui';
import { viewer } from '../assistant/viewer';
import { VolatileStorageNotice } from '../components/VolatileStorageNotice';
import type { StorageKind } from '../contracts';
import { OpenAssistant } from './OpenAssistant';

type Choice = StorageKind | 'default';
type Policy = { enabled: boolean; keyProvided: boolean; defaultKind: StorageKind };
type Address = { host: string; port: number; database: string; user: string; tls: 'verify' | 'off' };
const labels = { postgres: 'PostgreSQL', mysql: 'MySQL', memory: 'In-memory' };

function savedChoice(meta: AppPluginMeta): Choice {
  const value = meta.jsonData?.storage;
  if (value === undefined) {
    return 'default';
  }
  return value?.kind === 'memory' || value?.kind === 'mysql' ? value.kind : 'postgres';
}

function address(meta: AppPluginMeta): Address {
  const value = meta.jsonData?.storage;
  return {
    host: typeof value?.host === 'string' ? value.host : '',
    port: typeof value?.port === 'number' ? value.port : value?.kind === 'mysql' ? 3306 : 5432,
    database: typeof value?.database === 'string' ? value.database : '',
    user: typeof value?.user === 'string' ? value.user : '',
    tls: value?.tls === 'off' ? 'off' : 'verify',
  };
}

function validKey(value: string) {
  try {
    const bytes = atob(value);
    return bytes.length === 32 && btoa(bytes) === value;
  } catch {
    return false;
  }
}

function storageChanged(before: AppPluginMeta, latest: AppPluginMeta) {
  return (
    JSON.stringify(before.jsonData?.storage) !== JSON.stringify(latest.jsonData?.storage) ||
    ['storageCredential', 'storageKey'].some(
      (name) => Boolean(before.secureJsonFields?.[name]) !== Boolean(latest.secureJsonFields?.[name])
    )
  );
}

function retention(meta: AppPluginMeta): number {
  const days = meta.jsonData?.usageRetentionDays;
  return typeof days === 'number' && Number.isInteger(days) && days > 0 && days <= 36500 ? days : defaultRetentionDays;
}

export default function StorageSettings({ plugin }: PluginConfigPageProps<AppPluginMeta>) {
  const [meta, setMeta] = useState(plugin.meta);
  const [days, setDays] = useState(() => String(retention(meta)));
  const [kind, setKind] = useState(() => savedChoice(meta));
  const [storage, setStorage] = useState(() => address(meta));
  const [password, setPassword] = useState('');
  const [ca, setCA] = useState('');
  const [key, setKey] = useState('');
  const [generated, setGenerated] = useState(false);
  const [policy, setPolicy] = useState<Policy | null>();
  const [tested, setTested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ success: boolean; message: string }>();
  const admin = config.bootData.user.orgRole === OrgRole.Admin;
  const identity = viewer()?.key;
  useEffect(() => {
    if (!admin) {
      return;
    }
    let active = true;
    getBackendSrv()
      .get<Policy>(`/api/plugins/${meta.id}/resources/v1/storage/policy`, undefined, undefined, {
        showErrorAlert: false,
      })
      .then((result) => {
        if (active) {
          setPolicy(result);
        }
      })
      .catch(() => {
        if (active) {
          setPolicy(null);
        }
      });
    return () => {
      active = false;
    };
  }, [admin, meta.id]);

  if (!admin) {
    return <p>Only an organization administrator can change where records are saved.</p>;
  }

  const sql = kind === 'postgres' || kind === 'mysql';
  const credential = { storage: { ...storage, kind }, password, ...(ca ? { ca } : {}) };
  const storedKey = meta.secureJsonFields?.storageKey === true;
  const hasKey = key ? validKey(key) : storedKey || policy?.keyProvided === true;
  const canTest =
    policy?.enabled === true &&
    hasKey &&
    password &&
    storage.host &&
    storage.user &&
    storage.database &&
    Number.isInteger(storage.port) &&
    storage.port > 0 &&
    storage.port <= 65535;

  function resetCheck() {
    setTested(false);
    setNotice(undefined);
  }

  function clearSecrets() {
    setPassword('');
    setCA('');
    setKey('');
    setGenerated(false);
    resetCheck();
  }

  function choose(next: Choice) {
    setKind(next);
    setStorage({ host: '', database: '', user: '', port: next === 'mysql' ? 3306 : 5432, tls: 'verify' });
    clearSecrets();
  }

  async function testConnection() {
    setBusy(true);
    resetCheck();
    try {
      const result = await getBackendSrv().post<{ ready: boolean }>(
        `/api/plugins/${meta.id}/resources/v1/storage/test`,
        { ...credential, ...(key ? { key } : {}) },
        { showErrorAlert: false }
      );
      if (result?.ready !== true) {
        throw new Error();
      }
      setTested(true);
      setNotice({ success: true, message: 'Connection successful. Save to use this database.' });
    } catch {
      setNotice({
        success: false,
        message:
          'Could not connect. Verify the server address and credentials. Ask your Grafana administrator to check database permissions and the shared key.',
      });
    } finally {
      setBusy(false);
    }
  }

  async function save(retentionOnly = false) {
    setBusy(true);
    try {
      const latest = await loadPluginSettings(meta.id);
      if (
        viewer()?.key !== identity ||
        (retentionOnly ? retention(latest) !== retention(meta) : storageChanged(meta, latest))
      ) {
        setNotice({ success: false, message: 'Storage settings changed. Reload this page before saving.' });
        return;
      }
      const jsonData = { ...latest.jsonData };
      if (retentionOnly) {
        const updated = await savePluginSettings(meta.id, {
          enabled: latest.enabled ?? false,
          jsonData: { ...jsonData, usageRetentionDays: Number(days) },
        });
        setMeta({ ...meta, jsonData: { ...meta.jsonData, usageRetentionDays: retention(updated) } });
        setNotice({ success: true, message: 'Retention period saved.' });
        return;
      }
      if (kind !== 'default') {
        jsonData.storage = sql ? credential.storage : { kind };
      } else {
        delete jsonData.storage;
      }
      const updated = await savePluginSettings(meta.id, {
        enabled: latest.enabled ?? false,
        jsonData,
        secureJsonData: {
          storageCredential: sql ? JSON.stringify(credential) : '',
          ...(sql && key ? { storageKey: key } : {}),
        },
      });
      setMeta(updated);
      clearSecrets();
      setNotice({ success: true, message: 'Storage settings saved.' });
    } catch {
      setNotice({
        success: false,
        message: 'Could not confirm that the storage settings were saved. Reload the page before making more changes.',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack direction="column" gap={2}>
      <OpenAssistant />
      <h3>Conversation and settings storage</h3>
      <VolatileStorageNotice page="settings" key={savedChoice(meta)} />
      <p>Choose where this organization saves its records. Changing storage leaves existing records where they are.</p>
      <RadioButtonList<Choice>
        name="storage-kind"
        disabled={busy}
        disabledOptions={policy?.enabled === true ? [] : ['postgres', 'mysql']}
        value={kind}
        onChange={choose}
        options={[
          {
            label: 'Installation default',
            value: 'default',
            description: policy ? labels[policy.defaultKind] : undefined,
          },
          { label: labels.postgres, value: 'postgres' },
          { label: labels.mysql, value: 'mysql' },
          {
            label: labels.memory,
            value: 'memory',
            description: 'Records are lost on restart. Use only with one Grafana replica.',
          },
        ]}
      />
      {policy === null && <Banner variant="error" title="Could not load the storage policy. Reload the page." />}
      {policy?.enabled === false && (
        <p>Your server administrator must allow the database before you can use a separate connection.</p>
      )}
      {sql && policy?.enabled && (
        <>
          <p>Enter the database password each time you test a connection.</p>
          {(['host', 'database', 'user'] as const).map((key) => (
            <Field key={key} label={{ host: 'Server address', database: 'Database name', user: 'Database user' }[key]}>
              <Input
                disabled={busy}
                value={storage[key]}
                onChange={(event) => {
                  setStorage({ ...storage, [key]: event.currentTarget.value });
                  resetCheck();
                }}
              />
            </Field>
          ))}
          <Field label="Port">
            <Input
              type="number"
              min={1}
              max={65535}
              disabled={busy}
              value={storage.port || ''}
              onChange={(event) => {
                setStorage({ ...storage, port: Number(event.currentTarget.value) });
                resetCheck();
              }}
            />
          </Field>
          <Field label="Database password">
            <Input
              type="password"
              autoComplete="new-password"
              disabled={busy}
              value={password}
              onChange={(event) => {
                setPassword(event.currentTarget.value);
                resetCheck();
              }}
            />
          </Field>
          <Field
            label="Encryption key"
            description={
              storedKey
                ? 'Leave blank to use the saved key.'
                : policy.keyProvided
                  ? 'Leave blank to use the installation key.'
                  : 'Enter the shared key for this database or generate one for a new database.'
            }
            invalid={Boolean(key && !hasKey)}
            error={key && !hasKey ? 'Enter a 32-byte key in base64.' : undefined}
          >
            <Input
              type={generated ? 'text' : 'password'}
              autoComplete="new-password"
              disabled={busy}
              value={key}
              onChange={(event) => {
                setKey(event.currentTarget.value);
                setGenerated(false);
                resetCheck();
              }}
            />
          </Field>
          <div>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                const bytes = crypto.getRandomValues(new Uint8Array(32));
                setKey(btoa(String.fromCharCode(...bytes)));
                setGenerated(true);
                resetCheck();
              }}
            >
              Generate
            </Button>
          </div>
          {generated && (
            <Banner variant="warning" title="Copy this key and keep it safe before saving.">
              You cannot view it again after saving. All organizations using this database need the same key.
            </Banner>
          )}
          <details>
            <summary>Advanced</summary>
            <Box marginTop={1} marginBottom={2}>
              <Checkbox
                label="Verify the server certificate with TLS"
                checked={storage.tls === 'verify'}
                disabled={busy}
                onChange={(event) => {
                  setStorage({ ...storage, tls: event.currentTarget.checked ? 'verify' : 'off' });
                  setCA('');
                  resetCheck();
                }}
              />
            </Box>
            {storage.tls === 'off' ? (
              <Banner variant="warning" title="The connection will be unencrypted.">
                Your server administrator must allow this server and port for unencrypted connections.
              </Banner>
            ) : (
              <Field
                label="CA certificate (optional)"
                description="Leave blank to use system certificates. To trust only a specific CA, paste its PEM certificate each time you save connection changes."
              >
                <TextArea
                  rows={5}
                  disabled={busy}
                  value={ca}
                  onChange={(event) => {
                    setCA(event.currentTarget.value);
                    resetCheck();
                  }}
                />
              </Field>
            )}
          </details>
        </>
      )}
      <div role="status">
        {notice && <Banner variant={notice.success ? 'success' : 'error'} title={notice.message} />}
      </div>
      <Stack>
        {sql && policy?.enabled && (
          <Button variant="secondary" disabled={busy || !canTest} onClick={testConnection}>
            Test connection
          </Button>
        )}
        <Button disabled={busy || (sql ? !tested || !canTest : kind === savedChoice(meta))} onClick={() => save()}>
          Save storage settings
        </Button>
      </Stack>
      <Box marginTop={2}>
        <h3>Usage history</h3>
      </Box>
      <Field
        label="Request retention (days)"
        description="You can read and restore archived chats during this period. After it ends, hourly usage totals and chat summaries remain available."
      >
        <Input
          type="number"
          min={1}
          max={36500}
          value={days}
          disabled={busy}
          onChange={(event) => setDays(event.currentTarget.value)}
        />
      </Field>
      <div>
        <Button
          disabled={
            busy ||
            !Number.isInteger(Number(days)) ||
            Number(days) < 1 ||
            Number(days) > 36500 ||
            Number(days) === retention(meta)
          }
          onClick={() => save(true)}
        >
          Save retention period
        </Button>
      </div>
    </Stack>
  );
}
