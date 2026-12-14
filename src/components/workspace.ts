import { createContext } from 'react';
import { locationUtil } from '@grafana/data';

import { PLUGIN_ID } from '../constants';

/** Address of the workspace page, without the sub-path of Grafana. */
export const WORKSPACE_PATH = `/a/${PLUGIN_ID}`;
export const USAGE_PATH = `${WORKSPACE_PATH}/usage`;
export const SETTINGS_PATH = `/plugins/${PLUGIN_ID}?page=model`;

/** True for the workspace page and the pages below it. */
export const isWorkspacePath = (pathname: string) =>
  pathname === WORKSPACE_PATH || pathname.startsWith(`${WORKSPACE_PATH}/`);

/** True inside Grafana's own React tree. The docked panel is a root of its own and gets none of Grafana's contexts. */
export const InGrafanaTree = createContext(false);

export const CHAT_PARAM = 'chat';

export function chatSearch(id?: string, search = '') {
  const params = new URLSearchParams(search);
  if (id) {
    params.set(CHAT_PARAM, id);
  } else {
    params.delete(CHAT_PARAM);
  }
  return params.size ? '?' + params.toString() : '';
}

export function chatHref(id?: string) {
  return locationUtil.assureBaseUrl(WORKSPACE_PATH + chatSearch(id));
}
