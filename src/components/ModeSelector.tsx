import { css } from '@emotion/css';
import React from 'react';
import { Button, Dropdown, Menu, useStyles2 } from '@grafana/ui';

import { ASSISTANT_MODES, type AssistantMode } from '../contracts';

const MODES: Record<AssistantMode, { label: string; description: string }> = {
  chat: { label: 'Chat', description: 'Answers questions' },
  dashboard: { label: 'Dashboard', description: 'Explains and builds dashboards' },
  investigation: { label: 'Investigation', description: 'Looks for the cause of a problem' },
  learn: { label: 'Learn', description: 'Explains how things work' },
};

interface Props {
  mode: AssistantMode;
  disabled: boolean;
  onChange: (mode: AssistantMode) => void;
}

export function ModeSelector({ mode, disabled, onChange }: Props) {
  const styles = useStyles2(getStyles);
  const menu = (
    <Menu ariaLabel="Mode">
      {ASSISTANT_MODES.map((option) => (
        <Menu.Item
          key={option}
          role="menuitemradio"
          ariaChecked={option === mode}
          active={option === mode}
          label={MODES[option].label}
          description={MODES[option].description}
          onClick={() => onChange(option)}
        />
      ))}
    </Menu>
  );
  return (
    <Dropdown overlay={menu} placement="top-start">
      <Button
        size="sm"
        variant="secondary"
        fill="text"
        icon="angle-up"
        iconPlacement="right"
        className={styles.trigger}
        disabled={disabled}
        // the label can be cut in a narrow panel
        title={`Mode: ${MODES[mode].label}. ${MODES[mode].description}`}
        aria-label={`Mode: ${MODES[mode].label}`}
      >
        <span className={styles.label}>{MODES[mode].label}</span>
      </Button>
    </Dropdown>
  );
}

const getStyles = () => ({
  trigger: css({ maxWidth: '100%', minWidth: 0 }),
  label: css({ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
});
