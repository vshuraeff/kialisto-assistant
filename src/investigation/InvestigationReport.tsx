import { css } from '@emotion/css';
import React, { useId, useMemo } from 'react';
import type { GrafanaTheme2 } from '@grafana/data';
import { Button, Text, useStyles2 } from '@grafana/ui';

import type { AgentSession, SessionSnapshot } from '../agent/session';
import { canSend } from '../chat/assistant';
import { revealHidden } from '../chat/plainText';
import { captureView } from '../chat/viewContext';
import { Disclosure } from '../components/Disclosure';
import { useChat } from '../components/useChat';
import type { PanelDisplay } from '../contracts';
import { exportInvestigationMarkdown } from './markdown';
import { readInvestigation, type InvestigationEvidence } from './state';

interface Props {
  session: AgentSession;
  snapshot: SessionSnapshot;
  elements: Map<PanelDisplay, HTMLElement>;
}

export function InvestigationReport({ session, snapshot, elements }: Props) {
  const styles = useStyles2(getStyles);
  const exportNote = useId();
  const { config } = useChat();
  const report = useMemo(() => readInvestigation(snapshot.entries), [snapshot.entries]);
  const hypotheses = Array.from(report.hypotheses.values());
  if (snapshot.mode !== 'investigation' && !hypotheses.length && !report.statements.length) {
    return null;
  }
  const hasEntries = snapshot.entries.length > 0;
  const citations = (numbers: number[]) =>
    numbers.map((number) => {
      const source = report.evidence.get(number);
      return source ? (
        <CitedCall key={number} source={source} elements={elements} />
      ) : (
        <div key={number}>Source {number} · removed result</div>
      );
    });

  function continueInvestigation() {
    if (session.getSnapshot().phase === 'idle' && canSend(config)) {
      session.setMode('investigation');
      void session.send({ text: 'Continue the investigation.', mentions: [], view: captureView() });
    }
  }

  return (
    <section className={styles.report} aria-label="Investigation report">
      <Text element="h2" variant="h5">
        Investigation report
      </Text>
      {hasEntries && <Text color="secondary">{report.complete ? 'Complete' : 'Incomplete'}</Text>}
      {hypotheses.length > 0 && (
        <>
          <Text element="h3" variant="h6">
            Hypotheses
          </Text>
          <ul className={styles.list}>
            {hypotheses.map((hypothesis) => (
              <li key={hypothesis.entryId}>
                <span>
                  <strong>Hypothesis {hypothesis.number}</strong> {revealHidden(hypothesis.text)}
                </span>
                <div className={styles.actions}>
                  <Text color="secondary">{hypothesis.status}</Text>
                  {session.decideHypothesis && (
                    <Button
                      size="sm"
                      variant="secondary"
                      fill="text"
                      aria-label={`${hypothesis.status === 'rejected' ? 'Reopen' : 'Reject'} hypothesis ${hypothesis.number}`}
                      onClick={() =>
                        session.decideHypothesis?.(
                          hypothesis.entryId,
                          hypothesis.status === 'rejected' ? 'reopened' : 'rejected'
                        )
                      }
                    >
                      {hypothesis.status === 'rejected' ? 'Reopen' : 'Reject'}
                    </Button>
                  )}
                </div>
                {hypothesis.observations.length > 0 && (
                  <Disclosure label={`Evidence (${hypothesis.observations.length})`}>
                    {hypothesis.observations.map((observation, i) => (
                      <div key={i} className={styles.observation}>
                        <strong>{observation.relation === 'supports' ? 'Supports' : 'Refutes'}</strong>{' '}
                        {revealHidden(observation.text)}
                        {citations(observation.sources)}
                      </div>
                    ))}
                  </Disclosure>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {report.statements.length > 0 && (
        <>
          <Text element="h3" variant="h6">
            Findings
          </Text>
          <ul className={styles.list}>
            {report.statements.map((statement, i) => (
              <li key={i}>
                {revealHidden(statement.text)}
                {citations(statement.sources)}
              </li>
            ))}
          </ul>
        </>
      )}
      {hypotheses.length === 0 && report.statements.length === 0 && (
        <Text color="secondary">No hypotheses or findings recorded yet.</Text>
      )}
      {hasEntries && (
        <div className={styles.actions}>
          {!report.complete && (
            <Button size="sm" disabled={snapshot.phase !== 'idle' || !canSend(config)} onClick={continueInvestigation}>
              Continue investigation
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            aria-describedby={exportNote}
            onClick={() =>
              downloadReport(
                exportInvestigationMarkdown({
                  complete: report.complete,
                  hypotheses,
                  statements: report.statements,
                  removedEvidence: report.removedEvidence,
                })
              )
            }
          >
            Download Markdown
          </Button>
          <Text id={exportNote} color="secondary">
            The file can include service and host names mentioned in the findings.
          </Text>
        </div>
      )}
    </section>
  );
}

function CitedCall({ source, elements }: { source: InvestigationEvidence; elements: Props['elements'] }) {
  const styles = useStyles2(getStyles);
  const panel = source.display?.kind === 'panel' ? source.display : undefined;
  return (
    <Disclosure label={`Source ${source.number} · ${revealHidden(source.tool)}`}>
      <dl className={styles.source}>
        <dt>Arguments</dt>
        <dd>
          <pre>{revealHidden(source.args)}</pre>
        </dd>
        <dt>Recorded result</dt>
        <dd>
          <pre>{revealHidden(source.text)}</pre>
        </dd>
      </dl>
      {panel && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            const element = elements.get(panel);
            element?.scrollIntoView({ block: 'nearest' });
            element?.focus({ preventScroll: true });
          }}
        >
          Show panel
        </Button>
      )}
    </Disclosure>
  );
}

function downloadReport(markdown: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  link.download = 'investigation.md';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 0);
}

const getStyles = (theme: GrafanaTheme2) => ({
  report: css({
    display: 'grid',
    // an automatic column would be as wide as the widest line
    gridTemplateColumns: 'minmax(0, 1fr)',
    flexShrink: 0,
    gap: theme.spacing(1),
    overflowWrap: 'anywhere',
    borderBottom: `1px solid ${theme.colors.border.weak}`,
    paddingBottom: theme.spacing(2),
  }),
  list: css({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: theme.spacing(1),
    margin: 0,
    paddingInlineStart: theme.spacing(2),
  }),
  actions: css({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: theme.spacing(1) }),
  observation: css({ marginBlockStart: theme.spacing(0.5) }),
  source: css({
    marginBlock: theme.spacing(0.5),
    dd: { marginInlineStart: 0 },
    pre: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '16rem', overflowY: 'auto' },
  }),
});
