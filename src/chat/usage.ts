import { getBackendSrv } from '@grafana/runtime';
import { PLUGIN_ID } from '../constants';
import { requestOptions } from './backendStorage';

type Measure =
  'inputUncached' | 'cacheRead' | 'cacheWrite' | 'output' | 'reasoning' | 'reportedMicroUSD' | 'estimatedMicroUSD';
export interface UsageTotal {
  requests: number;
  summaryRequests?: number;
  partialRequests: number;
  unpricedRequests: number;
  free?: boolean;
  ollamaPlanRequests?: number;
  catalogRequests?: number;
  adminRequests?: number;
  unknownCacheRequests?: number;
  known: Record<Measure, number>;
  values: Record<Measure, string | null>;
  status: Record<string, number>;
}
export type PriceSource = 'reported' | 'admin' | 'catalog' | 'local' | 'plan' | 'none';
export interface UsageReport {
  anthropicBilling?: import('../pages/BillingComparison').BillingReport;
  total: UsageTotal;
  series: Array<{
    startMs: number;
    total: UsageTotal;
    inPaid: string | null;
    inFree: string | null;
    outPaid: string | null;
    outFree: string | null;
  }>;
  providers: Array<{ provider: string; total: UsageTotal }>;
  breakdown: Array<{
    priceSource?: PriceSource | 'mixed';
    prices?: Array<{
      source: PriceSource;
      requests: number;
      catalogId?: string;
      rates?: Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', string>;
    }>;
    model: { provider: string; instance: string; requestedModel: string; reportedModel: string };
    total: UsageTotal;
  }>;
  users?: Array<{ userId: string; total: UsageTotal }>;
  conversations?: Array<{
    conversationId: string;
    title?: string;
    record?: { id: string; title: string };
    deleted?: { title: string; digest: string; deletedMs: number };
    startMs?: number;
    total: UsageTotal;
  }>;
  nextCursor?: string;
}

export function loadUsage(path: string) {
  return getBackendSrv().get<UsageReport>(
    `/api/plugins/${PLUGIN_ID}/resources/v1/usage/${path}`,
    undefined,
    undefined,
    requestOptions()
  );
}

export function tokensIn(t: UsageTotal) {
  const { inputUncached, cacheRead, cacheWrite } = t.values;
  return inputUncached == null || cacheRead == null || cacheWrite == null
    ? null
    : Number(inputUncached) + Number(cacheRead) + Number(cacheWrite);
}
export function cost(total: UsageTotal) {
  const { reportedMicroUSD, estimatedMicroUSD } = total.values;
  return reportedMicroUSD === null && estimatedMicroUSD === null
    ? null
    : (Number(reportedMicroUSD) + Number(estimatedMicroUSD)) / 1_000_000;
}
export const ollamaPlan = 'Billed by your Ollama plan';
export const catalogSource = 'From OpenRouter';
const currency: Intl.NumberFormatOptions = { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' };
const usd = new Intl.NumberFormat(undefined, currency);
const preciseUSD = new Intl.NumberFormat(undefined, { ...currency, maximumFractionDigits: 8 });
export function dollars(amount: number, precise = false) {
  return (precise || Math.abs(amount) < 0.01 ? preciseUSD : usd).format(amount);
}
export function exactCost(total: UsageTotal) {
  const amount = money(total, true);
  const estimated = total.known.estimatedMicroUSD;
  const source =
    estimated && !total.known.reportedMicroUSD
      ? total.catalogRequests === estimated
        ? 'Estimated from OpenRouter prices'
        : total.adminRequests === estimated
          ? 'From your prices'
          : ''
      : total.requests && total.known.reportedMicroUSD === total.requests
        ? 'Cost from provider'
        : '';
  return (
    [amount === '—' ? '' : amount, source, priceNote(total, true)].filter(Boolean).join(' · ') || 'Price not known yet'
  );
}
export function billingLabel(total: UsageTotal) {
  if (total.ollamaPlanRequests && total.ollamaPlanRequests === total.requests) {
    return ollamaPlan;
  }
  return total.free ? 'Free (runs locally)' : '';
}
export function money(total: UsageTotal, precise = false) {
  const label = billingLabel(total);
  if (label) {
    return label;
  }
  const amount = cost(total);
  if (amount === null) {
    return '—';
  }
  const estimated = total.unpricedRequests || total.known.estimatedMicroUSD;
  let displayed = amount;
  if (total.unpricedRequests && !precise && amount >= 0.01) {
    // rounding a lower bound up to the next cent can overstate the known cost.
    const cents = Math.floor((Number(total.values.reportedMicroUSD) + Number(total.values.estimatedMicroUSD)) / 10000);
    displayed = cents / 100;
  }
  return (estimated ? '≈ ' : '') + dollars(displayed, precise);
}
export function tokenCount(value: number | string | null) {
  return value === null ? '—' : Number(value).toLocaleString();
}
export const requestCount = (n: number) => n.toLocaleString() + (n === 1 ? ' request' : ' requests');
export function summaryLabel({ requests, summaryRequests }: UsageTotal) {
  if (!summaryRequests) {
    return '';
  }
  return summaryRequests === requests
    ? 'Summary only'
    : 'Includes ' + (summaryRequests === 1 ? '1 summary' : summaryRequests.toLocaleString() + ' summaries');
}

export function priceNote(total: UsageTotal, table = false) {
  if (!table && !total.unpricedRequests && total.requests && total.catalogRequests === total.requests) {
    return catalogSource;
  }
  const plan = total.ollamaPlanRequests ?? 0;
  const cache = total.unknownCacheRequests ?? 0;
  const unknown = total.unpricedRequests - plan;
  const hasAmount = cost(total) !== null;
  const notes = [];
  if (plan && plan < total.requests) {
    const label = requestCount(plan) + ' on your Ollama plan';
    notes.push(hasAmount ? '+ ' + label + ' (not included)' : label);
  }
  if (unknown) {
    const label = 'price unknown for ' + requestCount(unknown);
    // a request with a known subtotal still contributes to the lower bound.
    const partial =
      total.known.reportedMicroUSD + total.known.estimatedMicroUSD > total.requests - total.unpricedRequests;
    notes.push(!hasAmount ? label : label + (partial ? ' (missing charges not included)' : ' (not included)'));
  }
  if (cache) {
    notes.push('cache lifetime unclear for ' + requestCount(cache));
  }
  return notes.join(' · ');
}
