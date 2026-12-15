import React from 'react';
import { getBackendSrv } from '@grafana/runtime';

import { createOpenSession } from '../agent';
import { postChat } from '../agent/chatTransport';
import { RequestFailure } from '../agent/modelRequest';
import type { AgentSession, OpenSession } from '../agent/session';
import { configureAssistant, getChat, subscribeChat, type Readiness } from '../chat/assistant';
import { answer, backendStorage, requestOptions } from '../chat/backendStorage';
import {
  chosenContext,
  chosenContextTokens,
  chosenProvider,
  currentChoice,
  getModelChoice,
  isChoicePending,
  isPickOffered,
  learnContextLimit,
  modelContext,
  providerEntry,
  readModels,
  readProviders,
  subscribeModelChoice,
  refreshSettings,
  UNCONFIRMED_PICK,
  unconfirmedPick,
} from '../chat/modelChoice';
import { toProblem } from '../chat/recorder';
import { LivePanel } from '../components/LivePanel';
import { PLUGIN_ID } from '../constants';
import { parseStatus, type ErrorBody, type PanelDisplay, type Provider, type Status } from '../contracts';
import { createInvestigation } from '../investigation/source';
import { defaultGrafanaClient } from '../tools/query';
import { createGroundedQuestions } from './groundedQuestions';
import { BACKEND_LIMIT_MS, inTime, TURN_WAIT_MS } from './inTime';
import { createMentionSearch } from './mentions';
import { createRegistry, type RegisteredSource, type SourceView } from './registry';
import { sessionOffer } from './sessionOffer';
import { SOURCES } from './sources';

const STATUS = `/api/plugins/${PLUGIN_ID}/resources/v1/status`;

let started = false;
/** The chat has one configuration, so a new connection takes the changes of the model choice from the one before. */
let stopPrevious: (() => void) | undefined;

/** Called when the chat appears. Only the first call does something. */
export function startAssistant() {
  if (!started) {
    started = true;
    connectAssistant(SOURCES);
  }
}

/** Gives the chat the agent loop, the history, the state of the model and everything of the sources. */
export function connectAssistant(sources: RegisteredSource[]) {
  /** The last one that could be read. */
  let status: Status | undefined;
  /** Why the latest attempt to read it failed. */
  let unreadable: ErrorBody | undefined;
  /** Why Grafana refused the user, until a status is read again. A later failure of another kind gives no access back. */
  let refusal: ErrorBody | undefined;
  let reads = 0;
  /** Number of the newest read that ended, because an older one can end later. */
  let usedRead = 0;
  /** The same among the reads that tell whether the user has access: those with a status or a refusal. */
  let usedAnswer = 0;
  let published = '';
  const views = new WeakMap<AgentSession, SourceView>();
  let shownSession: AgentSession | undefined;

  /** Of the model that the user picked, when it is known, or else of the default one that the status describes. */
  const contextTokens = () => chosenContextTokens() ?? (status && modelContext(status.model).tokens) ?? Infinity;
  const registry = createRegistry(sources, publishSources);

  const openSession: OpenSession = (initial) => {
    const view = registry.openView();
    const investigation = createInvestigation(() => session.getSnapshot());
    const session: AgentSession = createOpenSession({
      async *chat(request, signal, fixedPromptTokens, usage) {
        for await (const event of postChat(request, signal, fixedPromptTokens, usage)) {
          if (event.type === 'error' && event.error.contextTokens) {
            learnContextLimit(request, event.error.contextTokens, fixedPromptTokens);
          }
          if (
            event.type === 'error' &&
            (event.error.code === 'model_not_allowed' || event.error.code === 'model_incompatible')
          ) {
            void readProviders();
          }
          yield event;
        }
      },
      async prepare(signal) {
        const requested = currentChoice();
        // the turn goes to the provider that the user picked, so it waits for the stored pick, which is read once, or
        // again after a failure
        const choosing = isChoicePending() || unconfirmedPick() ? readProviders() : undefined;
        // a late answer is no reason to stop the turn: it goes on with the last status
        await inTime(Promise.all([view.refresh(signal), readStatus()]), TURN_WAIT_MS).catch(() => undefined);
        await choosing;
        if (refusal) {
          throw new RequestFailure(refusal);
        }
        const unconfirmed = unconfirmedPick();
        if (unconfirmed) {
          throw new RequestFailure({ code: unconfirmed.code, message: UNCONFIRMED_PICK });
        }
        if (currentChoice()?.provider === 'openai') {
          // a slow card must not prevent a turn with the last known limits.
          await inTime(readModels('openai'), TURN_WAIT_MS).catch(() => undefined);
        }
        const selected = currentChoice();
        if (
          requested?.provider === 'openai' &&
          (selected?.provider !== requested.provider || selected.model !== requested.model)
        ) {
          throw new RequestFailure({
            code: 'model_not_allowed',
            message: 'The selected model changed before the request was sent. Check the model and try again.',
          });
        }
      },
      ...sessionOffer(view, investigation, contextTokens),
      limits: () => {
        const selected = chosenContext();
        return { contextTokens: selected?.tokens ?? contextTokens(), maxInputTokens: selected?.maxInputTokens };
      },
      choice: currentChoice,
      groundedQuestions,
    })(initial);
    views.set(session, view);
    return session;
  };

  async function readStatus() {
    const read = ++reads;
    let next: Status | undefined;
    let problem: ErrorBody | undefined;
    try {
      const request = getBackendSrv().get<unknown>(STATUS, undefined, undefined, requestOptions());
      next = await answer(inTime(request, BACKEND_LIMIT_MS), parseStatus);
    } catch (error) {
      problem = toProblem(error);
    }
    let changed = false;
    if ((next || isRefused(problem)) && read > usedAnswer) {
      usedAnswer = read;
      changed = !!next && !!status && next.settingsUpdated !== status.settingsUpdated;
      status = next ?? status;
      refusal = problem;
    }
    if (read > usedRead) {
      usedRead = read;
      unreadable = problem;
    }
    if (changed) {
      await refreshSettings();
    }
    publish();
  }

  /** The part of an offer that the chat itself shows. What is missing can differ between two conversations. */
  function collectShown() {
    const { session } = getChat();
    const view = (session && views.get(session)) ?? registry;
    const { commands, quickstarts, problems } = view.collect(contextTokens());
    return { commands: commands.length > 0 ? commands : undefined, quickstarts, problems };
  }

  function publishSources() {
    if (JSON.stringify(collectShown()) !== published) {
      publish();
    }
  }

  function publish() {
    const shown = collectShown();
    published = JSON.stringify(shown);
    configureAssistant({
      // the size of the context is known from the first status on, and an open conversation stays whatever comes later
      openSession: status && openSession,
      statusContext: status && modelContext(status.model),
      storage: backendStorage,
      usageNote: status?.usageGap?.note,
      historyProblem: refusal ?? (status && problemOf(status.storage)),
      readiness: readinessOf(status, refusal ?? unreadable, {
        picked: chosenProvider(),
        offered: isPickOffered(),
        choosing: isChoicePending(),
        unconfirmed: unconfirmedPick(),
        unlisted: unlistedModels(),
      }),
      checkAgain,
      ...shown,
      searchMentions,
      renderPanel,
    });
  }

  /** The provider that the user picked can have recovered while the default one stays as it was, or the other way. */
  async function checkAgain() {
    await Promise.all([readStatus(), readProviders()]);
    publish();
  }

  publish();
  registry.subscribe();
  // the readiness and the size of the context follow the pick, once the status is known
  stopPrevious?.();
  stopPrevious = subscribeModelChoice(() => {
    if (status) {
      publish();
    }
  });
  subscribeChat(() => {
    const { session } = getChat();
    if (session && session !== shownSession && views.has(session)) {
      shownSession = session;
      publishSources();
    }
  });
  void registry.refresh(new AbortController().signal);
  void readStatus();
  void readProviders();
}

const renderPanel = (display: PanelDisplay) => <LivePanel display={display} />;
const searchMentions = createMentionSearch(defaultGrafanaClient);
const groundedQuestions = createGroundedQuestions(defaultGrafanaClient);

/** What is known of the pick of the user. */
interface PickState {
  /** The provider that the user picked, as GET /v1/providers describes it. */
  picked?: Provider;
  /** The pick names a model that its provider offers. */
  offered: boolean;
  /** The stored pick is still read. */
  choosing: boolean;
  /** Why the providers could not be read while a stored pick waits for them. */
  unconfirmed?: ErrorBody;
  /** Why the providers, or the models of the chosen one, could not be read. */
  unlisted?: ErrorBody;
}

/**
 * The status describes the default provider. The provider that the user picked counts instead, once it is known. Until
 * the stored pick is known, nothing can be sent, because the turn would go to the default provider. A provider that does
 * not offer its default model can still answer with a model of its list that the user picked. One without a default
 * waits for that pick, which the composer asks for, so it is no problem of the model. Without the list of providers or
 * of its models there is nothing to pick from, and that is the problem.
 */
function readinessOf(
  status: Status | undefined,
  unreadable: ErrorBody | undefined,
  { picked, offered, choosing, unconfirmed, unlisted }: PickState
): Readiness {
  if (unconfirmed && status && !isRefused(unreadable)) {
    return { canSend: false, problem: { of: 'choice', error: unconfirmed } };
  }
  const usable = picked && picked.otherModels && offered ? { ...picked, ready: true, problem: undefined } : picked;
  const model = status && (usable ?? status.model);
  if (unreadable) {
    // after a failure that is no refusal the last status is the best guess
    const canSend = !choosing && !isRefused(unreadable) && (model?.ready ?? false);
    return { canSend, problem: { of: 'status', error: unreadable } };
  }
  const waitsForPick = model?.otherModels === true && !model.defaultModel && !model.ready;
  if (waitsForPick && unlisted) {
    return { canSend: false, problem: { of: 'choice', error: unlisted } };
  }
  const error = model && (!waitsForPick || model.problem?.code === 'model_incompatible') ? problemOf(model) : undefined;
  return {
    canSend: !choosing && (model?.ready ?? false),
    problem: error && { of: 'model', error },
    // while the stored pick is read, the check still runs
    ...(waitsForPick && !choosing && { waitsForPick: true }),
  };
}

/** Why the providers, or the models of the chosen one, could not be read: there is then nothing to pick from. */
function unlistedModels(): ErrorBody | undefined {
  const { offer, problem, choice, modelProblems } = getModelChoice();
  return offer ? choice && providerEntry(modelProblems, choice.provider) : problem;
}

/** True when the user has no access now. */
function isRefused(error: ErrorBody | undefined) {
  return error?.code === 'identity_missing' || error?.code === 'forbidden';
}

function problemOf({ ready, problem }: Status['storage']): ErrorBody | undefined {
  return ready ? undefined : (problem ?? { code: 'internal', message: 'The plugin backend gave no reason.' });
}
