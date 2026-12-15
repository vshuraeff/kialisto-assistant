import { css } from '@emotion/css';
import React, { type ReactNode, useState } from 'react';
import type { GrafanaTheme2 } from '@grafana/data';
import { Icon, Spinner, useStyles2, useTheme2 } from '@grafana/ui';

import type { TimelineItem } from '../agent/session';
import { toolStates } from './ToolCard';

// only fold background work. keep decisions, uncertain writes and rendered results in the conversation.
function canFold(item: TimelineItem) {
  return (
    item.type === 'tool' &&
    !item.preview &&
    !item.result?.display &&
    item.state !== 'unknown' &&
    item.state !== 'rejected' &&
    item.state !== 'awaiting-approval'
  );
}

export function groupToolCalls(items: TimelineItem[], standaloneIds: ReadonlySet<string>): TimelineItem[][] {
  const rows: TimelineItem[][] = [];
  for (let start = 0; start < items.length;) {
    let last = start;
    if (!standaloneIds.has(items[start].id) && canFold(items[start])) {
      for (let i = start + 1; i < items.length; i++) {
        const item = items[i];
        if (standaloneIds.has(item.id)) {
          break;
        }
        if (canFold(item)) {
          last = i;
        } else if (item.type === 'notice' && item.kind === 'compacted') {
          continue;
        } else if (item.type !== 'assistant' || item.text || item.streaming) {
          break;
        }
      }
    }
    rows.push(items.slice(start, last + 1));
    start = last + 1;
  }
  return rows;
}

interface Props {
  items: TimelineItem[];
  renderEntry: (item: TimelineItem, defaultOpen: boolean) => ReactNode;
}

type View = 'closed' | 'all' | 'failed' | { name: string } | { id: string };
const hues = ['blue', 'green', 'purple', 'light-blue', 'light-green', 'light-purple'];

export function ToolStrip({ items, renderEntry }: Props) {
  const styles = useStyles2(getStyles);
  const theme = useTheme2();
  const [view, setView] = useState<View>('closed');
  const [hint, setHint] = useState<number>();
  const calls = items.filter((item) => item.type === 'tool');
  const markLabel = (i: number) => `${i + 1} · ${calls[i].name} · ${toolStates[calls[i].state].label}`;
  const tools = new Map<string, { count: number; color: string }>();
  for (const { name } of calls) {
    const tool = tools.get(name);
    if (tool) {
      tool.count++;
    } else {
      tools.set(name, { count: 1, color: theme.visualization.getColorByName(hues[tools.size % hues.length]) });
    }
  }
  const failed = calls.filter((call) => call.state === 'failed');
  const active = calls.find((call) => call.state === 'running') ?? calls.find((call) => call.state === 'preparing');
  const stopped = calls.filter((call) => call.state === 'cancelled');
  const selected = typeof view === 'object' && 'id' in view ? calls.find((call) => call.id === view.id) : undefined;
  const filter = typeof view === 'object' && 'name' in view ? view.name : undefined;
  const expanded =
    view === 'all' || (view === 'failed' && failed.length > 0) || (filter !== undefined && tools.has(filter));
  const visible =
    view === 'failed' ? failed : filter !== undefined ? calls.filter((call) => call.name === filter) : items;

  return (
    <div className={styles.box}>
      <div className={styles.header}>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={expanded}
          onClick={() => setView(expanded ? 'closed' : 'all')}
        >
          <Icon name={expanded ? 'angle-down' : 'angle-right'} /> {calls.length} tool calls
        </button>
        {active && (
          <span>
            <Spinner inline size="sm" /> {toolStates[active.state].label} · {active.name}
          </span>
        )}
        {stopped.length > 0 && <span>{stopped.length} stopped</span>}
        {failed.length > 0 && (
          <button
            type="button"
            className={styles.failure}
            aria-pressed={view === 'failed'}
            onClick={() => setView(view === 'failed' ? 'closed' : 'failed')}
          >
            {failed.length} failed
          </button>
        )}
        {!active && !failed.length && !stopped.length && (
          <span className={styles.done}>
            <Icon name="check" size="sm" /> Done
          </span>
        )}
      </div>
      {expanded ? (
        <>
          <div className={styles.filters}>
            <button type="button" aria-pressed={view === 'all'} onClick={() => setView('all')}>
              All {calls.length}
            </button>
            {Array.from(tools, ([name, { count }]) => (
              <button
                key={name}
                type="button"
                aria-pressed={filter === name}
                onClick={() => setView(filter === name ? 'all' : { name })}
              >
                {name} {count}
              </button>
            ))}
          </div>
          <div
            className={styles.history}
            key={JSON.stringify(view)}
            role="region"
            aria-label="Tool history"
            tabIndex={0}
          >
            {visible.map((item) => (
              <React.Fragment key={item.id}>{renderEntry(item, view === 'failed')}</React.Fragment>
            ))}
          </div>
        </>
      ) : (
        <>
          <div
            className={styles.strip}
            role="toolbar"
            aria-label="Tool calls"
            onMouseLeave={() => setHint(undefined)}
            onBlur={() => setHint(undefined)}
          >
            {calls.map(({ id, name, state }, i) => {
              const label = markLabel(i);
              const color =
                state === 'done'
                  ? tools.get(name)?.color
                  : state === 'failed'
                    ? theme.colors.error.text
                    : theme.colors.warning.text;
              return (
                <button
                  key={id}
                  type="button"
                  aria-label={label}
                  title={label}
                  aria-pressed={selected?.id === id}
                  tabIndex={id === (selected ?? calls[0]).id ? 0 : -1}
                  onMouseEnter={() => setHint(i)}
                  onFocus={() => setHint(i)}
                  onKeyDown={(event) => {
                    const button = event.currentTarget;
                    const target =
                      event.key === 'ArrowRight'
                        ? button.nextElementSibling
                        : event.key === 'ArrowLeft'
                          ? button.previousElementSibling
                          : null;
                    if (target instanceof HTMLElement) {
                      event.preventDefault();
                      target.focus();
                    }
                  }}
                  style={{ color }}
                  onClick={() => setView(selected?.id === id ? 'closed' : { id })}
                />
              );
            })}
          </div>
          <div className={styles.hint}>
            {hint !== undefined && calls[hint]
              ? markLabel(hint)
              : `1 – ${calls.length} · ${tools.size} ${tools.size === 1 ? 'tool' : 'tools'}`}
          </div>
          {selected && (
            <div key={selected.id} className={styles.history}>
              {renderEntry(selected, true)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  box: css({
    padding: theme.spacing(0.75, 1),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    overflowWrap: 'anywhere',
    '& button:enabled': { cursor: 'pointer' },
  }),
  header: css({ display: 'flex', gap: theme.spacing(1), alignItems: 'center', flexWrap: 'wrap' }),
  toggle: css({
    background: 'none',
    border: 0,
    color: theme.colors.text.primary,
    padding: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    marginRight: 'auto',
  }),
  failure: css({
    color: theme.colors.error.text,
    background: 'none',
    border: 0,
    padding: 0,
    '&:hover, &[aria-pressed=true]': { textDecoration: 'underline' },
  }),
  done: css({ color: theme.colors.success.text }),
  hint: css({ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  strip: css({
    display: 'flex',
    gap: 2,
    overflowX: 'auto',
    scrollbarWidth: 'thin',
    padding: 2,
    '& button': {
      border: 0,
      padding: 0,
      flex: '1 0 12px',
      height: 24,
      background: 'none',
      '&::before': { content: '""', display: 'block', backgroundColor: 'currentColor', height: 12, borderRadius: 2 },
      '&:hover::before, &[aria-pressed=true]::before, &:focus-visible::before': {
        outline: `1px solid ${theme.colors.text.primary}`,
        outlineOffset: 1,
      },
    },
  }),
  filters: css({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 4,
    marginTop: 6,
    '& button': {
      border: `1px solid ${theme.colors.border.medium}`,
      borderRadius: theme.shape.radius.default,
      background: 'none',
      color: 'inherit',
      padding: '2px 6px',
      maxWidth: '100%',
      overflowWrap: 'anywhere',
      '&[aria-pressed=true], &:hover': { background: theme.colors.action.selected, color: theme.colors.text.primary },
    },
  }),
  history: css({
    marginTop: 6,
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    maxHeight: 'min(40vh, 320px)',
    overflow: 'auto',
    padding: 2,
    color: theme.colors.text.primary,
  }),
});
