import type { ReactNode } from 'react';

import type { AgentSession, Mention, OpenSession } from '../agent/session';
import { OTHER_USER, viewer } from '../assistant/viewer';
import type { Conversation, ConversationSummary, ErrorBody, PanelDisplay, Quickstart } from '../contracts';
import { type ConversationStorage, createRecorder, type Recorder, removeRecord, toProblem } from './recorder';
import { captureView } from './viewContext';

export interface SlashCommand {
  /** Typed after the slash, so it has no spaces. */
  name: string;
  description: string;
  /** Takes the place of the typed command in the text field. The user can complete it before sending. */
  prompt: string;
}

/** What other parts of the plugin give to the chat. Each part can be missing. */
export interface AssistantConfig {
  statusContext?: { tokens: number; source: string };
  /** Absent until the context size of the model is known. */
  openSession?: OpenSession;
  /** Absent when nothing checks the model. It then counts as ready. */
  readiness?: Readiness;
  /** Reads the readiness again. */
  checkAgain?: () => Promise<void>;
  /** Sentences about parts of the assistant that do not work, while the chat itself does. */
  problems?: string[];
  storage?: ConversationStorage;
  /** Why there is no history, when that is known before the first save: the storage problem of GET /v1/status. */
  historyProblem?: ErrorBody;
  usageNote?: string;
  /** Objects whose name matches what the user typed after @. An empty query asks for a useful start. */
  searchMentions?: (query: string, signal: AbortSignal) => Promise<Mention[]>;
  commands?: SlashCommand[];
  quickstarts?: Quickstart[];
  renderPanel?: (display: PanelDisplay) => ReactNode;
}

/**
 * Whether the model can answer, as far as that is known. Without `canSend`, a problem and `waitsForPick`, the check
 * still runs.
 */
export interface Readiness {
  canSend: boolean;
  /** What is wrong with the model, why its state could not be read, or why the stored pick of the user is unknown. */
  problem?: { of: 'model' | 'status' | 'choice'; error: ErrorBody };
  /** The provider answers only with a model that the user picks, and the composer asks for it. Nothing is wrong. */
  waitsForPick?: true;
}

export interface Draft {
  text: string;
  mentions: Mention[];
}

export interface ChatState {
  config: AssistantConfig;
  /** Absent until a session factory is configured. */
  session?: AgentSession;
  /** Belongs to the open conversation and to no other one. */
  conversationKey: number;
  /** Id of its record. Absent until it is stored. */
  conversationId?: string;
  archiveTarget?: DeleteTarget;
  /** Changes when a record was saved or deleted, so a list of them is out of date. */
  historyRevision: number;
  deletion?: { ids: readonly string[]; undoable: boolean };
  deletionError?: string;
  /** Of the open conversation. Lives here and not in the text field, so it survives closing the panel. */
  draft: Draft;
  /** Why the open conversation is not saved. */
  historyProblem?: ErrorBody;
  usageNote?: string;
  /** Conversations that the user left and that could not be stored. */
  unsaved: UnsavedConversation[];
}

export interface UnsavedConversation {
  key: number;
  title: string;
  problem?: ErrorBody;
}

/** A conversation that lives on this page. */
interface LiveConversation {
  key: number;
  session: AgentSession;
  recorder: Recorder;
  draft: Draft;
}

const EMPTY_DRAFT: Draft = { text: '', mentions: [] };

/** In place of a record id, for the conversation without messages. */
const NEW = '';

// one state for the whole page, because the panel and the workspace page are separate react roots
let state: ChatState = { config: {}, conversationKey: 0, historyRevision: 0, draft: EMPTY_DRAFT, unsaved: [] };
type ChatListener = (switched: boolean) => void;
const listeners = new Set<ChatListener>();
let open: LiveConversation | undefined;
/** The open conversation, and those that the user left before everything of them was stored. */
const live = new Set<LiveConversation>();
/** Of conversations that are not live, by record id. */
const drafts = new Map<string, Draft>();
let latestKey = 0;
/** The latest request to open a conversation. Another object in here means that it was overtaken. */
let opening: { id: string } | undefined;
/** Deletions on their way, by record id. */
const deletions = new Map<string, Promise<void>>();
type DeleteTarget = Pick<ConversationSummary, 'id' | 'version'>;
type Deletion = DeleteTarget & { mode?: 'permanent' };
export const DELETE_UNDO_MS = 5000;
let queuedDeletion:
  | {
      timer: ReturnType<typeof setTimeout>;
      storage: (config?: AssistantConfig) => ConversationStorage | undefined;
    }
  | undefined;

export function getChat() {
  return state;
}

export function subscribeChat(listener: ChatListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Publishes the state of the live conversations, together with the change. */
function update(
  change: Partial<Pick<ChatState, 'config' | 'historyRevision' | 'deletion' | 'deletionError'>> = {},
  switched = false
) {
  releaseStored();
  const config = change.config ?? state.config;
  state = {
    ...state,
    ...change,
    session: open?.session,
    conversationKey: open?.key ?? 0,
    conversationId: open?.recorder.recordId(),
    archiveTarget: open?.recorder.archiveTarget(),
    draft: open?.draft ?? EMPTY_DRAFT,
    usageNote: config.usageNote,
    historyProblem: config.historyProblem ?? open?.recorder.problem(),
    unsaved: [...live]
      .filter((conversation) => conversation !== open && conversation.recorder.status() === 'unsaved')
      .map(({ key, recorder }) => ({ key, title: recorder.title(), problem: recorder.problem() })),
  };
  listeners.forEach((listener) => listener(switched));
}

/** Where the configuration lets conversations go. Undefined while history is off. */
export function historyStorage({ storage, historyProblem }: AssistantConfig) {
  return historyProblem ? undefined : storage;
}

export function canSend({ readiness }: AssistantConfig) {
  return readiness?.canSend ?? true;
}

/** True until the first answer about the model and the storage. Nothing is known about both before. */
export function isChecking({ readiness }: AssistantConfig) {
  return readiness !== undefined && !readiness.canSend && !readiness.problem && !readiness.waitsForPick;
}

const getStorage = () => historyStorage(state.config);

/** Replaces the configuration. An open conversation stays open. */
export function configureAssistant(config: AssistantConfig) {
  if (!config.historyProblem) {
    live.forEach(({ recorder }) => recorder.forgetUnknownUser());
  }
  if (queuedDeletion && !queuedDeletion.storage(config)) {
    clearTimeout(queuedDeletion.timer);
    queuedDeletion = undefined;
    update({ config, deletion: undefined, deletionError: undefined });
  } else {
    update({ config });
  }
  if (!open) {
    startConversation();
  }
}

export function startConversation() {
  opening = undefined;
  activate();
}

/**
 * Resolves to true when the conversation is on screen, and to false when something overtook the request. Rejects when
 * the record cannot be loaded. The conversation on screen stays in both cases.
 */
export async function openConversation(id: string, signal?: AbortSignal): Promise<boolean> {
  if (deletions.has(id)) {
    return false;
  }
  const request = { id };
  opening = request;
  const known = findLive(id);
  if (known) {
    show(known);
    return true;
  }
  const storage = getStorage();
  if (!storage) {
    return false;
  }
  if (!state.config.openSession) {
    throw { code: 'internal', message: 'The assistant is not ready yet.' } satisfies ErrorBody;
  }
  const wasBusy = isBusy();
  let record: Conversation;
  try {
    record = await storage.load(id);
  } catch (error) {
    if (opening !== request) {
      return false;
    }
    throw error;
  }
  // a turn that started during the loading would be stopped without a question
  if (signal?.aborted || opening !== request || storage !== getStorage() || (!wasBusy && isBusy())) {
    return false;
  }
  return activate(record);
}

/** Removing the open conversation starts a new one. */
export function deleteConversation(target: Deletion, storageForDeletion?: () => ConversationStorage | undefined) {
  const { id } = target;
  if (opening?.id === id) {
    opening = undefined;
  }
  const deletion =
    deletions.get(id) ?? removeConversation(target, storageForDeletion).finally(() => deletions.delete(id));
  deletions.set(id, deletion);
  return deletion;
}

async function removeConversation(
  { id, version, mode }: Deletion,
  storageForDeletion?: () => ConversationStorage | undefined
) {
  const known = findLive(id);
  try {
    await (known
      ? known.recorder.remove(storageForDeletion, mode === 'permanent' ? version : undefined)
      : removeRecord((storageForDeletion ?? getStorage)(), id, version, mode));
  } catch (error) {
    update();
    throw error;
  }
  if (storageForDeletion && !storageForDeletion()) {
    return;
  }
  // messages that never reached the record, because it was changed elsewhere, are not what the user deleted
  [...live]
    .filter((other) => other === known || (other.recorder.recordId() === id && other.recorder.status() === 'saved'))
    .forEach(drop);
  if (!open) {
    activate();
  }
  refreshHistory();
}

export function refreshHistory() {
  update({ historyRevision: state.historyRevision + 1 });
}

/** Recheck the viewer and store after confirmation, Undo and any outstanding save. */
export function deletionStorage() {
  const storage = getStorage();
  const page = viewer();
  return (config = state.config) => {
    const current = viewer();
    return current?.key === page?.key && current?.login === page?.login && historyStorage(config) === storage
      ? storage
      : undefined;
  };
}

/** One batch at a time across the workspace and the docked panel. */
export function queueDeletion(targets: readonly DeleteTarget[]) {
  const currentStorage = deletionStorage();
  if (!currentStorage() || !targets.length || state.deletion) {
    return;
  }
  const batch = [...new Map(targets.map(({ id, version }) => [id, { id, version }])).values()];
  const ids = batch.map(({ id }) => id);
  queuedDeletion = {
    storage: currentStorage,
    timer: setTimeout(async () => {
      queuedDeletion = undefined;
      if (!currentStorage()) {
        update({ deletion: undefined });
        return;
      }
      update({ deletion: { ids, undoable: false } });
      let deleted = 0;
      let reason = '';
      for (const target of batch) {
        if (!currentStorage()) {
          break;
        }
        try {
          await deleteConversation(target, currentStorage);
          deleted++;
        } catch (error) {
          const { code, message } = toProblem(error);
          if (code === 'identity_changed' || code === 'identity_missing') {
            reason = code === 'identity_changed' ? OTHER_USER : message;
            break;
          }
          reason ||= code === 'version_conflict' ? 'A chat was changed in another window.' : message;
        }
      }
      const failures = batch.length - deleted;
      const failed = failures && currentStorage();
      update({
        deletion: undefined,
        ...(failed && {
          deletionError:
            (failures === 1 ? 'Could not archive a chat. ' : 'Could not archive ' + failures + ' chats. ') + reason,
          historyRevision: state.historyRevision + 1,
        }),
      });
    }, DELETE_UNDO_MS),
  };
  update({ deletion: { ids, undoable: true }, deletionError: undefined });
}

export function undoDeletion() {
  if (queuedDeletion) {
    clearTimeout(queuedDeletion.timer);
    queuedDeletion = undefined;
    update({ deletion: undefined });
  }
}

export function clearDeletionError() {
  update({ deletionError: undefined });
}

/** After a conflict the stored record is newer than what is on screen, and the open session no longer saves. */
export function isOnScreen(id: string) {
  return open !== undefined && findLive(id) === open;
}

/** Without one that lost its record to another window: what is stored under the id is another conversation by now. */
function findLive(id: string) {
  return [...live].find(
    ({ recorder }) => recorder.recordId() === id && recorder.problem()?.code !== 'version_conflict'
  );
}

/** True while a turn runs in the open conversation. */
export function isBusy() {
  return open !== undefined && open.session.getSnapshot().phase !== 'idle';
}

/** Opens a new conversation or a stored one. Returns false when no session can be made. */
function activate(record?: Conversation) {
  const { openSession } = state.config;
  if (!openSession) {
    return false;
  }
  const session = openSession({
    ...(record && { usageId: record.entries[0]?.usageId ?? record.id }),
    mode: record?.mode ?? 'chat',
    entries: record?.entries ?? [],
    ...(record?.scope === 'org' && { shared: true }),
  });
  const recorder = createRecorder(session, record, getStorage, (stored) =>
    update(stored ? { historyRevision: state.historyRevision + 1 } : {})
  );
  session.subscribe(recorder.save);
  // the same function is added only once
  window.addEventListener('beforeunload', askBeforeUnload);

  // replacing a deleted conversation or starting up is not a user switch
  const switched = !!open;
  leaveOpen();
  const id = record?.id ?? NEW;
  const draft = drafts.get(id) ?? EMPTY_DRAFT;
  drafts.delete(id);
  show({ key: ++latestKey, session, recorder, draft }, switched);
  return true;
}

function show(conversation: LiveConversation, switched = conversation !== open) {
  if (conversation !== open) {
    leaveOpen();
    live.add(conversation);
    open = conversation;
  }
  update({}, switched);
}

/** Stops the turn. The conversation stays live until all of it is stored, so nothing is lost when that fails. */
function leaveOpen() {
  const left = open;
  open = undefined;
  left?.session.stop();
  left?.recorder.save();
  releaseStored();
}

function releaseStored() {
  for (const conversation of live) {
    const { recorder, draft } = conversation;
    if (conversation !== open && recorder.status() === 'saved') {
      drop(conversation);
      if (draft.text) {
        drafts.set(recorder.recordId() ?? NEW, draft);
      }
    }
  }
}

function drop(conversation: LiveConversation) {
  live.delete(conversation);
  if (conversation === open) {
    open = undefined;
  }
  conversation.session.dispose();
}

function findUnsaved(key: number) {
  return [...live].find((conversation) => conversation.key === key && conversation !== open);
}

export function openUnsaved(key: number) {
  const conversation = findUnsaved(key);
  if (conversation) {
    opening = undefined;
    show(conversation);
  }
}

export function retryUnsaved(key: number) {
  findUnsaved(key)?.recorder.retry();
  update();
}

export function discardUnsaved(key: number) {
  const conversation = findUnsaved(key);
  if (conversation) {
    drop(conversation);
    update();
  }
}

function askBeforeUnload(event: BeforeUnloadEvent) {
  // with history off the chat says all along that nothing is kept, so a question at every reload would only annoy
  if (getStorage() && [...live].some(({ recorder }) => recorder.status() !== 'saved')) {
    event.preventDefault();
  }
}

export function removePanels(session: AgentSession, id?: string) {
  const conversation = open;
  if (!conversation || conversation.session !== session || !session.removePanels?.(id) || conversation !== open) {
    return;
  }
  const { draft } = open;
  let text = draft.text;
  const mentions = draft.mentions.filter((mention) => {
    if (mention.kind !== 'live panel' || (id !== undefined && mention.id !== id)) {
      return true;
    }
    text = text.replace(panelRequestText(mention), '');
    return false;
  });
  if (mentions.length !== draft.mentions.length) {
    setDraft({ text: text.trimEnd(), mentions });
  }
}

export function panelRequestText(mention: Mention) {
  return `Add the panel ${mentionText(mention)} to a dashboard. Ask me which one.`;
}

export function setDraft(draft: Draft) {
  if (open) {
    open.draft = draft;
    update();
  }
}

/** Starts a draft in the quickstart's mode, in the same empty conversation. */
export function applyQuickstart(conversationKey: number, { id, scope }: Pick<Quickstart, 'id' | 'scope'>) {
  const quickstart = state.config.quickstarts?.find((item) => item.id === id && item.scope === scope);
  if (!open || open.key !== conversationKey || !quickstart) {
    return;
  }
  const { phase, items } = open.session.getSnapshot();
  if (phase === 'idle' && items.length === 0) {
    open.session.setMode(quickstart.mode);
    setDraft({ text: quickstart.prompt, mentions: [] });
  }
}

/** Sends a message, or answers the question that was on screen when the user sent the draft. */
export function sendDraft(questionId?: string) {
  const text = open?.draft.text.trim();
  if (!open || !text || (state.conversationId && state.deletion?.ids.includes(state.conversationId))) {
    return;
  }
  const { session, draft } = open;
  if (questionId !== undefined) {
    if (session.answerQuestion(questionId, { text }) && open?.session === session) {
      setDraft(EMPTY_DRAFT);
    }
    return;
  }
  if (isBusy() || !canSend(state.config)) {
    return;
  }
  // the user can delete a mention from the text after picking it. A longer text counts first, because it can hold a
  // shorter one, as "@CPU (2)" holds "@CPU"
  const tokens = [...new Set(draft.mentions.map(mentionText))].sort((a, b) => b.length - a.length);
  const kept = new Set<string>();
  let rest = text;
  for (const token of tokens) {
    if (rest.includes(token)) {
      kept.add(token);
      rest = rest.replaceAll(token, '\n');
    }
  }
  const mentions = draft.mentions.filter((mention) => kept.has(mentionText(mention)));
  setDraft(EMPTY_DRAFT);
  void session.send({ text, mentions, view: captureView() });
}

export function mentionText(mention: Mention) {
  return `@${mention.label}`;
}
