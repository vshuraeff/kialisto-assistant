import { css } from '@emotion/css';
import React, { type ReactNode, useEffect, useMemo } from 'react';
import {
  dateTime,
  FieldType,
  getValueFormatterIndex,
  LoadingState,
  toDataFrame,
  type GrafanaTheme2,
  type PanelData,
} from '@grafana/data';
import { PanelRenderer } from '@grafana/runtime';
import { Icon, PanelChrome, Text, Tooltip, useStyles2, useTheme2 } from '@grafana/ui';
import {
  billingLabel,
  catalogSource,
  cost,
  dollars,
  exactCost,
  ollamaPlan,
  priceNote,
  requestCount,
  summaryLabel,
  money,
  tokenCount,
  tokensIn,
  type PriceSource,
  type UsageReport,
  type UsageTotal,
} from '../chat/usage';
import { PLUGIN_ID } from '../constants';
import { titleOf } from '../components/historyProblem';
import { useElementWidth } from '../components/useElementWidth';
import { chatHref } from '../components/workspace';
import {
  listedModelName,
  modelsForProvider,
  providerEntry,
  readModels,
  readProviders,
  useModelChoice,
} from '../chat/modelChoice';
import { readableModelId } from '../config/modelNames';
import { PROVIDER_IDS } from '../contracts';
import { BillingComparison } from './BillingComparison';

interface Period {
  from: number;
  to: number;
  hourly: boolean;
}
// Grafana keys bar scales by unit. Keep the two scales independent and
// format the mirrored ticks without changing any built-in unit.
const tokenUnits = { left: PLUGIN_ID + '-tokens-in', right: PLUGIN_ID + '-tokens-out' };
for (const unit of Object.values(tokenUnits)) {
  getValueFormatterIndex()[unit] ??= (value) => ({ text: Math.abs(value).toLocaleString() });
}

const number = (name: string, values: Array<number | null>, axis?: 'left' | 'right', color?: string) => ({
  name,
  type: FieldType.number as const,
  values,
  config: {
    unit: axis ? tokenUnits[axis] : 'locale',
    decimals: 0,
    noValue: '—',
    color: color ? { mode: 'fixed', fixedColor: color } : undefined,
    custom:
      axis &&
      (axis === 'right'
        ? { axisPlacement: axis, axisLabel: 'Tokens out', transform: 'negative-Y' }
        : { axisPlacement: axis, axisLabel: 'Tokens in' }),
  },
});
const output = (t: UsageTotal) => (t.values.output === null ? null : Number(t.values.output));

// Each half of the mirrored plot fits about four lines of text. Grafana
// controls value labels for the whole panel, even on stacked bars.
function hasThinStack(paid: Array<number | null>, free: Array<number | null>) {
  const peak = Math.max(...paid.map((value, i) => Number(value) + Number(free[i])));
  return paid.some((value, i) => {
    const smaller = Math.min(Number(value), Number(free[i]));
    return smaller > 0 && smaller < peak / 4;
  });
}

function Panel({
  title,
  fields,
  period,
  chart = false,
}: {
  title: string;
  fields: Array<ReturnType<typeof number> | { name: string; type: FieldType.string; values: string[] }>;
  period: Period;
  chart?: boolean;
}) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const theme = useTheme2();
  const height = chart ? 276 : 128;
  const compact = width < 440;
  const legendHeight = chart ? (compact ? 44 : 24) : 0;
  const from = dateTime(period.from),
    to = dateTime(period.to);
  const data: PanelData = {
    state: LoadingState.Done,
    series: [toDataFrame({ refId: 'A', fields })],
    timeRange: { from, to, raw: { from, to } },
  };
  const options = chart
    ? {
        legend: { showLegend: false },
        tooltip: { mode: 'multi' },
        // Normal stacking shares the bar slot. Negative Y puts Out below the same zero.
        stacking: 'normal',
        groupWidth: 0.7,
        barWidth: 0.9,
        orientation: 'vertical',
        showValue: 'auto',
      }
    : {
        reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
        colorMode: 'none',
        graphMode: 'none',
        justifyMode: 'center',
        textMode: 'value',
      };
  if (chart) {
    const [, inPaid, inFree, outPaid, outFree] = data.series[0].fields;
    if (hasThinStack(inPaid.values, inFree.values) || hasThinStack(outPaid.values, outFree.values)) {
      options.showValue = 'never';
    }
  }
  return (
    <div ref={ref} style={{ height, minWidth: 0 }}>
      {width > 0 && (
        <PanelChrome
          title={title}
          width={width}
          height={height}
          description={chart ? 'Free or plan: local models, your Ollama plan and OpenRouter free models.' : undefined}
        >
          {(w, h) => (
            <>
              <div style={{ position: 'relative', height: h - legendHeight }}>
                <PanelRenderer
                  pluginId={chart ? 'barchart' : 'stat'}
                  title={title}
                  width={w}
                  height={h - legendHeight}
                  data={data}
                  options={options}
                  fieldConfig={{
                    defaults: chart ? { noValue: '—', custom: { axisCenteredZero: true } } : { noValue: '—', min: 0 },
                    overrides: [],
                  }}
                />
              </div>
              {chart && (
                <div
                  aria-label="Token legend"
                  role="list"
                  className={tokenLegend}
                  style={{
                    height: legendHeight,
                    gridTemplate: compact ? '1fr 1fr / 1fr 1fr' : '1fr / repeat(4,max-content)',
                  }}
                >
                  {fields.map(
                    (field) =>
                      field.type === FieldType.number &&
                      field.config.color && (
                        <span role="listitem" key={field.name}>
                          <i
                            style={{ background: theme.visualization.getColorByName(field.config.color.fixedColor) }}
                          />
                          {field.name}
                        </span>
                      )
                  )}
                </div>
              )}
            </>
          )}
        </PanelChrome>
      )}
    </div>
  );
}

const tokenLegend = css({
  display: 'grid',
  gridAutoFlow: 'column',
  justifyContent: 'space-between',
  alignItems: 'center',
  fontSize: 12,
  i: { display: 'inline-block', width: 12, height: 4, borderRadius: 2, verticalAlign: 'middle', marginRight: 5 },
});

const styles = (theme: GrafanaTheme2) => ({
  digest: css({
    display: 'block',
    width: 0,
    minWidth: '100%',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    overflow: 'hidden',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
  }),
  table: css({
    overflow: 'auto',
    maxHeight: 420,
    padding: theme.spacing(0, 1),
    fontVariantNumeric: 'tabular-nums',
    table: { width: '100%', borderCollapse: 'collapse' },
    'td,th': {
      textAlign: 'right',
      whiteSpace: 'nowrap',
      padding: theme.spacing(1),
      borderBottom: '1px solid ' + theme.colors.border.weak,
    },
    th: {
      position: 'sticky',
      top: 0,
      backgroundColor: theme.colors.background.primary,
      color: theme.colors.text.secondary,
      fontWeight: 500,
    },
    'td:first-child,th:first-child': {
      textAlign: 'left',
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
      minWidth: 140,
    },
    'td:last-child': { whiteSpace: 'normal', minWidth: 90, maxWidth: 175 },
    a: { color: theme.colors.text.link, textDecoration: 'underline' },
    'tr:last-child td': { borderBottom: 'none' },
  }),
  centered: css({
    display: 'grid',
    alignContent: 'center',
    justifyItems: 'center',
    textAlign: 'center',
    height: '100%',
    padding: theme.spacing(0, 1),
    gap: 4,
    overflowWrap: 'anywhere',
  }),
  plot: css({
    margin: theme.spacing(1, 2, 4, 1),
    display: 'grid',
    gridTemplateColumns: 'auto 1fr',
    gap: 8,
    height: 160,
    fontSize: 12,
    color: theme.colors.text.secondary,
    '> div': { display: 'flex', position: 'relative' },
    '> div:first-child': { flexDirection: 'column', justifyContent: 'space-between', textAlign: 'right' },
    '> div:last-child': { borderBlock: '1px solid ' + theme.colors.border.weak, marginBlock: 8 },
    span: { display: 'flex', flex: 1, alignItems: 'end', justifyContent: 'center' },
    'span:hover, span:focus-visible': { background: theme.colors.action.hover },
    i: { background: theme.colors.primary.main, width: '75%', maxWidth: 80 },
    'span > small': { position: 'absolute', top: 'calc(100% + 6px)', fontSize: 'inherit', whiteSpace: 'nowrap' },
  }),
  stats: css({
    display: 'grid',
    gap: 12,
    gridTemplateColumns: 'repeat(4,minmax(0,1fr))',
    '@media (max-width: 870px)': { gridTemplateColumns: 'repeat(2,minmax(0,1fr))' },
  }),
  charts: css({ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 410px),1fr))' }),
});

function CostChart({
  series,
  labels,
  title,
  note,
}: {
  series: UsageReport['series'];
  labels: string[];
  title: string;
  note: string;
}) {
  const classes = useStyles2(styles);
  const amounts = series.map((s) => cost(s.total));
  const peak = Math.max(0, ...amounts.map((v) => v ?? 0));
  // use whole-cent ticks when possible and a single interval for sub-cent peaks
  const top = peak <= 0.01 ? peak : Math.ceil(peak * 50) / 50;
  return (
    <PanelChrome title={title}>
      {top === 0 ? (
        <div className={classes.centered} style={{ minHeight: 190 }}>
          {note || 'No charges for this period.'}
        </div>
      ) : (
        <div className={classes.plot}>
          <div>
            <div>{dollars(top)}</div>
            {top >= 0.02 && <div>{dollars(top / 2)}</div>}
            <div>{dollars(0)}</div>
          </div>
          <div>
            {series.map(({ startMs, total }, i) => {
              const amount = amounts[i];
              const text = labels[i] + ' · ' + exactCost(total);
              return (
                <Tooltip key={startMs} content={text}>
                  <span aria-label={text} tabIndex={0}>
                    {amount !== null && amount > 0 && (
                      <i style={{ height: (100 * amount) / top + '%', minHeight: 1 }} />
                    )}
                    {(series.length <= 4 || i === 0 || i === series.length - 1) && (
                      <small style={series.length <= 4 ? undefined : i === 0 ? { left: 0 } : { right: 0 }}>
                        {labels[i]}
                      </small>
                    )}
                  </span>
                </Tooltip>
              );
            })}
          </div>
        </div>
      )}
    </PanelChrome>
  );
}

// native panel chrome with accessible links and per-row notes
function Totals({
  title,
  column,
  rows,
}: {
  title: string;
  column: string;
  rows: Array<{ key: string; label: ReactNode; total: UsageTotal }>;
}) {
  const classes = useStyles2(styles);
  if (!rows.length) {
    return null;
  }
  return (
    <PanelChrome title={title}>
      <div className={classes.table}>
        <table aria-label={title}>
          <thead>
            <tr>
              {[column, 'Requests', 'Tokens in', 'Tokens out', 'Cost'].map((name) => (
                <th key={name} scope="col">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, label, total: t }) => {
              const note = priceNote(t, true);
              const known = Math.min(t.known.inputUncached, t.known.cacheRead, t.known.cacheWrite);
              return (
                <tr key={key}>
                  <td>{label}</td>
                  <td>{t.requests.toLocaleString()}</td>
                  <td>
                    {tokenCount(tokensIn(t))}
                    {known > 0 && known < t.requests ? '*' : ''}
                  </td>
                  <td>
                    {tokenCount(t.values.output)}
                    {t.known.output > 0 && t.known.output < t.requests ? '*' : ''}
                  </td>
                  <td>
                    <Tooltip content={exactCost(t)}>
                      <span tabIndex={0}>{money(t)}</span>
                    </Tooltip>
                    {note && (
                      <Tooltip content={note}>
                        <span aria-label={note} tabIndex={0}>
                          {' '}
                          <Icon name="info-circle" size="sm" />
                        </span>
                      </Tooltip>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </PanelChrome>
  );
}

const priceLabels: Record<PriceSource | 'mixed', string> = {
  reported: 'Cost from provider',
  admin: 'Price set by an administrator',
  catalog: catalogSource,
  local: 'Free (runs locally)',
  plan: ollamaPlan,
  none: 'Price not known yet',
  mixed: 'Multiple price sources',
};

const providers: Record<string, string> = {
  'ollama-local': 'Ollama',
  'ollama-cloud': 'Ollama Cloud',
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  custom: 'Custom provider',
};
function provider(id: string) {
  return providerEntry(providers, id) ?? readableModelId(id);
}
const day = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

export function UsagePanels({
  report,
  period,
  login,
  detail,
  offset,
}: {
  report: UsageReport;
  period: Period;
  login: (id: string) => string;
  detail: boolean;
  offset: number;
}) {
  const { total, series, providers, breakdown, users = [], conversations = [] } = report;
  const { models, offer, problem, modelProblems } = useModelChoice();
  const catalogs = useMemo(() => {
    const used = new Set(breakdown.map(({ model }) => model.provider));
    return (offer?.providers.map(({ id }) => id) ?? PROVIDER_IDS).filter((id) => used.has(id));
  }, [breakdown, offer]);
  useEffect(() => {
    if (offer) {
      catalogs.forEach((id) => void readModels(id));
    } else if (catalogs.length) {
      void readProviders();
    }
  }, [catalogs, offer]);
  const loading = new Set(
    catalogs.filter((id) => {
      const failed = offer ? providerEntry(modelProblems, id) : problem;
      return !failed && !modelsForProvider(models, id);
    })
  );
  const classes = useStyles2(styles);
  const by = period.hourly ? 'hour' : 'day';
  const time = {
    name: 'Time',
    type: FieldType.string as const,
    values: series.map(({ startMs }) =>
      new Date(startMs).toLocaleString(
        undefined,
        period.hourly
          ? { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' }
          : { timeZone: 'UTC', day: 'numeric', month: 'short' }
      )
    ),
  };
  const counts = (key: 'inPaid' | 'inFree' | 'outPaid' | 'outFree') =>
    series.map((s) => (s[key] == null ? null : Number(s[key])));
  const amount = cost(total);
  const note = billingLabel(total) || priceNote(total);
  const partial = total.known.inputUncached < total.requests || total.known.output < total.requests;
  return (
    <>
      <div className={classes.stats}>
        <PanelChrome title={total.known.estimatedMicroUSD && !total.free ? 'Estimated cost' : 'Cost'}>
          <div className={classes.centered} style={{ minHeight: 72, containerType: 'inline-size' }}>
            <Tooltip content={exactCost(total)}>
              <strong tabIndex={0} style={{ fontSize: 'clamp(14px, 13cqi, 34px)', whiteSpace: 'nowrap' }}>
                {amount === null ? '—' : money(total)}
              </strong>
            </Tooltip>
            {note && (
              <Text color="secondary" variant="bodySmall">
                {note}
              </Text>
            )}
          </div>
        </PanelChrome>
        <Panel title="Tokens in" fields={[number('In', [tokensIn(total)])]} period={period} />
        <Panel title="Tokens out" fields={[number('Out', [output(total)])]} period={period} />
        <Panel title="Requests" fields={[number('Requests', [total.requests])]} period={period} />
      </div>
      {partial && <Text color="secondary">An asterisk means some requests have missing token counts.</Text>}
      <div className={classes.charts}>
        <Panel
          chart
          period={period}
          title={'Tokens by ' + by}
          fields={[
            time,
            number('In · paid', counts('inPaid'), 'left', 'dark-green'),
            number('In · free or plan', counts('inFree'), 'left', 'light-green'),
            number('Out · paid', counts('outPaid'), 'right', 'dark-yellow'),
            number('Out · free or plan', counts('outFree'), 'right', 'light-yellow'),
            // Extra string fields appear only in the bar chart tooltip.
            {
              name: 'Total in',
              type: FieldType.string,
              values: series.map((s) => tokensIn(s.total)?.toLocaleString() ?? '—'),
            },
            {
              name: 'Total out',
              type: FieldType.string,
              values: series.map((s) => output(s.total)?.toLocaleString() ?? '—'),
            },
          ]}
        />
        <CostChart series={series} labels={time.values} title={'Cost by ' + by + ' (USD)'} note={note} />
      </div>
      <Totals
        title="Users"
        column="User"
        rows={users.map((u) => ({ key: u.userId, label: login(u.userId), total: u.total }))}
      />
      <Totals
        title="Chats"
        column="Chat"
        rows={conversations.map(({ conversationId, title, record, deleted, startMs, total }, i) => ({
          key: conversationId,
          total,
          label: deleted ? (
            <>
              {titleOf(deleted)} · Archived {day(deleted.deletedMs)}
              {total.summaryRequests ? ' · ' + summaryLabel(total) : ''}
              {deleted.digest && (
                <Tooltip content={deleted.digest}>
                  <span className={classes.digest} tabIndex={0}>
                    {deleted.digest}
                  </span>
                </Tooltip>
              )}
            </>
          ) : detail ? (
            title || 'Chat ' + (offset + i + 1) + (startMs !== undefined ? ' · started ' + day(startMs) : '')
          ) : record ? (
            <a href={chatHref(record.id)}>{titleOf(record)}</a>
          ) : (
            'Chat without a saved record'
          ),
        }))}
      />
      <Totals
        title="Providers"
        column="Provider"
        rows={providers.map((p) => ({ key: p.provider, label: provider(p.provider), total: p.total }))}
      />
      {report.anthropicBilling && !detail && (
        <BillingComparison report={report.anthropicBilling} className={classes.table} />
      )}
      <Totals
        title="Models"
        column="Model"
        rows={breakdown.map(({ model: m, total, priceSource, prices }) => ({
          key: JSON.stringify(m),
          total,
          label: (
            <Tooltip
              content={
                <>
                  {[m.requestedModel, m.reportedModel !== m.requestedModel ? m.reportedModel : '']
                    .filter(Boolean)
                    .join(' → ') || 'Unknown'}
                  {prices?.map(({ source, requests, catalogId, rates }, i) => (
                    <div key={i}>
                      {priceLabels[source]} · {requestCount(requests)}
                      {catalogId && ' · ' + catalogId}
                      {rates && (
                        <div>
                          USD per million tokens: input {rates.input || '—'}, output {rates.output || '—'}, cache read{' '}
                          {rates.cacheRead || '—'}, cache write {rates.cacheWrite || '—'}
                        </div>
                      )}
                    </div>
                  ))}
                </>
              }
            >
              <span tabIndex={0}>
                {loading.has(m.provider)
                  ? 'Loading…'
                  : listedModelName(models, m.provider, m.requestedModel || m.reportedModel) || 'Unknown'}{' '}
                <Text color="secondary" variant="bodySmall">
                  · {provider(m.provider)}
                  {m.instance === 'draft' ? ' (test)' : ''}
                  {priceSource && priceSource !== 'local' && priceSource !== 'plan' && ' · ' + priceLabels[priceSource]}
                </Text>
              </span>
            </Tooltip>
          ),
        }))}
      />
      {detail && (
        <Totals
          title="Daily totals"
          column="Date (UTC)"
          rows={series.map((s) => ({ key: String(s.startMs), label: day(s.startMs), total: s.total }))}
        />
      )}
    </>
  );
}
