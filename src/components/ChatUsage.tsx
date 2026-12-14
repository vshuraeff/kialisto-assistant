import React, { useEffect, useState } from 'react';
import { locationUtil } from '@grafana/data';
import { Text, Tooltip } from '@grafana/ui';
import { exactCost, loadUsage, money, priceNote, tokensIn, tokenCount, type UsageTotal } from '../chat/usage';
import { USAGE_PATH } from './workspace';

export function ChatUsage({ id, idle }: { id: string; idle: boolean }) {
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
  const label = `This chat: ${tokenCount(tokensIn(total))} tokens in, ${tokenCount(total.values.output)} out`;
  const amount = money(total);
  const price = [amount === '—' ? '' : amount, priceNote(total)].filter(Boolean).join(' · ');
  return (
    <div style={{ textAlign: 'center', padding: '4px 8px' }}>
      <Text color="secondary" variant="bodySmall">
        <Tooltip content={exactCost(total)}>
          <a href={locationUtil.assureBaseUrl(USAGE_PATH)} style={{ textDecoration: 'underline' }}>
            {price ? `${label} · ${price}` : label}
          </a>
        </Tooltip>
      </Text>
    </div>
  );
}
