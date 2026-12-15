import { css } from '@emotion/css';
import React, { useEffect, useState } from 'react';
import { locationUtil, OrgRole } from '@grafana/data';
import { config, getBackendSrv, PluginPage } from '@grafana/runtime';
import { Banner, Button, RadioButtonGroup, Combobox, LinkButton, Spinner, Text } from '@grafana/ui';
import { viewer } from '../assistant/viewer';
import { loadUsage, type UsageReport } from '../chat/usage';
import { VolatileStorageNotice } from '../components/VolatileStorageNotice';
import { SETTINGS_PATH, WORKSPACE_PATH } from '../components/workspace';
import { coverPanel } from '../shell/panelState';
import { UsagePanels } from './UsagePanels';

const hour = 3600000;
const periods = [
  { label: 'Today', value: 1 },
  { label: '7 days', value: 7 },
  { label: '30 days', value: 30 },
  { label: '90 days', value: 90 },
];
const row = css({ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' });
const content = css({ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0, paddingBottom: 32 });

// only organization admins ask Grafana for the current directory. deleted users keep their label.
async function directory(org: number) {
  const members = await getBackendSrv().get<Array<{ orgId: number; userId: number; login: string; name?: string }>>(
    '/api/org/users',
    undefined,
    undefined,
    { showErrorAlert: false, headers: { 'X-Grafana-Org-Id': String(org) } }
  );
  const names = new Map<string, string>();
  for (const member of members) {
    // signed subjects use the numeric Grafana id, not the directory uid.
    const uid = member.userId;
    const name = member.login || member.name;
    if (member.orgId !== org || !Number.isSafeInteger(uid) || uid <= 0 || !name) {
      continue;
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(org + '/user:' + uid));
    const key = Array.from(new Uint8Array(digest, 0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
    names.set(key, name);
  }
  return names;
}

export default function UsagePage() {
  const page = viewer();
  useEffect(coverPanel, []);
  return (
    <PluginPage>
      <div className={content}>
        <div className={row}>
          <LinkButton size="sm" variant="secondary" icon="arrow-left" href={locationUtil.assureBaseUrl(WORKSPACE_PATH)}>
            Back to assistant
          </LinkButton>
        </div>
        {page ? (
          <Usage key={page.key} org={page.orgId} admin={config.bootData.user.orgRole === OrgRole.Admin} />
        ) : (
          <Banner variant="info">Sign in to see usage</Banner>
        )}
      </div>
    </PluginPage>
  );
}

function Usage({ org, admin }: { org: number; admin: boolean }) {
  const [days, setDays] = useState(30);
  const [all, setAll] = useState(false);
  const [user, setUser] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now);
  const [names, setNames] = useState<Map<string, string> | null>();
  const [data, setData] = useState<{ path: string; report?: UsageReport }>();
  const hourly = days === 1 && !user;
  const from = Math.floor(now / (24 * hour)) * 24 * hour - (days - 1) * 24 * hour;
  const to = (Math.floor(now / hour) + 1) * hour;
  const cursor = cursors.at(-1);
  const path =
    (all ? 'users' + (user ? '/' + user : '') : 'me') +
    '?from=' +
    from +
    '&to=' +
    to +
    '&interval=' +
    (hourly ? 'hour' : 'day') +
    (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
  useEffect(() => {
    let active = true;
    if (all) {
      directory(org).then(
        (result) => {
          if (active) {
            setNames(result);
          }
        },
        () => {
          if (active) {
            setNames(null);
          }
        }
      );
    }
    return () => {
      active = false;
    };
  }, [all, org, now]);
  useEffect(() => {
    let active = true;
    loadUsage(path).then(
      (report) => {
        if (active) {
          setData({ path, report });
        }
      },
      () => {
        if (active) {
          setData({ path });
        }
      }
    );
    return () => {
      active = false;
    };
  }, [path, now]);
  const login = (id: string) =>
    names === null ? 'Name unavailable' : (names?.get(id) ?? (names ? 'User ' + id.slice(0, 10) : 'Loading…'));
  const report = data?.path === path ? data.report : undefined;
  const next = report?.nextCursor;
  const selectUser = (id: string) => {
    setUser(id);
    setCursors([]);
  };
  return (
    <>
      {data && <VolatileStorageNotice />}
      <div className={row}>
        {admin && (
          <RadioButtonGroup
            options={[
              { label: 'My usage', value: 'mine' },
              { label: 'All users', value: 'all' },
            ]}
            value={all ? 'all' : 'mine'}
            onChange={(v) => {
              setAll(v === 'all');
              selectUser('');
            }}
          />
        )}
        <div style={{ flexGrow: 1 }} />
        <RadioButtonGroup
          options={periods}
          value={days}
          onChange={(d) => {
            setDays(d);
            setCursors([]);
            setNow(Date.now());
          }}
        />
        <Button
          icon="sync"
          variant="secondary"
          onClick={() => {
            setData(undefined);
            setNow(Date.now());
          }}
        >
          Refresh
        </Button>
      </div>
      <div style={{ textAlign: 'right', marginTop: -8 }}>
        <Text color="secondary" variant="bodySmall">
          {new Date(from).toLocaleDateString(undefined, {
            timeZone: 'UTC',
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          })}{' '}
          to now · UTC · Includes model checks and summaries
        </Text>
      </div>
      {admin && all && (
        <div className={row}>
          <LinkButton size="sm" variant="secondary" href={locationUtil.assureBaseUrl(SETTINGS_PATH)}>
            Change prices
          </LinkButton>
          {user && <h3 style={{ margin: 0 }}>{login(user)}</h3>}
          {user && (
            <Button variant="secondary" size="sm" icon="arrow-left" onClick={() => selectUser('')}>
              All users
            </Button>
          )}
          {report?.users?.length ? (
            <Combobox
              aria-label="View a user’s chats"
              value={null}
              placeholder="View a user’s chats"
              options={report.users.map((u) => ({ label: login(u.userId), value: u.userId }))}
              onChange={(v) => selectUser(v.value ?? '')}
            />
          ) : null}
        </div>
      )}
      {!data || data.path !== path ? (
        <Spinner />
      ) : !report ? (
        <Banner variant="warning" title="Could not load usage">
          Refresh to try again. If this continues, check that storage is available and you still have access.
        </Banner>
      ) : !report.total.requests ? (
        <Banner variant="info" title="No requests in this period">
          Choose a longer period or refresh after a chat.
        </Banner>
      ) : (
        <>
          {(cursor || next) && (
            <div className={row}>
              <Button variant="secondary" disabled={!cursor} onClick={() => setCursors(cursors.slice(0, -1))}>
                Previous
              </Button>
              {all && !user ? 'Users' : 'Chats'} · Page {cursors.length + 1}
              <Button variant="secondary" disabled={!next} onClick={() => next && setCursors([...cursors, next])}>
                Next
              </Button>
            </div>
          )}
          <UsagePanels
            report={report}
            period={{ from, to, hourly }}
            login={login}
            detail={Boolean(user)}
            offset={cursors.length * 50}
          />
        </>
      )}
    </>
  );
}
