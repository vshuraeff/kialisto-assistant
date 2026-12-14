import { css } from '@emotion/css';
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { OrgRole, type GrafanaTheme2 } from '@grafana/data';
import { config, getBackendSrv } from '@grafana/runtime';
import { Banner, Button, Combobox, Field, Input, Modal, Stack, Switch, useStyles2 } from '@grafana/ui';

import { isOtherUser, OTHER_USER, viewer } from '../assistant/viewer';
import { requestOptions } from '../chat/backendStorage';
import { MAX_MODEL_ID_LENGTH, type ProviderId } from '../contracts';
import { PROVIDERS, specOf } from './providers';

const providerOptions = PROVIDERS.map(({ id, label }) => ({ value: id, label }));
const rateFields = [
  ['input', 'Price per 1M input tokens', 'Input'],
  ['output', 'Price per 1M output tokens', 'Output'],
  ['cacheRead', 'Price per 1M tokens read from cache', 'Cache read'],
  ['cacheWrite', 'Price per 1M tokens saved to cache', 'Cache write'],
] as const;

type Rates = Record<(typeof rateFields)[number][0], string>;
const emptyRates: Rates = { input: '', output: '', cacheRead: '', cacheWrite: '' };
const decimal = /^\d{1,9}(?:\.\d{1,12})?$/;
const sourceLabels = {
  admin: 'Custom rate',
  catalog: 'From OpenRouter',
  local: 'Free (local)',
  plan: 'Billed by your Ollama plan',
  none: 'Price unavailable',
};

type PriceItem = {
  provider: ProviderId;
  model: string;
  source: keyof typeof sourceLabels;
  catalogId?: string;
  rates?: Rates;
  tiered?: boolean;
  appliesFrom?: string;
};

type PriceList = { enabled: boolean; connected: boolean; fetchedMs: number; refreshing: boolean; items: PriceItem[] };
type Draft = {
  provider?: ProviderId;
  model: string;
  rates: Rates;
  existing: boolean;
  appliesFrom: string;
  latestDate: string;
};
const earliestDate = '1970-01-01';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 12 });

function rateLabel(item: PriceItem, key: keyof Rates) {
  const value = item.source === 'local' ? '0' : item.rates?.[key];
  return value ? dollars.format(Number(value)) : '—';
}

export default function PriceSettings({ pluginId }: { pluginId: string }) {
  const page = viewer();
  if (!page || config.bootData.user.orgRole !== OrgRole.Admin) {
    return null;
  }
  return (
    <PriceTable
      key={JSON.stringify([pluginId, page.key])}
      path={'/api/plugins/' + pluginId + '/resources/v1/usage/prices'}
    />
  );
}

function PriceTable({ path }: { path: string }) {
  const [prices, setPrices] = useState<PriceList>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const providerInput = useRef<HTMLInputElement>(null);
  const id = useId();
  const styles = useStyles2(getStyles);

  const reload = useCallback(
    (mutation?: () => Promise<unknown>, signal?: AbortSignal) => {
      const readPrices = () =>
        getBackendSrv().get<PriceList>(path, undefined, undefined, { ...requestOptions(), abortSignal: signal });
      let changed = false;
      const result = mutation
        ? mutation().then(() => {
            changed = true;
            return readPrices();
          })
        : readPrices();
      result
        .then((list) => {
          if (!signal?.aborted) {
            setPrices(list);
          }
        })
        .catch((failure) => {
          if (signal?.aborted) {
            return;
          }
          if (isOtherUser(failure)) {
            setPrices(undefined);
            setDraft(undefined);
            setError(OTHER_USER);
          } else if (changed) {
            setPrices(undefined);
            setError('Price settings changed. Reload prices to see the result.');
          } else {
            setError(mutation ? 'Could not change the price settings.' : 'Could not load prices.');
          }
        })
        .finally(() => {
          if (!signal?.aborted) {
            setBusy(false);
          }
        });
    },
    [path]
  );

  useEffect(() => {
    const controller = new AbortController();
    reload(undefined, controller.signal);
    return () => controller.abort();
  }, [reload]);

  const modelLocked = busy || draft?.existing;
  const canSaveDraft =
    draft?.provider &&
    draft.model.trim() &&
    draft.appliesFrom.length === 10 &&
    draft.appliesFrom >= earliestDate &&
    draft.appliesFrom <= draft.latestDate &&
    rateFields.every(([key]) => decimal.test(draft.rates[key]));

  function editOverride(item?: PriceItem) {
    const today = new Date().toISOString().slice(0, 10);
    setDraft({
      provider: item?.provider,
      model: item?.model ?? '',
      rates: item?.rates ?? emptyRates,
      existing: item !== undefined,
      appliesFrom: today,
      latestDate: today,
    });
  }

  function update(mutation?: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    reload(mutation);
  }

  function saveOverride() {
    if (!canSaveDraft || !draft?.provider) {
      return;
    }
    const {
      provider,
      model,
      rates: { input, output, cacheRead, cacheWrite },
      existing,
      appliesFrom,
    } = draft;
    update(async () => {
      await getBackendSrv().put(
        path,
        {
          provider,
          model: existing ? model : model.trim(),
          rates: { input, output, cacheRead, cacheWrite },
          appliesFrom,
        },
        requestOptions()
      );
      setDraft(undefined);
    });
  }

  function resetOverride({ provider, model }: PriceItem) {
    const query = new URLSearchParams({ provider, model });
    update(() => getBackendSrv().delete(path + '?' + query, undefined, requestOptions()));
  }

  return (
    <section aria-labelledby={id}>
      <Stack direction="column" gap={2}>
        <h3 id={id}>Model prices</h3>
        <p>
          The Usage page estimates costs for this organization using these rates. When available, it shows the actual
          charge reported by OpenRouter.
        </p>
        {error && !(prices && draft) && <Banner variant="error" title={error} />}
        {prices && (
          <>
            {prices.connected ? (
              <p>OpenRouter is connected. Default prices come from its public catalog.</p>
            ) : (
              <Stack direction="row" gap={1} alignItems="center">
                <Switch
                  id={id + '-catalog'}
                  value={prices.enabled}
                  disabled={busy}
                  onChange={() =>
                    update(() => getBackendSrv().put(path, { enabled: !prices.enabled }, requestOptions()))
                  }
                />
                <label htmlFor={id + '-catalog'}>Get default prices from OpenRouter</label>
              </Stack>
            )}
            <div role="status">
              {prices.refreshing && 'Updating the OpenRouter catalog. Reload prices to see the latest rates.'}
              {!prices.refreshing &&
                prices.enabled &&
                (prices.fetchedMs > 0
                  ? 'Catalog updated ' + new Date(prices.fetchedMs).toLocaleString()
                  : 'The OpenRouter catalog has not loaded yet.')}
            </div>
            {prices.items.length > 0 ? (
              <div className={styles.scroll}>
                <table className={styles.table}>
                  <caption>USD per million tokens</caption>
                  <thead>
                    <tr>
                      <th scope="col">Provider</th>
                      <th scope="col">Model</th>
                      <th scope="col">Price source</th>
                      {rateFields.map(([key, label, short]) => (
                        <th className={styles.rate} scope="col" key={key} aria-label={label} title={label}>
                          {short}
                        </th>
                      ))}
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {prices.items.map((item) => {
                      const provider = specOf(item.provider).shortLabel;
                      return (
                        <tr key={JSON.stringify([item.provider, item.model])}>
                          <td className={styles.provider}>{provider}</td>
                          <th className={styles.model} scope="row" title={item.model}>
                            {item.model}
                          </th>
                          <td>
                            <span className={item.source === 'catalog' ? styles.catalog : undefined}>
                              {sourceLabels[item.source]}
                            </span>
                            {item.source === 'admin' && item.appliesFrom && (
                              <div>
                                Applies from <time dateTime={item.appliesFrom}>{item.appliesFrom}</time> (UTC)
                              </div>
                            )}
                            {item.catalogId && (
                              <details>
                                <summary>Advanced</summary>
                                <div>{item.catalogId}</div>
                                {item.tiered && <div>These are base rates. Actual rates vary by request.</div>}
                              </details>
                            )}
                          </td>
                          {rateFields.map(([key, , short]) => {
                            const rate = rateLabel(item, key);
                            return (
                              <td className={styles.rate} key={key} title={rate}>
                                <span aria-hidden="true">{short}</span>
                                {rate}
                              </td>
                            );
                          })}
                          <td>
                            {item.source !== 'local' && (
                              <Stack gap={1} wrap="wrap">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={busy}
                                  aria-label={'Override price for ' + item.model + ' on ' + provider}
                                  onClick={() => editOverride(item)}
                                >
                                  Override
                                </Button>
                                {item.source === 'admin' && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={busy}
                                    aria-label={'Reset price for ' + item.model + ' on ' + provider}
                                    onClick={() => resetOverride(item)}
                                  >
                                    Reset
                                  </Button>
                                )}
                              </Stack>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p>No model prices available.</p>
            )}
          </>
        )}
        <Stack gap={1} alignItems="center">
          <Button variant="secondary" disabled={busy} onClick={() => update()}>
            {busy ? 'Loading prices…' : 'Reload prices'}
          </Button>
          {prices && (
            <Button variant="secondary" disabled={busy} onClick={() => editOverride()}>
              Add price override
            </Button>
          )}
        </Stack>
      </Stack>
      {prices && draft && (
        <Modal
          title={draft.existing ? 'Override model price' : 'Add price override'}
          isOpen
          onDismiss={() => !busy && setDraft(undefined)}
        >
          {error && <Banner variant="error" title={error} />}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              saveOverride();
            }}
          >
            <Stack direction="column" gap={1}>
              <Field label="Provider" htmlFor={id + '-provider'}>
                <Combobox
                  id={id + '-provider'}
                  inputRef={providerInput}
                  options={providerOptions}
                  placeholder="Choose a provider"
                  value={draft.provider ?? null}
                  {...(modelLocked ? { disabled: true } : { isClearable: true as const })}
                  onChange={(option: { value: ProviderId } | null) => {
                    setDraft({ ...draft, provider: option?.value });
                    if (!option) {
                      providerInput.current?.focus();
                    }
                  }}
                />
              </Field>
              {draft.provider === 'ollama-local' && (
                <p>Price overrides apply to cloud models only. The assistant records zero cost for local models.</p>
              )}
              <Field label="Model ID" htmlFor={id + '-model'}>
                <Input
                  id={id + '-model'}
                  value={draft.model}
                  maxLength={MAX_MODEL_ID_LENGTH}
                  disabled={modelLocked}
                  onChange={(event) => setDraft({ ...draft, model: event.currentTarget.value })}
                />
              </Field>
              <Field
                label="Applies from"
                description="Select a date from January 1, 1970 through today (UTC)."
                htmlFor={id + '-applies-from'}
              >
                <Input
                  id={id + '-applies-from'}
                  type="date"
                  min={earliestDate}
                  max={draft.latestDate}
                  required
                  value={draft.appliesFrom}
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, appliesFrom: event.currentTarget.value })}
                />
              </Field>
              <p>Enter all four rates in USD per million tokens. Use 0 for free tokens.</p>
              {rateFields.map(([key, label]) => {
                const invalid = draft.rates[key] !== '' && !decimal.test(draft.rates[key]);
                return (
                  <Field
                    key={key}
                    label={label}
                    htmlFor={id + '-' + key}
                    invalid={invalid}
                    error="Enter a rate of 0 or more, with up to 9 digits before the decimal point and 12 after it."
                  >
                    <Input
                      id={id + '-' + key}
                      inputMode="decimal"
                      value={draft.rates[key]}
                      disabled={busy}
                      onChange={(event) =>
                        setDraft({ ...draft, rates: { ...draft.rates, [key]: event.currentTarget.value } })
                      }
                    />
                  </Field>
                );
              })}
              <Stack gap={1}>
                <Button type="submit" disabled={busy || !canSaveDraft}>
                  Save price override
                </Button>
                <Button variant="secondary" type="button" disabled={busy} onClick={() => setDraft(undefined)}>
                  Cancel
                </Button>
              </Stack>
            </Stack>
          </form>
        </Modal>
      )}
    </section>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  scroll: css({ containerType: 'inline-size', width: '100%', maxHeight: '36rem', overflow: 'auto' }),
  table: css({
    width: '100%',
    textAlign: 'left',
    caption: { captionSide: 'top', textAlign: 'left', paddingBottom: theme.spacing(1) },
    thead: { position: 'sticky', top: 0, zIndex: 1, background: theme.colors.background.secondary },
    details: {
      display: 'block',
      marginTop: theme.spacing(0.5),
      color: theme.colors.text.secondary,
      overflowWrap: 'anywhere',
    },
    summary: { cursor: 'pointer' },
    'th, td': {
      padding: theme.spacing(1, 0.75),
      borderBottom: '1px solid ' + theme.colors.border.weak,
      verticalAlign: 'top',
    },
    '@container (max-width: 900px)': {
      'thead, tbody': { display: 'block' },
      tr: {
        display: 'grid',
        gridTemplateColumns: 'minmax(106px, 1fr) minmax(150px, 1.55fr) minmax(136px, 1.3fr) minmax(90px, 1.2fr)',
        borderBottom: '1px solid ' + theme.colors.border.weak,
      },
      'th, td': { borderBottom: 0 },
    },
  }),
  provider: css({ minWidth: 100, whiteSpace: 'nowrap' }),
  model: css({ minWidth: 150, maxWidth: '20rem', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }),
  catalog: css({ whiteSpace: 'nowrap' }),
  rate: css({
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    span: { display: 'none' },
    '@container (max-width: 900px)': {
      'thead &': { position: 'absolute', clipPath: 'inset(50%)', width: 1, height: 1, padding: 0 },
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      order: 1,
      textAlign: 'left',
      paddingTop: 0,
      span: { display: 'block', color: theme.colors.text.secondary, fontSize: '0.85em' },
    },
  }),
});
