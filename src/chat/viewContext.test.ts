import { expect, it } from 'bun:test';
import { locationService } from '@grafana/runtime';

import { captureView } from './viewContext';

const explore = (pane: unknown) => `/explore?panes=${encodeURIComponent(JSON.stringify({ a: pane }))}`;
const query = { refId: 'A', datasource: { uid: 'prom', type: 'prometheus' }, expr: 'up' };
const lastHour = { from: 'now-1h', to: 'now' };

it.each([
  ['/', {}, lastHour],
  ['/d/abc/name', { dashboardUid: 'abc' }, lastHour],
  ['/d/abc?from=now-6h&to=now-1h', { dashboardUid: 'abc' }, { from: 'now-6h', to: 'now-1h' }],
  [
    '/d/abc?from=2026-01-01T00:00:00.000Z&to=1767229200000&editPanel=7',
    { dashboardUid: 'abc', panelId: 7 },
    { from: '1767225600000', to: '1767229200000' },
  ],
  ['/d/abc?inspect=row-1-panel-12-clone-3', { dashboardUid: 'abc', panelId: 12 }, lastHour],
  ['/alerting/list?viewPanel=3', {}, lastHour],
  [
    explore({ datasource: 'prom', queries: [query, { refId: 'B' }], range: { from: 'now-2h', to: 'now' } }),
    { explore: { datasourceUid: 'prom', queries: [query] } },
    { from: 'now-2h', to: 'now' },
  ],
  ['/explore?panes=broken', { explore: { queries: [] } }, lastHour],
  [explore('text'), { explore: { queries: [] } }, lastHour],
])('reads %s', (address, page, timeRange) => {
  locationService.push(address);
  expect(captureView()).toEqual({ page, timeRange });
});
