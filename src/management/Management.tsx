import { css } from '@emotion/css';
import React, { useEffect, useRef, useState } from 'react';
import { type GrafanaTheme2, locationUtil, OrgRole } from '@grafana/data';
import { config as grafana } from '@grafana/runtime';
import { Button, ConfirmModal, LinkButton, RadioButtonGroup, Stack, Text, useStyles2 } from '@grafana/ui';

import { canSend, isChecking } from '../chat/assistant';
import { useChat } from '../components/useChat';
import { PLUGIN_ID } from '../constants';
import { McpServerEditor } from './McpServerEditor';
import { RecordEditors } from './RecordEditors';
import { EditorStateContext, type EditorState } from './useEditorDraft';

type Area = 'rules' | 'skills' | 'quickstarts' | 'mcp';

const areas: Array<{ label: string; value: Area }> = [
  { label: 'Replies', value: 'rules' },
  { label: 'Commands', value: 'skills' },
  { label: 'Starters', value: 'quickstarts' },
  { label: 'Extra services', value: 'mcp' },
];

const getStyles = (theme: GrafanaTheme2) => ({
  scroll: css({ flex: 1, minHeight: 0, overflowY: 'auto' }),
  content: css({ maxWidth: 800, margin: '0 auto', padding: theme.spacing(2) }),
  builtIn: css({
    background: theme.colors.background.secondary,
    borderRadius: theme.shape.radius.default,
    padding: theme.spacing(1.5, 2),
    ul: {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 270px), 1fr))',
      gap: theme.spacing(0.5, 3),
      margin: theme.spacing(1, 0),
      paddingLeft: theme.spacing(2),
      fontSize: theme.typography.sm.fontSize,
    },
  }),
  tabs: css({ flexWrap: 'wrap' }),
});

function ModelStatus() {
  const { config } = useChat();
  if (canSend(config)) {
    return <Text>You can start chatting without changing anything here.</Text>;
  }
  if (isChecking(config)) {
    return <span role="status">Checking the model…</span>;
  }
  if (config.readiness?.waitsForPick) {
    return <Text>Go back to the workspace and choose a model to start chatting.</Text>;
  }
  const problem = config.readiness?.problem;
  if (problem?.of !== 'model') {
    return <Text>Go back to the workspace to retry the model check.</Text>;
  }
  const missing = problem.error.code === 'not_configured';
  const user = grafana.bootData.user;
  if (!user.isSignedIn || user.orgRole !== OrgRole.Admin) {
    return (
      <Text>
        {missing ? 'Ask your Grafana admin to connect a model.' : 'Ask your Grafana admin to check the model settings.'}
      </Text>
    );
  }
  return (
    <Stack alignItems="center" wrap="wrap">
      <Text>{missing ? 'Chat needs a model.' : 'The selected model is unavailable.'}</Text>
      <LinkButton size="sm" href={locationUtil.assureBaseUrl(`/plugins/${PLUGIN_ID}?page=model`)}>
        {missing ? 'Connect a model' : 'Check model settings'}
      </LinkButton>
    </Stack>
  );
}

export default function Management({ onClose }: { onClose: () => void }) {
  const styles = useStyles2(getStyles);
  const heading = useRef<HTMLHeadingElement>(null);
  const [area, setArea] = useState<Area>('rules');
  const [editorState, setEditorState] = useState<EditorState>('idle');
  const [pending, setPending] = useState<Area | 'close'>();

  useEffect(() => heading.current?.focus(), []);

  function go(next: Area | 'close') {
    setPending(undefined);
    if (next === 'close') {
      onClose();
    } else {
      setArea(next);
    }
  }

  function request(next: Area | 'close') {
    if (next === area || editorState === 'busy') {
      return;
    }
    if (editorState === 'dirty') {
      setPending(next);
    } else {
      go(next);
    }
  }

  return (
    <section className={styles.scroll} aria-label="Assistant management">
      <div className={styles.content}>
        <Stack direction="column" gap={2}>
          <Stack alignItems="center" justifyContent="space-between" gap={1} wrap="wrap">
            <h2 ref={heading} tabIndex={-1}>
              Manage assistant
            </h2>
            <Button
              size="sm"
              variant="secondary"
              icon="arrow-left"
              disabled={editorState === 'busy'}
              onClick={() => request('close')}
            >
              Back to workspace
            </Button>
          </Stack>
          <Stack direction="column" gap={0.5}>
            <Text color="secondary">Optional ways to customize replies, reuse messages or connect other services.</Text>
            <ModelStatus />
          </Stack>
          <div className={styles.builtIn}>
            <Text element="h3" variant="h6">
              Built into the assistant
            </Text>
            <ul>
              <li>Query metrics, logs, traces and SQL data</li>
              <li>Find, open and edit dashboards</li>
              <li>Check alerts and manage silences</li>
              <li>Investigate problems and open Explore</li>
            </ul>
            <Text color="secondary" variant="bodySmall">
              Your Grafana permissions apply.
            </Text>
          </div>
          <RadioButtonGroup
            size="sm"
            aria-label="What to customize"
            options={areas}
            value={area}
            disabled={editorState === 'busy'}
            className={styles.tabs}
            onChange={request}
          />
          <EditorStateContext.Provider value={setEditorState}>
            {area === 'mcp' ? <McpServerEditor /> : <RecordEditors key={area} kind={area} />}
          </EditorStateContext.Provider>
        </Stack>
      </div>
      {pending && (
        <ConfirmModal
          isOpen
          title="Discard unsaved changes?"
          body="Your changes to this record will be lost."
          confirmText="Discard changes"
          confirmVariant="destructive"
          onConfirm={() => go(pending)}
          onDismiss={() => setPending(undefined)}
        />
      )}
    </section>
  );
}
