import type { AppPluginMeta } from '@grafana/data';
import { getBackendSrv, updateAppPluginSettings } from '@grafana/runtime';
import { canonicalJson } from '../agent/schema';

export const defaultRetentionDays = 90;

// bypass the runtime cache for the stale-edit check and the read after a write.
export function loadPluginSettings(id: string) {
  return getBackendSrv().get<AppPluginMeta>(`/api/plugins/${id}/settings`, undefined, undefined, {
    showErrorAlert: false,
    validatePath: true,
  });
}

export async function savePluginSettings(
  id: string,
  data: Pick<AppPluginMeta, 'enabled' | 'jsonData' | 'secureJsonData'>
) {
  // grafana keeps the old object for {}. make the implicit retention explicit when removing the last setting.
  const jsonData =
    data.jsonData && Object.keys(data.jsonData).length ? data.jsonData : { usageRetentionDays: defaultRetentionDays };
  await updateAppPluginSettings(id, { ...data, jsonData });
  const stored = await loadPluginSettings(id);
  if (
    canonicalJson(stored.jsonData) !== canonicalJson(jsonData) ||
    Object.entries(data.secureJsonData ?? {}).some(
      ([name, value]) => Boolean(stored.secureJsonFields?.[name]) !== Boolean(value)
    )
  ) {
    throw new Error('Grafana returned different plugin settings.');
  }
  return stored;
}
