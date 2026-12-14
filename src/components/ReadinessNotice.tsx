import { css } from '@emotion/css';
import React, { useEffect, useRef, useState } from 'react';
import { type GrafanaTheme2, locationUtil, OrgRole } from '@grafana/data';
import { config as grafana } from '@grafana/runtime';
import { Banner, Button, LinkButton, Spinner, useStyles2 } from '@grafana/ui';

import { isChecking } from '../chat/assistant';
import { SETTINGS_PATH } from './workspace';
import type { ErrorBody, ErrorCode } from '../contracts';
import { useChat } from './useChat';

/** Says why the model cannot be used, what to do about it, and that the first check still runs. */
export function ReadinessNotice() {
  const styles = useStyles2(getStyles);
  const { config } = useChat();
  const [checking, setChecking] = useState(false);
  const regionRef = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  const problem = config.readiness?.problem;
  const incompatible = problem?.of === 'model' && problem.error.code === 'model_incompatible';
  const canPick = config.readiness?.waitsForPick === true;

  useEffect(() => {
    // the button goes away with the problem, and the focus must not fall out of the panel
    if (!problem && asked.current && document.activeElement === document.body) {
      regionRef.current?.focus();
    }
    asked.current = false;
  }, [problem]);

  const check = async () => {
    asked.current = true;
    setChecking(true);
    await config.checkAgain?.();
    setChecking(false);
  };

  return (
    <div ref={regionRef} className={styles.region} tabIndex={-1}>
      {isChecking(config) && (
        <div role="status" className={styles.checking}>
          <Spinner inline size="sm" /> Checking the model
        </div>
      )}
      {problem && (
        <div className={styles.problem}>
          <Banner
            variant="warning"
            title={
              problem.of === 'status'
                ? unreadable(problem.error).title
                : problem.of === 'choice'
                  ? 'The model list could not be loaded'
                  : incompatible
                    ? canPick
                      ? 'Choose a model for the assistant'
                      : 'No compatible models'
                    : titleOf(problem.error.code)
            }
            loading={checking}
            action={
              <Button size="sm" variant="secondary" onClick={check}>
                Check again
              </Button>
            }
          >
            {problem.of === 'status' ? (
              unreadable(problem.error).text
            ) : problem.of === 'choice' ? (
              'Reload the models or try again later.'
            ) : incompatible && (canPick || !isOrgAdmin()) ? (
              problem.error.message
            ) : isOrgAdmin() ? (
              <>
                {problem.error.message}{' '}
                <LinkButton size="sm" variant="secondary" href={locationUtil.assureBaseUrl(SETTINGS_PATH)}>
                  Open the model settings
                </LinkButton>
              </>
            ) : problem.error.code === 'not_configured' ? (
              'Ask your Grafana admin to connect a model'
            ) : (
              'Ask an administrator of your organization to check the model settings of this plugin.'
            )}
          </Banner>
        </div>
      )}
    </div>
  );
}

function isOrgAdmin() {
  return grafana.bootData.user.orgRole === OrgRole.Admin;
}

/** Why the state could not be read. */
function unreadable({ code, message }: ErrorBody) {
  switch (code) {
    case 'identity_missing':
      return { title: 'Grafana does not know who you are', text: 'Sign in again, then check again.' };
    case 'forbidden':
      return {
        title: 'You have no access to the assistant',
        text: 'Ask an administrator of your organization for access to this plugin.',
      };
    default:
      return { title: 'The state of the assistant is unknown', text: `It could not be read: ${message}` };
  }
}

function titleOf(code: ErrorCode) {
  switch (code) {
    case 'not_configured':
      return 'The model is not set up';
    case 'model_not_allowed':
      return 'The model server does not offer the chosen model';
    case 'destination_denied':
      return 'The plugin is not allowed to contact the model server';
    case 'upstream_unreachable':
      return 'The model server cannot be reached';
    case 'upstream_timeout':
      return 'The model server does not answer in time';
    case 'upstream_auth_failed':
      return 'The model server does not accept the API key';
    default:
      return 'The model server does not work correctly';
  }
}

const getStyles = (theme: GrafanaTheme2) => ({
  region: css({ flexShrink: 0, '&:focus': { outline: 'none' } }),
  problem: css({ padding: theme.spacing(1) }),
  checking: css({
    padding: theme.spacing(2),
    color: theme.colors.text.secondary,
    textAlign: 'center',
  }),
});
