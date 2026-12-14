import React, { useState } from 'react';
import { locationUtil, OrgRole } from '@grafana/data';
import { config, getBackendSrv } from '@grafana/runtime';
import { Button, Input, Stack } from '@grafana/ui';
import { requestOptions } from '../chat/backendStorage';
import { dollars, requestCount } from '../chat/usage';
import { viewer } from '../assistant/viewer';
import { SETTINGS_PATH } from '../components/workspace';
import { PLUGIN_ID } from '../constants';

type Discount = {
  model: string;
  percent: string;
  rates?: Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', string>;
};
export interface BillingReport {
  status: 'running' | 'ready' | 'legacy' | 'workspaces' | 'failed';
  checked: number;
  refreshed: number;
  legacy: boolean;
  rows?: Array<{
    day: number;
    model: string;
    billed: string | null;
    estimate: string;
    difference: string | null;
    unknown: number;
  }>;
  discounts?: Discount[];
}

const utc = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function ApplyDiscount({ discount }: { discount: Discount }) {
  const { model, rates, percent } = discount;
  const [today] = useState(() => utc(Date.now()));
  const [date, setDate] = useState(today);
  const [state, setState] = useState<'saving' | 'saved' | 'error'>();
  async function apply() {
    setState('saving');
    try {
      await getBackendSrv().put(
        '/api/plugins/' + PLUGIN_ID + '/resources/v1/usage/prices',
        { provider: 'anthropic', model, rates, appliesFrom: date },
        requestOptions()
      );
      setState('saved');
    } catch {
      setState('error');
    }
  }
  return (
    <Stack direction="column">
      <strong>
        {model} · {percent}% below list price
      </strong>
      {rates ? (
        <>
          <p>
            Discounted prices per million tokens are input {dollars(Number(rates.input), true)}, output{' '}
            {dollars(Number(rates.output), true)}, cache reads {dollars(Number(rates.cacheRead), true)}, cache writes{' '}
            {dollars(Number(rates.cacheWrite), true)}.
          </p>
          {state === 'saved' ? (
            <div role="status">Saved. Refresh Usage to see the new estimates.</div>
          ) : (
            <Stack wrap="wrap" alignItems="center">
              <label>
                Applies from (UTC)
                <Input
                  type="date"
                  value={date}
                  max={today}
                  onChange={(e) => setDate(e.currentTarget.value)}
                  disabled={state === 'saving'}
                />
              </label>
              <Button type="button" disabled={!date || date > today || state === 'saving'} onClick={apply}>
                Use as my price
              </Button>
            </Stack>
          )}
          {state === 'error' && <div role="alert">Could not save this price. Check the date and try again.</div>}
        </>
      ) : (
        <p>Automatic pricing requires a single set of catalog prices and no existing override.</p>
      )}
    </Stack>
  );
}

export function BillingComparison({ report, className }: { report: BillingReport; className: string }) {
  if (!viewer() || config.bootData.user.orgRole !== OrgRole.Admin) {
    return null;
  }
  const { status, checked, refreshed, rows, discounts, legacy } = report;

  return (
    <section aria-label="Anthropic billing" className={className}>
      <h3>Anthropic billing</h3>
      <p>
        Charges can take up to a day to arrive. They cover only the selected keys or workspaces. Our estimate covers
        this plugin’s Anthropic requests. Anthropic cannot split these charges by Grafana user. Per-user costs are
        estimates.{' '}
        <a href={locationUtil.assureBaseUrl(SETTINGS_PATH)} style={{ textDecoration: 'underline' }}>
          Billing settings
        </a>
      </p>
      {status === 'running' && <p role="status">Waiting for billing data from Anthropic.</p>}
      {status === 'failed' && (
        <p role="alert">Anthropic billing could not refresh. Check the Admin API key in model settings.</p>
      )}
      {status === 'workspaces' && (
        <p role="alert">
          Anthropic only offers workspace totals for this account. Select whole workspaces without individual keys to
          use those totals.
        </p>
      )}
      {legacy && <p>Legacy workspace totals have no refresh timestamp. The most recent day is still pending.</p>}
      {checked > 0 && (
        <p>
          Last successful sync {new Date(checked).toUTCString()}.{' '}
          {refreshed > 0 && 'Anthropic data through ' + new Date(refreshed).toUTCString() + '.'} The sync covers the
          last 35 full UTC days.
        </p>
      )}
      {rows?.length ? (
        <table aria-label="Daily Anthropic charges">
          <thead>
            <tr>
              <th>Day (UTC)</th>
              <th>Model</th>
              <th>Billed by Anthropic</th>
              <th>Our estimate</th>
              <th>Difference (billed minus estimate)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={JSON.stringify([row.day, row.model])}>
                <td>{utc(row.day)}</td>
                <td>{row.model || 'Other charges'}</td>
                <td>{row.billed !== null ? dollars(Number(row.billed), true) : 'Not billed yet'}</td>
                <td>
                  ≈ {dollars(Number(row.estimate), true)}
                  {row.unknown > 0 && (
                    <div>
                      <small>Price unknown for {requestCount(row.unknown)} (not included)</small>
                    </div>
                  )}
                </td>
                <td>{row.difference === null ? '—' : '≈ ' + dollars(Number(row.difference), true)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        checked > 0 && <p>No Anthropic charges or requests in this period.</p>
      )}
      {discounts?.map((d) => (
        <ApplyDiscount key={JSON.stringify(d)} discount={d} />
      ))}
    </section>
  );
}
