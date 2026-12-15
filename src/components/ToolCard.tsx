import { css } from '@emotion/css';
import React, { memo, type ReactNode, useRef } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Icon, type IconName, Spinner, useStyles2, useTheme2 } from '@grafana/ui';

import { answers } from '../agent/messages';
import type { AgentSession, ToolItem, ToolItemState } from '../agent/session';
import type { AssistantConfig } from '../chat/assistant';
import { revealHidden } from '../chat/plainText';
import type { ToolDisplay } from '../contracts';
import { AddressLink } from './AddressLink';
import { ApprovalCard } from './ApprovalCard';
import { CodeBlock } from './CodeBlock';
import { Disclosure } from './Disclosure';
import { Markdown } from './Markdown';
import { PanelSlot } from './PanelSlot';

interface Props {
  item: ToolItem;
  session: AgentSession;
  renderPanel: AssistantConfig['renderPanel'];
  defaultOpen?: boolean;
  onOpen?: (id: string) => void;
}

export const toolStates: Record<
  ToolItemState,
  { label: string; icon?: IconName; color?: 'success' | 'warning' | 'error' }
> = {
  preparing: { label: 'Preparing' },
  'awaiting-approval': { label: 'Needs your approval', icon: 'question-circle', color: 'warning' },
  running: { label: 'Running' },
  done: { label: 'Done', icon: 'check', color: 'success' },
  failed: { label: 'Failed', icon: 'exclamation-circle', color: 'error' },
  rejected: { label: 'Rejected', icon: 'times-circle' },
  cancelled: { label: 'Cancelled', icon: 'times-circle' },
  unknown: { label: 'Outcome unknown', icon: 'exclamation-triangle', color: 'warning' },
};

export const ToolCard = memo(function ToolCard({ item, session, renderPanel, defaultOpen, onOpen }: Props) {
  const theme = useTheme2();
  const styles = useStyles2(getStyles);
  const headerRef = useRef<HTMLButtonElement>(null);
  const { label, icon, color } = toolStates[item.state];
  const { args, preview, result } = item;
  const text = result?.text === answers.removedPanel ? 'Panel removed' : result?.text;
  const waiting = item.state === 'awaiting-approval';

  return (
    <div className={styles.card} role="group" aria-label={`Tool ${item.name}`}>
      <Disclosure
        defaultOpen={defaultOpen}
        onOpen={() => onOpen?.(item.id)}
        buttonRef={headerRef}
        summary={text?.slice(0, 200)}
        label={
          <>
            <span className={styles.name}>{item.name}</span>
            <span className={styles.state} style={{ color: color && theme.colors[color].text }}>
              {icon ? <Icon name={icon} size="sm" /> : <Spinner inline size="sm" />} {label}
            </span>
          </>
        }
      >
        {preview && !waiting && <ApprovalCard preview={preview} />}
        {args ? (
          <Section title="Arguments">
            <CodeBlock code={revealHidden(JSON.stringify(args, null, 2))} language="json" />
          </Section>
        ) : (
          item.state !== 'preparing' && <div>The model wrote arguments that are not valid.</div>
        )}
        {text !== undefined && (
          <Section title="Result">
            {isJson(text) ? <CodeBlock code={text} language="json" /> : <Markdown text={text} />}
          </Section>
        )}
      </Disclosure>
      {item.state === 'unknown' && (
        <div>The answer was lost. The change may or may not have happened. Check the target before you try again.</div>
      )}
      {waiting && preview && (
        <ApprovalCard
          preview={preview}
          onDecide={(decision) => {
            session.decide(item.id, decision);
            // the buttons go away, and the focus must not fall out of the panel
            headerRef.current?.focus();
          }}
        />
      )}
      {result?.display && <Display display={result.display} renderPanel={renderPanel} />}
    </div>
  );
});

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div>{title}</div>
      {children}
    </div>
  );
}

export function Display({
  display,
  renderPanel,
}: {
  display: ToolDisplay;
  renderPanel: AssistantConfig['renderPanel'];
}) {
  if (display.kind === 'link') {
    return (
      <div>
        <AddressLink address={display.path} text={display.title}>
          {display.title}
        </AddressLink>
      </div>
    );
  }
  return <PanelSlot display={display} renderPanel={renderPanel} />;
}

/** Tools often answer with JSON, which Markdown would garble. The text can be cut, so it may not parse. */
function isJson(text: string) {
  return /^\s*(?:\{\s*["}]|\[\s*[[{"\]])/.test(text);
}

const getStyles = (theme: GrafanaTheme2) => ({
  card: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    padding: theme.spacing(0.75, 1),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    fontSize: theme.typography.sm.fontSize,
  }),
  name: css({
    flex: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: theme.typography.fontFamilyMonospace,
    color: theme.colors.text.primary,
  }),
  state: css({ whiteSpace: 'nowrap' }),
});
