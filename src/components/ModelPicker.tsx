import { css, cx } from '@emotion/css';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Button, Combobox, Icon, IconButton, useStyles2 } from '@grafana/ui';

import type { ModelChoice } from '../agent/session';
import {
  asksForModel,
  choose,
  describeChoice,
  dismissReplaced,
  modelsForProvider,
  providerEntry,
  providerLabel,
  readAllModels,
  readProviders,
  shortProviderLabel,
  unconfirmedPick,
  useModelChoice,
  type ModelChoiceState,
} from '../chat/modelChoice';
import { canChat, modelName, sortModels } from '../config/modelNames';
import { ProviderIcon } from './ProviderIcon';
import { getScreenReaderOnlyStyle } from './screenReader';

interface Props {
  /** While a turn runs: the choice applies from the next turn. */
  disabled: boolean;
  /** Omit the provider in narrow rows when the model name identifies it. */
  compact?: boolean;
}

const normalizedName = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The provider and model of the next turn, as one small control in the row of the composer. It opens a list of the
 * models of every enabled provider. With one provider and one model there is nothing to pick, so it is only a label,
 * unless the provider does not offer its default model: then the user picks the model.
 */
export const ModelPicker = React.memo(function ModelPicker({ disabled, compact = false }: Props) {
  const styles = useStyles2(getStyles);
  const state = useModelChoice();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) {
      trigger.current?.focus();
    }
  }

  const { offer, problem, models, choice, replaced, replacedIncompatible } = state;

  useEffect(() => {
    void readProviders();
  }, []);

  useEffect(() => {
    if (compact && offer && offer.providers.length > 1) {
      readAllModels();
    }
  }, [compact, offer]);

  if (!offer || !choice) {
    return problem && !offer ? (
      <Button
        size="sm"
        variant="secondary"
        fill="text"
        icon="sync"
        title={
          unconfirmedPick()
            ? 'The model list could not be read. Reload it to use the model you picked.'
            : 'The model list could not be read. The default model answers.'
        }
        onClick={() => void readProviders()}
      >
        Reload models
      </Button>
    ) : (
      <span className={styles.muted}>{offer ? 'No provider enabled' : 'Loading models…'}</span>
    );
  }

  const known = modelsForProvider(models, choice.provider);
  const offered = known?.filter(canChat);
  // a provider that does not offer its default model answers only with a model that the user picks
  const mustPick = !choice.model && offer.providers.find(({ id }) => id === choice.provider)?.otherModels;
  // else the only model of a provider is the one that answers when none was picked
  const sole = !mustPick && offered?.length === 1 ? offered[0].id : undefined;
  const picked: ModelChoice = { ...choice, model: choice.model ?? sole };
  const pickedModel = offered?.find(({ id }) => id === picked.model);
  const canPick = offer.providers.some(({ ready, otherModels }) => ready || otherModels);
  const model = picked.model
    ? modelName(pickedModel ?? { id: picked.model })
    : asksForModel(state)
      ? 'choose a model'
      : offered === undefined
        ? 'default model'
        : 'no models';
  // the id of the model, which the name does not always show
  const title = `${providerLabel(choice.provider)} · ${picked.model ?? model}`;
  const provider = shortProviderLabel(choice.provider);
  const normalized = normalizedName(model);
  const showProvider =
    !compact ||
    (picked.model &&
      offer.providers.some(
        ({ id }) =>
          id !== choice.provider &&
          modelsForProvider(models, id)?.some(
            (candidate) => canChat(candidate) && normalizedName(modelName(candidate)) === normalized
          )
      ));
  const label = (
    <span className={styles.label} data-shared-model={compact && showProvider ? '' : undefined}>
      <ProviderIcon provider={choice.provider} className={styles.providerIcon} />
      {showProvider && (
        <>
          <span className={styles.provider}>{provider}</span>
          {/* a flex item drops plain spaces at its edges */}
          <span aria-hidden>{'\u00a0·\u00a0'}</span>
        </>
      )}
      <span className={styles.model}>{model}</span>
    </span>
  );
  const onlyChoice =
    offer.providers.length === 1 &&
    known !== undefined &&
    known.length <= 1 &&
    offered?.length === known.length &&
    !mustPick;

  return (
    <>
      {replaced && (
        <div role="status" className={styles.notice}>
          <span>
            {replacedIncompatible
              ? `${describeChoice(replaced)} can't work with the assistant.`
              : `${describeChoice(replaced)} is no longer offered.`}{' '}
            {choice.model || !replacedIncompatible
              ? `The chat now uses ${describeChoice(choice)}.`
              : canPick && 'Choose another model.'}
          </span>
          <IconButton name="times" size="sm" aria-label="Dismiss" onClick={dismissReplaced} />
        </div>
      )}
      {onlyChoice ? (
        <span className={cx(styles.muted, styles.fixed)} title={title}>
          <span className={styles.screenReaderOnly}>Model: {!showProvider && `${provider} · `}</span>
          {label}
        </span>
      ) : (
        <>
          <Button
            ref={trigger}
            aria-haspopup="listbox"
            aria-expanded={open}
            // A second click must reach this button before the search field closes on blur.
            onMouseDown={open ? (event) => event.preventDefault() : undefined}
            onClick={() => {
              if (open) {
                close(true);
              } else {
                reloadModels();
                setOpen(true);
              }
            }}
            className={styles.trigger}
            size="sm"
            variant="secondary"
            fill="text"
            icon="angle-up"
            iconPlacement="right"
            disabled={disabled}
            title={title}
            aria-label={`Model: ${provider} · ${model}`}
          >
            {label}
          </Button>
          {open && !disabled && <ModelSearch state={state} choice={picked} onClose={close} />}
        </>
      )}
    </>
  );
});

function reloadModels() {
  void readProviders().then(readAllModels);
}

interface SearchProps {
  state: ModelChoiceState;
  choice: ModelChoice;
  onClose: (returnFocus: boolean) => void;
}

function ModelSearch({ state: { offer, models, modelProblems, problem }, choice, onClose }: SearchProps) {
  const styles = useStyles2(getStyles);
  const input = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    // grafana sets the list's min-width to the field width. ignore the wider search labels.
    const listId = input.current?.getAttribute('aria-controls');
    if (listId) {
      document.getElementById(listId)?.style.setProperty('inline-size', '0px', 'important');
    }
  }, []);

  const groups = useMemo(
    () =>
      (offer?.providers ?? []).map(({ id, ready, otherModels }) => {
        const known = modelsForProvider(models, id);
        const listed = known?.filter(canChat) ?? [];
        // Keep the pick when its list failed to load or the provider returned only part of it.
        const pick = choice.provider === id ? choice.model : undefined;
        if (pick && !known?.some((model) => model.id === pick)) {
          listed.push({ id: pick });
        }
        const provider = providerLabel(id);
        const group = ready || otherModels ? provider : `${provider} (not ready)`;
        const rows = sortModels(listed).map((model) => {
          const name = modelName(model);
          return {
            value: `${encodeURIComponent(id)}:${encodeURIComponent(model.id)}`,
            // Grafana filters the label. The row shows the name and keeps the ID in the tooltip.
            label: `${provider} ${name} ${model.id}`,
            group,
            name,
            provider: id,
            model: model.id,
            active: model.id === pick,
          };
        });
        return { id, group, rows, loaded: known !== undefined };
      }),
    [offer, models, choice.provider, choice.model]
  );
  const sharedNames = useMemo(() => {
    const firstProvider = new Map<string, string>();
    const shared = new Set<string>();
    for (const { id, rows } of groups) {
      for (const row of rows) {
        const name = normalizedName(row.name);
        if (!firstProvider.has(name)) {
          firstProvider.set(name, id);
        } else if (firstProvider.get(name) !== id) {
          shared.add(name);
        }
      }
    }
    return shared;
  }, [groups]);
  const options = groups.flatMap(({ rows }) => rows);
  const byValue = new Map(options.map((row) => [row.value, row]));
  const failed = groups.filter(({ id }) => providerEntry(modelProblems, id));

  return (
    <div
      className={styles.panel}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          onClose(false);
        }
      }}
      onKeyDownCapture={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose(true);
        }
      }}
    >
      <Combobox
        autoFocus
        isOpen
        inputRef={input}
        aria-label="Search models"
        placeholder="Search models"
        options={options}
        renderOption={({ value }) => {
          const row = byValue.get(value);
          if (!row) {
            return null;
          }
          return (
            <span className={styles.item} title={row.model} aria-current={row.active || undefined}>
              <ProviderIcon provider={row.provider} />
              {row.name}
              {sharedNames.has(normalizedName(row.name)) && ` · ${shortProviderLabel(row.provider)}`}
              {row.active && <Icon name="check" />}
            </span>
          );
        }}
        onChange={(option) => {
          // a refresh can remove the highlighted option before enter.
          if (!option) {
            return;
          }
          const row = byValue.get(option.value);
          // Tab can move focus to Retry. Only a selection in the field changes the model.
          if (row && document.activeElement === input.current) {
            choose({ provider: row.provider, model: row.model });
            onClose(true);
          }
        }}
      />
      {groups.map(({ id, group, rows, loaded }) =>
        !providerEntry(modelProblems, id) && (!loaded || !rows.length) ? (
          <span key={id}>
            {group} · {loaded ? 'No models offered.' : 'Loading models…'}
          </span>
        ) : null
      )}
      {(problem || failed.length > 0) && (
        <div role="alert">
          {failed.length > 0
            ? `Could not load models for ${failed.map(({ group }) => group).join(', ')}.`
            : 'Could not load providers.'}{' '}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              input.current?.focus();
              reloadModels();
            }}
          >
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  muted: css({
    minWidth: 0,
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    whiteSpace: 'nowrap',
  }),
  fixed: css({ display: 'flex', overflow: 'hidden', padding: theme.spacing(0, 1) }),
  trigger: css({ maxWidth: '100%', minWidth: 0 }),
  label: css({ display: 'flex', alignItems: 'center', minWidth: 0 }),
  providerIcon: css({ flex: 'none', marginRight: theme.spacing(0.5) }),
  provider: css({ flexShrink: 0 }),
  model: css({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  screenReaderOnly: getScreenReaderOnlyStyle(),
  panel: css({
    position: 'absolute',
    zIndex: 2,
    bottom: '100%',
    left: theme.spacing(1),
    right: theme.spacing(1),
    fontSize: theme.typography.sm.fontSize,
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(0.5),
    maxWidth: `min(360px, calc(100vw - ${theme.spacing(4)}))`,
    padding: theme.spacing(0.5),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.elevated,
    boxShadow: theme.shadows.z3,
  }),
  item: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(0.5),
    overflowWrap: 'anywhere',
    whiteSpace: 'normal',
  }),
  // above the composer, like the list of suggestions
  notice: css({
    position: 'absolute',
    bottom: '100%',
    left: theme.spacing(2),
    right: theme.spacing(2),
    zIndex: 1,
    display: 'flex',
    alignItems: 'flex-start',
    gap: theme.spacing(1),
    padding: theme.spacing(0.5, 1),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.elevated,
    boxShadow: theme.shadows.z2,
    fontSize: theme.typography.sm.fontSize,
    span: { flex: 1 },
  }),
});
