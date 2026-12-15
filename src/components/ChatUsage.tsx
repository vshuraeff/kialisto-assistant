import { css } from '@emotion/css';
import React, { useEffect, useState } from 'react';
import { type GrafanaTheme2, locationUtil } from '@grafana/data';
import { Button, Dropdown, Text, useStyles2 } from '@grafana/ui';
import { cost, dollars, loadUsage, money, priceNote, tokensIn, tokenCount, type UsageTotal } from '../chat/usage';
import { USAGE_PATH } from './workspace';

export function ChatUsage({ id, idle }: { id: string; idle: boolean }) {
  const styles = useStyles2(getStyles);
  const [total, setTotal] = useState<UsageTotal>();
  useEffect(() => {
    if (!idle) {
      return;
    }
    let active = true;
    // allow the detached ledger writer to finish after the stream closes
    const timer = setTimeout(() => {
      loadUsage('me/conversations/' + encodeURIComponent(id)).then(
        (report) => {
          if (active) {
            setTotal(report.total);
          }
        },
        () => {
          if (active) {
            setTotal(undefined);
          }
        }
      );
    }, 600);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, idle]);
  if (!total?.requests) {
    return null;
  }
  const amount = cost(total);
  const note = priceNote(total, true);
  const exact = money(total, true);
  let summary = money(total);
  if (total.ollamaPlanRequests === total.requests) {
    summary = 'on plan';
  } else if (total.free) {
    summary = 'free';
  } else if (amount === null) {
    summary = 'usage';
  } else if (total.known.estimatedMicroUSD && !total.unpricedRequests && amount >= 0.0001 && amount < 0.01) {
    const micro = Number(total.values.reportedMicroUSD) + Number(total.values.estimatedMicroUSD);
    summary = '≈ ' + dollars(Math.round(micro / 100) / 10000);
  }
  const details = (
    <div role="group" aria-label="This chat" className={styles.details}>
      <strong>This chat</strong>
      <dl>
        <dt>Input tokens</dt>
        <dd>{tokenCount(tokensIn(total))}</dd>
        <dt>Output tokens</dt>
        <dd>{tokenCount(total.values.output)}</dd>
        <dt>
          {note && amount !== null ? 'Known subtotal' : total.known.estimatedMicroUSD ? 'Estimated cost' : 'Cost'}
        </dt>
        <dd>{exact === '—' ? 'Unknown' : exact}</dd>
      </dl>
      {note && <Text color="warning">{note}</Text>}
      <a href={locationUtil.assureBaseUrl(USAGE_PATH)}>View usage</a>
    </div>
  );
  return (
    <Dropdown overlay={details} placement="bottom-end">
      <Button
        size="sm"
        fill="outline"
        aria-description={note || undefined}
        icon={note ? 'exclamation-triangle' : 'graph-bar'}
      >
        Chat {summary}
      </Button>
    </Dropdown>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  details: css({
    display: 'grid',
    gap: theme.spacing(1),
    width: 'min(280px, 90vw)',
    padding: theme.spacing(1.5),
    background: theme.colors.background.elevated,
    border: `1px solid ${theme.colors.border.medium}`,
    borderRadius: theme.shape.radius.default,
    boxShadow: theme.shadows.z3,
    color: theme.colors.text.primary,
    fontSize: theme.typography.sm.fontSize,
    overflowWrap: 'anywhere',
    dl: { display: 'grid', gridTemplateColumns: 'auto 1fr', gap: theme.spacing(0.5, 1), margin: 0 },
    dt: { color: theme.colors.text.secondary, fontWeight: 'normal' },
    dd: { margin: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
    a: { color: theme.colors.text.link, justifySelf: 'start' },
  }),
});
