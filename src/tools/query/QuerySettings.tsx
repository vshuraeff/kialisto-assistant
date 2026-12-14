import React, { useMemo, useState, type SubmitEvent } from 'react';
import type { AppPluginMeta, PluginConfigPageProps } from '@grafana/data';
import { getBackendSrv, getDataSourceSrv, updateAppPluginSettings } from '@grafana/runtime';
import { Banner, Button, Checkbox, Stack } from '@grafana/ui';
import { OpenAssistant } from '../../config/OpenAssistant';

import { parseReadOnlySqlSources, SQL_SOURCE_TYPES } from './policy';

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((uid) => b.includes(uid));

export default function QuerySettings({ plugin }: PluginConfigPageProps<AppPluginMeta>) {
  const [meta, setMeta] = useState(plugin.meta);
  const [marked, setMarked] = useState(() => parseReadOnlySqlSources(meta.jsonData));
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ message: string; success: boolean }>();

  const sources = useMemo(
    () =>
      getDataSourceSrv()
        .getList()
        .filter(({ type }) => SQL_SOURCE_TYPES.includes(type))
        .sort((a, b) => a.name.localeCompare(b.name)),
    []
  );
  const missing = marked.filter((uid) => !sources.some((source) => source.uid === uid));
  const changed = !sameSet(marked, parseReadOnlySqlSources(meta.jsonData));

  function toggle(uid: string, on: boolean) {
    setMarked(on ? [...marked, uid] : marked.filter((item) => item !== uid));
  }

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    try {
      // the public settings reader caches, and every settings tab replaces jsonData as a whole.
      const latest = await getBackendSrv().get<AppPluginMeta>(
        `/api/plugins/${meta.id}/settings`,
        undefined,
        undefined,
        {
          showErrorAlert: false,
          validatePath: true,
        }
      );
      const latestMarked = parseReadOnlySqlSources(latest.jsonData);
      if (!sameSet(latestMarked, parseReadOnlySqlSources(meta.jsonData))) {
        setMeta(latest);
        setMarked(latestMarked);
        setNotice({
          message: 'The saved query settings changed. Review the current list and apply your edits again.',
          success: false,
        });
        return;
      }
      const updated = await updateAppPluginSettings(meta.id, {
        enabled: latest.enabled ?? false,
        jsonData: { ...latest.jsonData, readOnlySqlSources: marked },
      });
      setMeta(updated);
      setMarked(parseReadOnlySqlSources(updated.jsonData));
      setNotice({ message: 'Query settings saved.', success: true });
    } catch {
      setNotice({ message: 'Grafana could not save the query settings.', success: false });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save}>
      <OpenAssistant />
      <div role="status">
        {notice && <Banner variant={notice.success ? 'success' : 'error'} title={notice.message} />}
      </div>
      <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, maxWidth: 640 }}>
        <legend>SQL queries without approval</legend>
        <p>
          By default, the assistant asks for approval before running each SQL query it generates. Grafana runs queries
          using the data source’s database account, which may have permission to modify data.
        </p>
        <Stack direction="column" gap={2}>
          <Banner
            variant="warning"
            title="Select only data sources with read-only database accounts. Neither Grafana nor the assistant verifies these permissions. For every user with query access to a selected data source, the assistant can run SQL without approval."
          />
          <p>
            This setting remains in effect if the data source changes. Verify read-only access again after changing the
            database account or server address.
          </p>
          {sources.length === 0 && missing.length === 0 && (
            <p>This organization has no PostgreSQL, MySQL or Microsoft SQL Server data source.</p>
          )}
          {/* a stretched checkbox moves its label away from the box */}
          <Stack direction="column" gap={1} alignItems="flex-start">
            {sources.map(({ uid, name, type }) => (
              <Checkbox
                key={uid}
                label={name}
                description={`${type}, ${uid}`}
                checked={marked.includes(uid)}
                onChange={(event) => toggle(uid, event.currentTarget.checked)}
              />
            ))}
            {missing.map((uid) => (
              <Checkbox
                key={uid}
                label={`${uid} (no longer exists)`}
                checked
                onChange={(event) => toggle(uid, event.currentTarget.checked)}
              />
            ))}
          </Stack>
          <div>
            <Button type="submit" disabled={!changed || saving}>
              {saving ? 'Saving…' : 'Save query settings'}
            </Button>
          </div>
        </Stack>
      </fieldset>
    </form>
  );
}
