import type {
  ApprovalPreview,
  AssistantMode,
  ConversationEntry,
  ErrorBody,
  HypothesisDecision,
  PageContext,
  TimeRange,
  ToolResult,
} from '../contracts';
import type { DataQuestionOption, QuestionSearch, UserAnswer, UserQuestion } from './askUser';

/**
 * One open conversation, without its storage record. React reads it with useSyncExternalStore, so a snapshot is
 * immutable and is replaced on every change. The panel and the workspace page subscribe to the same session.
 */
export interface AgentSession {
  readonly usageId?: string;
  getSnapshot(): SessionSnapshot;
  /** Returns the function that ends the subscription. */
  subscribe(listener: () => void): () => void;
  /** Ignored unless the phase is idle. Resolves when the turn ends, also after a stop or an error. */
  send(input: UserInput): Promise<void>;
  /** Takes the id of a ToolItem. Ignored when that item does not wait for an approval. */
  decide(itemId: string, decision: 'approve' | 'reject'): void;
  /** Submits an answer to the waiting question. References are checked again before accepting them. */
  answerQuestion(itemId: string, answer: UserAnswer): boolean;
  /** Records a user decision on the stored proposal result. Available on sessions that support investigations. */
  decideHypothesis?(entryId: string, decision: HypothesisDecision): void;
  /** Only while idle. Omitting the id clears every temporary panel. */
  removePanels?(id?: string): boolean;
  /** Ends the turn, cancels requests, running tools and questions, and rejects waiting approvals. Received text stays. */
  stop(): void;
  /**
   * Repeats the last turn. Ignored unless `canRetry`. A write that finished is not run again and its result is used, as
   * long as no other write was sent after it, whatever came of that one. Otherwise the change may be undone by now, so
   * the write runs again only after the user approved it anew, also when the approval policy would allow it.
   * A write with an unknown outcome is not run again before the current state was read and the user approved anew.
   */
  retry(): Promise<void>;
  /** Ignored unless the phase is idle. Applies from the next turn. */
  setMode(mode: AssistantMode): void;
  /** Stops the turn and drops all listeners. Nothing changes the session afterwards. */
  dispose(): void;
}

/** The provider and model of a turn, as the user picked them. Without a model the provider uses its default one. */
export interface ModelChoice {
  provider: string;
  model?: string;
}

/** Opens a new or a stored conversation. Stored tool results are shown from their data, and no tool runs. */
export type OpenSession = (initial: {
  usageId?: string;
  mode: AssistantMode;
  entries: ConversationEntry[];
  shared?: boolean;
}) => AgentSession;

export interface UserInput {
  text: string;
  /** What the user picked with @. The loop turns it into text for the model. */
  mentions: Mention[];
  /**
   * Page and time range, captured together when the user sends. Every preview and execution of the turn uses them,
   * also when the user navigates or changes the time range while an approval waits.
   */
  view: { page: PageContext; timeRange: TimeRange };
}

export interface Mention {
  /** `live panel`: a panel of the Panels area, which no dashboard holds. */
  kind: 'dashboard' | 'panel' | 'datasource' | 'metric' | 'label' | 'live panel';
  /** Unique within its kind and data source: a uid, a panel id, or the name of a metric or label. */
  id: string;
  label: string;
  /** The dashboard of a panel. */
  dashboardUid?: string;
  /** The data source of a metric or label. */
  datasourceUid?: string;
  /** A live panel as add_panel of edit_dashboard and create_dashboard take it. */
  panel?: Record<string, unknown>;
  /** What the model needs to know about a live panel. */
  note?: string;
}

export type SessionPhase = 'idle' | 'streaming' | 'awaiting-approval' | 'awaiting-answer' | 'running-tools';

export interface SessionSnapshot {
  phase: SessionPhase;
  mode: AssistantMode;
  items: TimelineItem[];
  /** Why the last turn failed. Cleared by the next send or retry. */
  error?: ErrorBody;
  /** True when the last turn failed or was stopped. */
  canRetry: boolean;
  context: { usedTokens: number; limitTokens: number; estimated: boolean };
  /** What is stored: complete messages only. */
  entries: ConversationEntry[];
}

export type TimelineItem = UserItem | AssistantItem | ToolItem | QuestionItem | NoticeItem;

export interface QuestionItem {
  type: 'question';
  id: string;
  question: UserQuestion;
  /** Undefined while waiting, null when unanswered, and otherwise the text to show. */
  answer?: string | null;
  typed?: boolean;
  options?: DataQuestionOption[];
  search?: QuestionSearch;
  initialLookupFailed?: boolean;
  checking?: boolean;
  checkProblem?: 'unavailable' | 'failed';
  unavailable?: string[];
}

export interface UserItem {
  type: 'user';
  id: string;
  text: string;
  mentions: Mention[];
}

export interface AssistantItem {
  type: 'assistant';
  id: string;
  text: string;
  reasoning: string;
  streaming: boolean;
  /** What wrote the answer, when that is known. */
  provider?: string;
  model?: string;
}

/** `unknown`: a write was sent and its answer was lost, so it may or may not have taken effect. */
export type ToolItemState =
  'preparing' | 'awaiting-approval' | 'running' | 'done' | 'failed' | 'rejected' | 'cancelled' | 'unknown';

export interface ToolItem {
  type: 'tool';
  /** Made by the session and unique in it. A model can use one call id twice, so this is not the call id. */
  id: string;
  name: string;
  /** Absent when the model wrote arguments that are not valid. */
  args?: Record<string, unknown>;
  state: ToolItemState;
  /** Present while the call waits for an approval, and after the decision. */
  preview?: ApprovalPreview;
  result?: ToolResult;
  /** A refusal sent only to the model to help it retry. */
  modelOnly?: boolean;
}

export interface NoticeItem {
  type: 'notice';
  id: string;
  kind: 'compacted' | 'step-limit' | 'repeated-call' | 'text-tool-fallback' | 'length-limit';
  modelOnly?: boolean;
}
