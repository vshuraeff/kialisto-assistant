import React, { useEffect, useState } from 'react';
import { OrgRole, type AppPluginMeta, type PluginConfigPageProps } from '@grafana/data';
import { config, getBackendSrv, updateAppPluginSettings } from '@grafana/runtime';
import { Banner, Button, Checkbox, Field, Input, Stack, TextArea } from '@grafana/ui';
import { OpenAssistant } from './OpenAssistant';

type Address = { host: string; port: number; database: string; user: string };

function address(meta: AppPluginMeta): Address {
  const value = meta.jsonData?.storage;
  return {
    host: typeof value?.host === 'string' ? value.host : '',
    port: typeof value?.port === 'number' ? value.port : 5432,
    database: typeof value?.database === 'string' ? value.database : '',
    user: typeof value?.user === 'string' ? value.user : '',
  };
}

function retention(meta: AppPluginMeta): number {
  const days = meta.jsonData?.usageRetentionDays;
  return typeof days === 'number' && Number.isInteger(days) && days > 0 && days <= 36500 ? days : 90;
}

export default function StorageSettings({ plugin }: PluginConfigPageProps<AppPluginMeta>) {
  const [meta, setMeta] = useState(plugin.meta);
  const [days, setDays] = useState(() => String(retention(meta)));
  const [custom, setCustom] = useState(meta.jsonData?.storage !== undefined);
  const [storage, setStorage] = useState(() => address(meta));
  const [password, setPassword] = useState('');
  const [ca, setCA] = useState('');
  const [allowed, setAllowed] = useState<boolean>();
  const [tested, setTested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ success: boolean; message: string }>();
  const admin = config.bootData.user.orgRole === OrgRole.Admin;
  useEffect(() => {
    if (!admin) {
      return;
    }
    let active = true;
    getBackendSrv()
      .get<{ enabled: boolean }>(`/api/plugins/${meta.id}/resources/v1/storage/policy`, undefined, undefined, {
        showErrorAlert: false,
      })
      .then((result) => {
        if (active) {
          setAllowed(result?.enabled === true);
        }
      })
      .catch(() => {
        if (active) {
          setAllowed(false);
        }
      });
    return () => {
      active = false;
    };
  }, [admin, meta.id]);

  if (!admin) {
    return <p>Only an organization administrator can change where records are saved.</p>;
  }

  const credential = { storage, password, ...(ca ? { ca } : {}) };

  function resetCheck() {
    setTested(false);
    setNotice(undefined);
  }

  async function testConnection() {
    setBusy(true);
    resetCheck();
    try {
      const result = await getBackendSrv().post<{ ready: boolean }>(
        `/api/plugins/${meta.id}/resources/v1/storage/test`,
        credential,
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
      const latest = await getBackendSrv().get<AppPluginMeta>(
        `/api/plugins/${meta.id}/settings`,
        undefined,
        undefined,
        { showErrorAlert: false, validatePath: true }
      );
      if (
        retentionOnly
          ? retention(latest) !== retention(meta)
          : JSON.stringify(latest.jsonData?.storage) !== JSON.stringify(meta.jsonData?.storage)
      ) {
        setNotice({ success: false, message: 'Storage settings changed. Reload this page before saving.' });
        return;
      }
      const jsonData = { ...latest.jsonData };
      if (retentionOnly) {
        const updated = await updateAppPluginSettings(meta.id, {
          enabled: latest.enabled ?? false,
          jsonData: { ...jsonData, usageRetentionDays: Number(days) },
        });
        setMeta({ ...meta, jsonData: { ...meta.jsonData, usageRetentionDays: retention(updated) } });
        setNotice({ success: true, message: 'Retention period saved.' });
        return;
      }
      if (custom) {
        jsonData.storage = storage;
      } else {
        delete jsonData.storage;
      }
      const updated = await updateAppPluginSettings(meta.id, {
        enabled: latest.enabled ?? false,
        jsonData,
        secureJsonData: { storageCredential: custom ? JSON.stringify(credential) : '' },
      });
      setMeta(updated);
      setPassword('');
      setCA('');
      setTested(false);
      setNotice({ success: true, message: 'Storage settings saved.' });
    } catch {
      setNotice({ success: false, message: 'Grafana could not save the storage settings.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack direction="column" gap={2}>
      <OpenAssistant />
      <h3>Conversation and settings storage</h3>
      <p>
        By default, this organization uses the database configured by your Grafana administrator. Switching databases
        leaves existing records in the original database. Ask your administrator to migrate them before switching.
      </p>
      {allowed === false && (
        <p>Your server administrator must allow the database before you can use a separate connection.</p>
      )}
      <Checkbox
        label="Use a separate PostgreSQL connection for this organization"
        checked={custom}
        disabled={busy || (!custom && !allowed)}
        onChange={(event) => {
          setCustom(event.currentTarget.checked);
          setPassword('');
          setCA('');
          resetCheck();
        }}
      />
      {custom && allowed && (
        <details open>
          <summary>Advanced</summary>
          <p>Enter your PostgreSQL connection details. Re-enter the password to test or save the connection.</p>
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
        </details>
      )}
      <div role="status">
        {notice && <Banner variant={notice.success ? 'success' : 'error'} title={notice.message} />}
      </div>
      <Stack>
        {custom && allowed && (
          <Button
            variant="secondary"
            disabled={busy || !password || !storage.host || !storage.user || !storage.database || !storage.port}
            onClick={testConnection}
          >
            Test connection
          </Button>
        )}
        <Button disabled={busy || (custom ? !tested : meta.jsonData?.storage === undefined)} onClick={() => save()}>
          Save storage settings
        </Button>
      </Stack>
      <h3>Usage history</h3>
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
