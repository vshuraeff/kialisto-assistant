import {
  boundText,
  parseToolDisplay,
  toolResult,
  type ApprovalPreview,
  type AssistantMode,
  type AssistantTool,
  type ChatMessage,
  type ChatRequest,
  type ChatTurn,
  type ConversationEntry,
  type ErrorBody,
  type HypothesisDecision,
  type ToolContext,
  type ToolResult,
} from '../contracts';
import { tolerant } from '../contracts/parse';
import { isActionName } from '../investigation/actions';
import { readInvestigation } from '../investigation/state';
import { defaultApprovalPolicy, type ApprovalPolicy } from './approvalPolicy';
import {
  askUserTool,
  checkQuestion,
  droppedReferences,
  isDataQuestion,
  isQuestionTool,
  MAX_QUESTION_SELECTIONS,
  MIXED_QUESTION_REFUSAL_PREFIX,
  notAnswered,
  questionRefusal,
  refId,
  validRef,
  writeDataQuestionAnswer,
  writeQuestionAnswer,
  type DataQuestionKind,
  type GroundedQuestions,
  type QuestionAnswer,
  type QuestionRef,
  type SessionTool,
  type UserAnswer,
  type UserQuestion,
} from './askUser';
import { postChat } from './chatTransport';
import { ContextWindow, maxResultChars, withoutProviderState } from './contextWindow';
import {
  answers,
  dataBlock,
  readAnswerText,
  readUserMessage,
  removePanelMentions,
  summaryPrompt,
  systemPrompt,
  toolDefinition,
  writeAnswer,
  writeUserMessage,
  type AnswerStatus,
  type ToolSteps,
} from './messages';
import { readAnswer, RequestFailure, untilAborted, type ChatTransport, type ModelAnswer } from './modelRequest';
import type {
  AgentSession,
  ModelChoice,
  NoticeItem,
  OpenSession,
  QuestionItem,
  SessionSnapshot,
  TimelineItem,
  ToolItem,
  UserInput,
} from './session';
import { storedTimeline } from './storedTimeline';
import { checkCall, readCallStart, readTextCall, type CheckedCall } from './toolCalls';

export interface SessionDependencies {
  chat?: ChatTransport;
  /** Awaited at the start of each turn, before the three members below are read. A stop does not wait for it. */
  prepare?(signal: AbortSignal): Promise<void>;
  /** Read once at the start of each turn, and once after a conversation is opened, for the size that the meter shows. */
  tools(): SessionTool[];
  /** The enabled rules and the list of skills. Empty when there are none. Read as the tools are, and again for the last
   * step of a turn that can call tools, so that a state they list, such as the evidence of an investigation, is current. */
  instructions(): string;
  /** Read once at the start of each turn, and for a conversation that is opened. */
  limits(): { contextTokens: number; maxInputTokens?: number };
  /** Read once at the start of each turn, after `prepare`. Without it the backend uses its default provider. */
  choice?(): ModelChoice | undefined;
  approvalPolicy?: ApprovalPolicy;
  groundedQuestions?: GroundedQuestions;
  /** Unique also among the ids of stored conversations. */
  newId?(): string;
  /** Milliseconds since the epoch. */
  now?(): number;
}

const MAX_TOOL_ROUNDS = 12;
const MAX_QUESTIONS = 2;
const QUESTION_LOOKUP_MS = 1500;
const MAX_REFUSED_ROUNDS = 3;
const MAX_SAME_ANSWERS = 2;
const MAX_ERROR_CHARS = 500;
const FRAME_MS = 16;

/** A call of the model with its place in the timeline and in the history. */
type Call = (CheckedCall | { name: string; written: string; question: UserQuestion }) & {
  itemId: string;
  /** Set only by the approval policy or by the decision of the user. Without it the call does not run. */
  cleared: boolean;
};
type RunnableCall = Extract<Call, { tool: AssistantTool }>;
type QuestionCall = Extract<Call, { question: UserQuestion }>;
type WaitingQuestion = {
  kind: 'answer';
  call: QuestionCall;
  resolve: () => void;
  checking?: boolean;
};

interface Turn {
  /** Captured when the user sent the message, and used again by a retry. */
  view: UserInput['view'];
  /** Position of the user message in the entries. */
  start: number;
  controller: AbortController;
  tools: SessionTool[];
  instructions: string;
  limitTokens: number;
  maxInputTokens?: number;
  choice?: ModelChoice;
  /** Calls of the current round. */
  calls: Call[];
  /** Items of an answer that is not complete yet. */
  draft?: { textId: string; callIds: string[] };
  waiting?: { kind: 'approval'; itemId: string; resolve: (approved: boolean) => void } | WaitingQuestion;
  questionsAsked: number;
  /** Rounds in a row in which every call was refused. */
  refusedRounds: number;
  /** The last answer of each call, and how often it came in a row. */
  seen: Map<string, { text: string; times: number }>;
  /** Calls that finished a write, in this turn and in the turns that it retries. */
  done: Set<string>;
  doneBefore: Set<string>;
  /** The last write that was sent, if it finished. Only its result still says what holds, so a retry uses only this one. */
  lastWrite?: { key: string; result: ToolResult };
}

type Change = (snapshot: SessionSnapshot) => Partial<SessionSnapshot>;

export function createOpenSession(dependencies: SessionDependencies): OpenSession {
  return ({ mode, entries, shared, usageId }) => new Session(dependencies, mode, entries, shared, usageId);
}

class Session implements AgentSession {
  private snapshot: SessionSnapshot;
  private readonly listeners = new Set<() => void>();
  /** The newest state of a streaming answer, published with the next frame or the next other change. */
  private streamed?: Change;
  private frame?: ReturnType<typeof setTimeout>;

  private turn?: Turn;
  private lastTurn?: Turn;
  private disposed = false;

  private window = new ContextWindow();
  readonly removePanels?: AgentSession['removePanels'];
  private readonly usedCallIds: Set<string>;
  /** Writes that were sent and not answered, by call. */
  private readonly lostWrites = new Map<string, { tool: string; stateRead: boolean }>();

  constructor(
    private readonly dependencies: SessionDependencies,
    mode: AssistantMode,
    entries: ConversationEntry[],
    shared = false,
    readonly usageId = randomId().replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5')
  ) {
    if (!shared) {
      this.removePanels = (id) => this.forgetPanels(id);
    }
    const calls = entries.flatMap(({ message }) => (message.role === 'assistant' ? (message.tool_calls ?? []) : []));
    this.usedCallIds = new Set(calls.map(({ id }) => id));
    for (const { message } of entries) {
      if (message.role === 'tool' && readAnswerText(message.content).status === 'unknown') {
        const tool = calls.find(({ id }) => id === message.tool_call_id)?.function.name ?? '';
        this.lostWrites.set(message.tool_call_id, { tool, stateRead: false });
      }
    }
    this.snapshot = {
      phase: 'idle',
      mode,
      items: storedTimeline(entries),
      canRetry: false,
      context: {
        usedTokens:
          entries.length > 0 ? this.window.tokens(entries.map(({ message }) => withoutProviderState(message))) : 0,
        limitTokens: dependencies.limits().contextTokens,
        estimated: true,
      },
      entries: [...entries],
    };
    if (entries.length > 0) {
      void this.estimateOpened();
    }
  }

  /**
   * What the next request would have: the stored messages are cut like the request cuts them, and it also holds the
   * system prompt and the tools. Later than the constructor, because the owner of the dependencies is not ready in it.
   */
  private async estimateOpened() {
    const opened = this.snapshot;
    try {
      await Promise.resolve();
      const tools = this.dependencies.tools().map(toolDefinition);
      const { contextTokens: limitTokens, maxInputTokens } = this.dependencies.limits();
      const usedTokens = await this.window.estimate({
        entries: opened.entries,
        turnStart: opened.entries.length,
        system: systemPrompt(opened.mode, this.dependencies.instructions(), tools.length > 0 ? 'more' : 'none'),
        tools,
        limitTokens,
        maxInputTokens,
      });
      // a turn, or a change of the conversation, has its own numbers
      if (!this.disposed && !this.turn && this.snapshot.context === opened.context) {
        this.update(() => ({ context: { usedTokens, limitTokens, estimated: true } }));
      }
    } catch {
      // the rough size of the stored messages stays
    }
  }

  // the members of the interface are bound, because useSyncExternalStore takes them as plain functions

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  send = async (input: UserInput) => {
    if (this.disposed || this.turn) {
      return;
    }
    const { text, mentions, view } = copy(input);
    const turn = startTurn(view, this.snapshot.entries.length);
    const entry = this.entry({ role: 'user', content: writeUserMessage({ text, mentions, view }) });
    if (this.snapshot.entries.length === 0) {
      entry.usageId = this.usageId;
    }
    await this.run(turn, ({ items, entries }) => ({
      items: [...items, { type: 'user', id: entry.id, text, mentions }],
      entries: [...entries, entry],
    }));
  };

  retry = async () => {
    const last = this.lastTurn;
    if (this.disposed || this.turn || !last || !this.snapshot.canRetry) {
      return;
    }
    const turn = startTurn(last.view, last.start);
    turn.doneBefore = new Set([...last.doneBefore, ...last.done]);
    turn.lastWrite = last.lastWrite;
    turn.questionsAsked = last.questionsAsked;
    // complete rounds stay, so the model goes on from them. only the unfinished answer is made again
    const unfinished = last.draft ? [last.draft.textId, ...last.draft.callIds] : [];
    await this.run(turn, ({ items }) => ({ items: items.filter(({ id }) => !unfinished.includes(id)) }));
  };

  decide = (itemId: string, decision: 'approve' | 'reject') => {
    const turn = this.turn;
    const waiting = turn?.waiting;
    if (turn && waiting?.kind === 'approval' && waiting.itemId === itemId) {
      turn.waiting = undefined;
      waiting.resolve(decision === 'approve');
    }
  };

  answerQuestion = (itemId: string, response: UserAnswer): boolean => {
    const turn = this.turn;
    const waiting = turn?.waiting;
    if (!turn || waiting?.kind !== 'answer' || waiting.call.itemId !== itemId) {
      return false;
    }
    const { call } = waiting;
    if ('refs' in response) {
      const { kind, multiple } = call.question;
      const { refs } = response;
      const lookup = this.dependencies.groundedQuestions;
      if (
        waiting.checking ||
        !isDataQuestion(kind) ||
        !lookup ||
        refs.length === 0 ||
        refs.length > MAX_QUESTION_SELECTIONS ||
        (!multiple && refs.length !== 1) ||
        refs.some((ref) => !validRef(kind, ref)) ||
        new Set(refs.map(refId)).size !== refs.length
      ) {
        return false;
      }
      waiting.checking = true;
      this.update(({ items }) => ({
        items: updateQuestion(items, call, (item) => ({ ...item, checking: true, checkProblem: undefined })),
      }));
      void this.recheckQuestion(turn, waiting, lookup, kind, refs);
      return true;
    }
    const submitted = writeQuestionAnswer(call.question, response, turn.view.timeRange);
    if (!submitted) {
      return false;
    }
    this.completeQuestion(turn, waiting, submitted);
    return true;
  };

  private completeQuestion(turn: Turn, { call, resolve }: WaitingQuestion, submitted: QuestionAnswer) {
    turn.waiting = undefined;
    this.update(({ items, entries }) => ({
      phase: 'running-tools',
      items: updateQuestion(items, call, ({ type, id, question }) => ({
        type,
        id,
        question,
        answer: submitted.text,
        ...(submitted.typed && { typed: true }),
      })),
      entries: answer(entries, call, 'done', submitted.result),
    }));
    resolve();
  }

  private async recheckQuestion(
    turn: Turn,
    waiting: WaitingQuestion,
    lookup: GroundedQuestions,
    kind: DataQuestionKind,
    refs: readonly QuestionRef[]
  ) {
    const checked = await this.checkReferences(turn.view.timeRange, turn.controller.signal, lookup, kind, refs, false);
    if (turn.waiting !== waiting) {
      return;
    }
    const { call } = waiting;
    const unavailable = refs.filter((_, index) => checked[index] === undefined).map(refId);
    const failed = checked.some((option) => option === null);
    const choices = checked.filter((option) => option != null);
    if (choices.length === refs.length) {
      this.completeQuestion(turn, waiting, writeDataQuestionAnswer(kind, choices));
      return;
    }
    waiting.checking = false;
    this.update(({ items }) => ({
      items: updateQuestion(items, call, (item) => ({
        ...item,
        checking: false,
        checkProblem: failed ? 'failed' : 'unavailable',
        unavailable: [...new Set([...(item.unavailable ?? []), ...unavailable])],
      })),
    }));
  }

  decideHypothesis = (entryId: string, decision: HypothesisDecision) => {
    if (this.disposed) {
      return;
    }
    const { hypotheses } = readInvestigation(this.snapshot.entries);
    const hypothesis = [...hypotheses.values()].find((item) => item.entryId === entryId);
    if (!hypothesis || (hypothesis.decision ?? 'reopened') === decision) {
      return;
    }
    this.update(({ entries }) => ({
      entries: entries.map((entry) => (entry.id === entryId ? { ...entry, userDecision: decision } : entry)),
    }));
  };

  private forgetPanels(id?: string): boolean {
    if (this.disposed || this.turn) {
      return false;
    }
    const remaining = new Set<string>();
    const removed = new Map<string, string>();
    for (const entry of this.snapshot.entries) {
      if (entry.message.role !== 'tool' || entry.display?.kind !== 'panel') {
        continue;
      }
      if (id !== undefined && entry.id !== id) {
        remaining.add(entry.id);
        continue;
      }
      removed.set(entry.id, entry.display.title);
    }
    if (!removed.size) {
      return false;
    }
    const updates = new Set<string>();
    const changed = new Map<string, string>();
    const entries = this.snapshot.entries.map((entry) => {
      const { message } = entry;
      if (message.role === 'assistant') {
        for (const call of message.tool_calls ?? []) {
          if (isActionName(call.function.name)) {
            updates.add(call.id);
          }
        }
        return message.providerState === undefined ? entry : { ...entry, message: withoutProviderState(message) };
      }
      if (message.role === 'tool' && removed.has(entry.id)) {
        changed.set(entry.id, answers.removedPanel);
        const { display, ...kept } = entry;
        return { ...kept, message: { ...message, content: answers.removedPanel } };
      }
      // These redundant lists can be truncated inside a result. Drop them all and let the next
      // investigation prompt rebuild the available list from the surviving tool messages.
      const content =
        message.role === 'user'
          ? removePanelMentions(message.content, remaining, removed)
          : message.role === 'tool' && updates.has(message.tool_call_id)
            ? message.content.split('\nAvailable evidence:', 1)[0]
            : message.content;
      if (content === message.content) {
        return entry;
      }
      changed.set(entry.id, content);
      return { ...entry, message: { ...message, content } };
    });
    const items = this.snapshot.items.map((item) => {
      const content = changed.get(item.id);
      if (content !== undefined) {
        if (item.type === 'user') {
          return { ...item, ...readUserMessage(content) };
        }
        if (item.type === 'tool' && item.result) {
          return {
            ...item,
            result: { text: readAnswerText(content).text, isError: item.result.isError, truncated: false },
          };
        }
      }
      return item;
    });
    // a summary can quote an old result even when it no longer appears in the current window
    this.window = new ContextWindow();
    this.update(({ context }) => ({ entries, items, context: { ...context, estimated: true } }));
    void this.estimateOpened();
    return true;
  }

  stop = () => {
    if (this.turn) {
      this.interrupt(this.turn);
    }
  };

  setMode = (mode: AssistantMode) => {
    if (!this.disposed && !this.turn) {
      this.update(() => ({ mode }));
    }
  };

  dispose = () => {
    this.listeners.clear();
    this.stop();
    this.disposed = true;
  };

  // ---- state

  private update(change: Change) {
    clearTimeout(this.frame);
    this.frame = undefined;
    const { streamed = () => ({}) } = this;
    this.streamed = undefined;
    const current = { ...this.snapshot, ...streamed(this.snapshot) };
    this.snapshot = { ...current, ...change(current) };
    this.listeners.forEach((listener) => listener());
  }

  /** Every step of a turn passes here or through `assertRunning`, so nothing happens after its end. */
  private updateTurn(turn: Turn, change: Change) {
    this.assertRunning(turn);
    this.update(change);
    // a listener can stop the turn
    this.assertRunning(turn);
  }

  private assertRunning(turn: Turn) {
    if (this.turn !== turn) {
      throw new Error('the turn has ended');
    }
  }

  private newId(): string {
    return this.dependencies.newId?.() ?? randomId();
  }

  private entry(message: ChatMessage, id = this.newId()): ConversationEntry {
    return { id, createdAt: new Date(this.dependencies.now?.() ?? Date.now()).toISOString(), message };
  }

  private notice(turn: Turn, kind: NoticeItem['kind'], modelOnly?: boolean) {
    this.updateTurn(turn, ({ items }) => ({
      items: [...items, { type: 'notice', id: this.newId(), kind, ...(modelOnly && { modelOnly: true }) }],
    }));
  }

  // ---- turn

  private async run(turn: Turn, begin: Change) {
    this.turn = turn;
    this.lastTurn = turn;
    try {
      this.updateTurn(turn, (snapshot) => ({
        ...begin(snapshot),
        phase: 'streaming',
        canRetry: false,
        error: undefined,
      }));
      const { signal } = turn.controller;
      await untilAborted(this.dependencies.prepare?.(signal) ?? Promise.resolve(), signal);
      this.assertRunning(turn);
      turn.tools = this.dependencies.tools();
      turn.instructions = this.dependencies.instructions();
      const limits = this.dependencies.limits();
      turn.limitTokens = limits.contextTokens;
      turn.maxInputTokens = limits.maxInputTokens;
      turn.choice = this.dependencies.choice?.();
      await this.converse(turn);
      this.assertRunning(turn);
      this.turn = undefined;
      this.update(() => ({ phase: 'idle' }));
    } catch (error) {
      if (this.turn === turn) {
        this.interrupt(turn, toFailure(error));
      }
    }
  }

  /** Ends the turn before its end. Synchronous, so the next turn can start at once. */
  private interrupt(turn: Turn, error?: ErrorBody) {
    this.turn = undefined;
    const waiting = turn.waiting;
    turn.waiting = undefined;
    const undecided = waiting?.kind === 'approval' && turn.calls.find(({ itemId }) => itemId === waiting.itemId);
    this.update(({ items, entries }) => ({
      phase: 'idle',
      canRetry: true,
      error,
      items: items.map((item) => {
        if (item.type === 'assistant' && item.streaming) {
          return { ...item, streaming: false };
        }
        if (item.type === 'question' && item.answer === undefined) {
          const { type, id, question } = item;
          return { type, id, question, answer: null };
        }
        return item.type === 'tool' ? updateTool(item, { state: interruptedState(item, turn.calls) }) : item;
      }),
      // a waiting question already has a cancelled result in the entries
      entries: undecided ? answer(entries, undecided, 'rejected', answers.notDecided) : entries,
    }));
    turn.controller.abort(new DOMException('The turn was stopped', 'AbortError'));
  }

  private async converse(turn: Turn) {
    for (let round = 1; ;) {
      const mayCall = round <= MAX_TOOL_ROUNDS && turn.refusedRounds < MAX_REFUSED_ROUNDS;
      if (!mayCall) {
        this.notice(turn, 'step-limit');
      }
      const steps: ToolSteps = !mayCall ? 'none' : round < MAX_TOOL_ROUNDS ? 'more' : 'last';
      if (steps === 'last') {
        turn.instructions = this.dependencies.instructions();
      }
      const modelAnswer = await this.ask(turn, steps);
      this.assertRunning(turn);
      const questionRound = this.keepAnswer(turn, modelAnswer, mayCall);
      if (turn.calls.length === 0) {
        return;
      }
      await this.runCalls(turn);
      if (!questionRound) {
        round++;
      }
    }
  }

  private async ask(turn: Turn, steps: ToolSteps): Promise<ModelAnswer> {
    const mayCall = steps !== 'none';
    this.updateTurn(turn, () => ({ phase: 'streaming' }));
    const { limitTokens } = turn;
    const tools = turn.tools.map(toolDefinition);
    const { messages, compacted, fits } = await this.window.fit(
      {
        entries: this.snapshot.entries,
        turnStart: turn.start,
        system: systemPrompt(this.snapshot.mode, turn.instructions, tools.length > 0 ? steps : 'none'),
        tools,
        limitTokens,
        maxInputTokens: turn.maxInputTokens,
        choice: turn.choice,
      },
      (conversation) => this.summarize(turn, conversation)
    );
    this.assertRunning(turn);
    if (compacted) {
      this.notice(turn, 'compacted');
    }
    if (!fits) {
      throw new RequestFailure({
        code: 'payload_too_large',
        message: 'This turn is larger than the context of the model. Send less text, or use a model with more context.',
      });
    }
    const request: ChatRequest = {
      messages,
      ...chosen(turn.choice),
      ...(tools.length > 0 && { tools, ...(!mayCall && { tool_choice: 'none' as const }) }),
    };
    const usedTokens = this.window.requestTokens(request);
    this.updateTurn(turn, () => ({
      context: { usedTokens, limitTokens, estimated: true },
    }));

    const draft = { textId: this.newId(), callIds: [] };
    turn.draft = draft;
    const offersQuestion = turn.tools.some(isQuestionTool);
    const modelAnswer = await this.query(turn, request, (partial) => {
      this.assertRunning(turn);
      this.streamed = ({ items }) => ({ items: this.showDraft(items, draft, partial, mayCall, offersQuestion) });
      this.frame ??= setTimeout(() => this.update(() => ({})), FRAME_MS);
    });
    this.assertRunning(turn);
    const { usage } = modelAnswer;
    if (usage) {
      const context = { usedTokens: usage.total_tokens, limitTokens, estimated: false };
      this.updateTurn(turn, () => ({ context }));
    }
    return modelAnswer;
  }

  private async query(
    turn: Turn,
    request: ChatRequest,
    onProgress: (partial: ChatTurn) => void,
    purpose: 'chat' | 'summary' = 'chat'
  ): Promise<ModelAnswer> {
    const { chat = postChat } = this.dependencies;
    const { signal } = turn.controller;
    // Match ContextWindow.fit's accounting, excluding the conversation it can compact.
    const fixedPromptTokens = this.window.tokens([
      request.messages.filter((message) => message.role === 'system'),
      request.tools ?? [],
    ]);
    const modelAnswer = await readAnswer(
      chat(request, signal, fixedPromptTokens, { purpose, conversation: this.usageId }),
      signal,
      `call_${this.newId()}`,
      onProgress
    );
    if (modelAnswer.usage) {
      this.window.learn(request, modelAnswer.usage);
    }
    return modelAnswer;
  }

  private async summarize(turn: Turn, conversation: string): Promise<string | undefined> {
    const request: ChatRequest = {
      messages: [
        { role: 'system', content: summaryPrompt },
        { role: 'user', content: dataBlock('conversation', conversation) },
      ],
      ...chosen(turn.choice),
    };
    try {
      return (await this.query(turn, request, () => undefined, 'summary')).content.trim();
    } catch {
      this.assertRunning(turn);
      return undefined;
    }
  }

  private showDraft(
    items: TimelineItem[],
    draft: NonNullable<Turn['draft']>,
    { content, reasoning, toolCalls }: ChatTurn,
    mayCall: boolean,
    offersQuestion: boolean
  ): TimelineItem[] {
    const shown: TimelineItem[] = [];
    // a question that the model writes as text stays hidden, and so does a call until the name of its tool is known
    const start = offersQuestion ? readCallStart(content) : 'text';
    const questionDraft = start === 'maybe' || (typeof start === 'object' && start.name === askUserTool.name);
    const text = questionDraft ? '' : content;
    if (text || reasoning) {
      shown.push({ type: 'assistant', id: draft.textId, text, reasoning, streaming: true });
    }
    for (const [position, { function: fn }] of (mayCall ? toolCalls : []).entries()) {
      draft.callIds[position] ??= this.newId();
      if (fn.name !== askUserTool.name) {
        shown.push({ type: 'tool', id: draft.callIds[position], name: fn.name, state: 'preparing' });
      }
    }
    return [...withoutDraft(items, draft), ...shown];
  }

  /** Moves a complete answer into the history. Each call gets an answer at once, which is replaced when it ends. */
  private keepAnswer(turn: Turn, modelAnswer: ModelAnswer, mayCall: boolean) {
    const { reasoning, damaged } = modelAnswer;
    const cut = modelAnswer.finishReason === 'length';
    const { draft = { textId: this.newId(), callIds: [] } } = turn;
    const native = mayCall ? modelAnswer.toolCalls : [];
    const written =
      mayCall && native.length === 0 && !damaged ? readTextCall(modelAnswer.content, turn.tools) : undefined;
    // a question that does not run in this round is no answer either, so that its markup is not shown
    const unasked = !written && readTextCall(modelAnswer.content, turn.tools.filter(isQuestionTool)) !== undefined;
    const content = written || unasked ? '' : modelAnswer.content;
    const made = written ? [{ id: `call_${this.newId()}`, function: written }] : native;
    const hasQuestion =
      turn.tools.some(isQuestionTool) && made.some(({ function: { name } }) => name === askUserTool.name);
    const questionRound = hasQuestion && made.length === 1;
    const isEmpty = made.length === 0 && content.trim() === '';
    // a model that still wants to call tools often says nothing here. the limit ended the turn then, and its notice says so
    if (isEmpty && mayCall) {
      throw new RequestFailure({
        code: 'upstream_error',
        message: cut
          ? 'The length limit of the model server was reached before the model answered, for example while it was thinking.'
          : 'The model returned an empty answer',
      });
    }

    const calls = made.map(({ function: fn }, position): Call => {
      const checked = checkCall(fn, turn.tools);
      const keptCall = { name: checked.name, written: checked.written };
      const call = {
        ...keptCall,
        itemId: draft.callIds[position] ?? this.newId(),
        cleared: false,
      };
      if (hasQuestion && !questionRound) {
        return { ...call, refusal: questionRefusal(`${MIXED_QUESTION_REFUSAL_PREFIX}.`) };
      }
      if (damaged) {
        return { ...call, refusal: questionRound ? questionRefusal(answers.damaged) : answers.damaged };
      }
      if (questionRound && turn.questionsAsked >= MAX_QUESTIONS) {
        return {
          ...call,
          refusal: 'You can ask at most two questions in a turn. Act on your best assumption and say it.',
        };
      }
      if ('refusal' in checked) {
        return { ...call, refusal: checked.refusal };
      }
      if ('execute' in checked.tool) {
        return { ...call, tool: checked.tool, args: checked.args, key: checked.key };
      }
      return { ...call, ...checkQuestion(checked.args) };
    });
    const toolCalls = calls.map(({ name, written: args }, position) => ({
      id: this.unusedCallId(made[position].id),
      type: 'function' as const,
      function: { name, arguments: args },
    }));
    // the state replays the answer as the model wrote it, so it is kept only for a message that is the same
    const asWritten =
      !written &&
      !damaged &&
      native.length === modelAnswer.toolCalls.length &&
      toolCalls.every(
        ({ id, function: fn }, position) =>
          id === native[position].id &&
          fn.name === native[position].function.name &&
          sameArguments(fn.arguments, native[position].function.arguments)
      );
    const { providerState } = modelAnswer;
    const madeBy = chosen(turn.choice);
    // a message without text and calls is not valid, so the history goes without it
    const kept: ConversationEntry[] = isEmpty
      ? []
      : [
          {
            ...this.entry({
              role: 'assistant',
              content: content || null,
              ...(calls.length > 0 && { tool_calls: toolCalls }),
              ...(asWritten && providerState !== undefined && { providerState }),
            }),
            ...(reasoning && { reasoning }),
            ...madeBy,
          },
        ];
    for (const [position, call] of calls.entries()) {
      const message: ChatMessage = {
        role: 'tool',
        tool_call_id: toolCalls[position].id,
        content: writeAnswer('cancelled', 'question' in call ? notAnswered : answers.notRun),
      };
      kept.push(this.entry(message, call.itemId));
    }

    const shown: TimelineItem[] = [];
    if (content || reasoning) {
      shown.push({ type: 'assistant', id: draft.textId, text: content, reasoning, streaming: false, ...madeBy });
    }
    if (cut && content.trim() !== '') {
      shown.push({ type: 'notice', id: this.newId(), kind: 'length-limit' });
    }
    for (const call of calls) {
      const args = 'tool' in call ? { args: JSON.parse(call.args) } : {};
      if (!('question' in call)) {
        shown.push({ type: 'tool', id: call.itemId, name: call.name, ...args, state: 'preparing' });
      }
    }
    turn.draft = undefined;
    turn.calls = calls;
    this.updateTurn(turn, ({ items, entries }) => ({
      phase: calls.length > 0 ? 'running-tools' : 'streaming',
      items: [...withoutDraft(items, draft), ...shown],
      entries: [...entries, ...kept],
    }));
    if (written) {
      this.notice(turn, 'text-tool-fallback', questionRound);
    }
    return questionRound;
  }

  /** A model can use one id again, but a history with the same id twice is ambiguous for the model server. */
  private unusedCallId(id: string): string {
    const unused = this.usedCallIds.has(id) ? `call_${this.newId()}` : id;
    this.usedCallIds.add(unused);
    return unused;
  }

  // ---- calls

  /** Runs neighbouring reads together and everything else alone, in the order of the model. */
  private async runCalls(turn: Turn) {
    let reads: Array<Promise<void>> = [];
    let readKeys: string[] = [];
    let allRefused = true;
    for (const call of turn.calls) {
      const isFreeRead = 'tool' in call && call.tool.effect === 'read' && this.policyAllows(call);
      // the same read again has to wait, so that its repetition is seen
      if (!isFreeRead || readKeys.includes(call.key)) {
        await Promise.all(reads);
        this.assertRunning(turn);
        reads = [];
        readKeys = [];
      }
      const refusal = this.findRefusal(turn, call);
      if (refusal !== undefined) {
        this.finish(turn, call, 'refused', toolResult(refusal, { maxChars: Infinity, isError: true }));
      } else if ('question' in call) {
        allRefused = !(await this.waitForAnswer(turn, call)) && allRefused;
      } else if ('tool' in call) {
        allRefused = false;
        if (isFreeRead) {
          call.cleared = true;
          const read = this.execute(turn, call);
          // awaited above or below. until then a failure must not count as unhandled
          read.catch(() => undefined);
          reads.push(read);
          readKeys.push(call.key);
        } else {
          await this.runAlone(turn, call);
        }
      }
    }
    await Promise.all(reads);
    this.assertRunning(turn);
    turn.refusedRounds = allRefused ? turn.refusedRounds + 1 : 0;
  }

  private findRefusal(turn: Turn, call: Call): string | undefined {
    if ('refusal' in call) {
      return call.refusal;
    }
    if ('question' in call) {
      return undefined;
    }
    if ((turn.seen.get(call.key)?.times ?? 0) >= MAX_SAME_ANSWERS) {
      this.notice(turn, 'repeated-call');
      return answers.repeated;
    }
    const needsRead = !resultBefore(turn, call) && this.lostWritesOf(call).some(({ stateRead }) => !stateRead);
    return needsRead && turn.tools.some((tool) => 'execute' in tool && readsState(tool))
      ? answers.readFirst
      : undefined;
  }

  private lostWritesOf({ tool }: RunnableCall) {
    return [...this.lostWrites.values()].filter((lost) => lost.tool === tool.name);
  }

  private policyAllows({ tool, args }: RunnableCall): boolean {
    const { approvalPolicy = defaultApprovalPolicy } = this.dependencies;
    try {
      // compared, because a policy that returns a promise by mistake would allow everything
      return approvalPolicy(tool, JSON.parse(args)) === true;
    } catch {
      return false;
    }
  }

  private async runAlone(turn: Turn, call: RunnableCall) {
    const before = resultBefore(turn, call);
    if (before) {
      this.finish(turn, call, 'done', before, `${answers.alreadyDone}\n${before.text}`);
      return;
    }
    // the policy does not know that this change was already made once
    const mustAsk = turn.doneBefore.has(call.key) || this.lostWritesOf(call).length > 0;
    call.cleared = (!mustAsk && this.policyAllows(call)) || (await this.askApproval(turn, call));
    if (call.cleared) {
      await this.execute(turn, call);
    }
  }

  /** Resolves to true only after the user approved this item. */
  private async askApproval(turn: Turn, call: RunnableCall): Promise<boolean> {
    const { signal } = turn.controller;
    let preview: ApprovalPreview;
    try {
      const card = await untilAborted(makePreview(call, this.toolContext(turn)), signal);
      preview = copy(card);
      if (card.dashboard) {
        preview.dashboard = card.dashboard;
      }
    } catch (error) {
      this.finish(turn, call, 'failed', errorResult(answers.previewFailed, error));
      return false;
    }
    this.assertRunning(turn);
    const decision = new Promise<boolean>((resolve) => {
      turn.waiting = { kind: 'approval', itemId: call.itemId, resolve };
    });
    this.updateTurn(turn, ({ items }) => ({
      phase: 'awaiting-approval',
      items: changeTool(items, call, { state: 'awaiting-approval', preview }),
    }));
    const approved = await untilAborted(decision, signal);
    this.updateTurn(turn, () => ({ phase: 'running-tools' }));
    if (!approved) {
      this.finish(turn, call, 'rejected');
    }
    return approved;
  }

  private async waitForAnswer(turn: Turn, call: QuestionCall) {
    turn.questionsAsked++;
    const { kind, refs = [] } = call.question;
    let available: Pick<QuestionItem, 'options' | 'search' | 'initialLookupFailed'> = {};
    if (isDataQuestion(kind)) {
      const lookup = this.dependencies.groundedQuestions;
      const unique = [...new Map(refs.map((ref) => [refId(ref), ref])).values()];
      const { signal } = turn.controller;
      const { timeRange } = turn.view;
      const checked = lookup ? await this.checkReferences(timeRange, signal, lookup, kind, unique, true) : [];
      const options = checked.filter((option) => option != null);
      const unchecked = unique.filter((_, index) => checked[index] === null);
      let searchable = false;
      if (lookup) {
        searchable =
          options.length >= 2 ||
          (await this.questionLookup(signal, (limited) => lookup.canSearch(kind, limited)).catch(() => true)); // a failed discovery can still be retried on the card
        if (searchable) {
          available = {
            options,
            initialLookupFailed: unchecked.length > 0,
            search: async (query, searchSignal) => {
              const both = AbortSignal.any([signal, searchSignal]);
              if (!query && unchecked.length > 0) {
                const retried = await this.checkReferences(timeRange, both, lookup, kind, unchecked, true);
                both.throwIfAborted();
                if (retried.some((option) => option === null)) {
                  throw new Error('Could not verify all choices.');
                }
                const verified = retried.filter((option) => option != null);
                const verifiedIds = new Set(verified.map(({ id }) => id));
                if (options.length + verified.length >= 2) {
                  return verified;
                }
                const found = await this.questionLookup(both, (limited) =>
                  lookup.search(kind, query, timeRange, limited)
                );
                return [...verified, ...found.filter(({ id }) => !verifiedIds.has(id))];
              }
              return this.questionLookup(both, (limited) => lookup.search(kind, query, timeRange, limited));
            },
          };
        }
      }
      this.assertRunning(turn);
      if (!searchable) {
        this.updateTurn(turn, ({ items }) => ({
          items: [...items, { type: 'tool', id: call.itemId, name: call.name, state: 'preparing' }],
        }));
        const dropped = unique.filter((_, index) => !checked[index]);
        const refusal =
          questionRefusal(
            'Fewer than two references could be verified and search is unavailable. Find accessible refs first.',
            kind
          ) + droppedReferences(dropped);
        this.finish(turn, call, 'refused', toolResult(refusal, { maxChars: Infinity, isError: true }));
        return false;
      }
    }
    const pending = new Promise<void>((resolve) => {
      turn.waiting = { kind: 'answer', call, resolve };
    });
    this.updateTurn(turn, ({ items }) => ({
      phase: 'awaiting-answer',
      items: [...items, { type: 'question', id: call.itemId, question: call.question, ...available }],
    }));
    await untilAborted(pending, turn.controller.signal);
    return true;
  }

  /** Undefined means missing or inaccessible. Null means the lookup failed and can be tried again. */
  private checkReferences(
    timeRange: UserInput['view']['timeRange'],
    signal: AbortSignal,
    lookup: GroundedQuestions,
    kind: DataQuestionKind,
    refs: readonly QuestionRef[],
    details: boolean
  ) {
    return Promise.all(
      refs.map((ref) =>
        this.questionLookup(signal, (limited) => lookup.resolve(kind, ref, timeRange, limited, details)).catch(
          () => null
        )
      )
    );
  }

  private async questionLookup<T>(signal: AbortSignal, run: (limited: AbortSignal) => Promise<T>): Promise<T> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(QUESTION_LOOKUP_MS)]);
    limited.throwIfAborted();
    return untilAborted(run(limited), limited);
  }

  /** The only place that runs a tool. */
  private async execute(turn: Turn, call: RunnableCall) {
    if (!call.cleared) {
      throw new Error('a call without clearance must not run');
    }
    const { tool, key } = call;
    const isWrite = tool.effect === 'write';
    this.updateTurn(turn, ({ items, entries }) => ({
      items: changeTool(items, call, { state: 'running' }),
      // from here on the change can have happened, whatever ends the turn
      entries: isWrite ? answer(entries, call, 'unknown', answers.outcomeLost) : entries,
    }));
    if (isWrite) {
      this.lostWrites.set(key, { tool: tool.name, stateRead: false });
      turn.lastWrite = undefined;
      // reads can give another answer from here on, so an earlier one does not count as a repetition
      turn.seen = new Map([...turn.seen].filter(([seenKey]) => seenKey === key));
    }
    let result: ToolResult;
    try {
      const context = this.toolContext(turn);
      result = readResult(
        await untilAborted(tool.execute(JSON.parse(call.args), context), turn.controller.signal),
        context.maxResultChars
      );
    } catch (error) {
      if (isWrite) {
        this.finish(turn, call, 'unknown');
      } else {
        this.finish(turn, call, 'failed', errorResult(answers.toolFailed, error));
      }
      return;
    }
    this.assertRunning(turn);
    if (isWrite) {
      this.lostWrites.delete(key);
      if (!result.isError) {
        turn.done.add(key);
        turn.lastWrite = { key, result };
      }
    } else if (!result.isError && readsState(tool)) {
      this.lostWrites.forEach((lost) => {
        lost.stateRead = true;
      });
    }
    this.finish(turn, call, result.isError ? 'failed' : 'done', result);
  }

  private toolContext({ view, controller, limitTokens }: Turn): ToolContext {
    return {
      ...copy(view),
      signal: controller.signal,
      maxResultChars: maxResultChars(limitTokens),
    };
  }

  /** Gives the call its final state. `text` is what the model reads when it is not the text of the result. */
  private finish(turn: Turn, call: Call, status: AnswerStatus, result?: ToolResult, text = result?.text) {
    this.assertRunning(turn);
    const written = text ?? (status === 'unknown' ? answers.outcomeLost : answers.rejected);
    if ('key' in call && status !== 'refused') {
      const seen = turn.seen.get(call.key);
      turn.seen.set(call.key, { text: written, times: seen?.text === written ? seen.times + 1 : 1 });
    }
    this.updateTurn(turn, ({ items, entries }) => ({
      items: changeTool(items, call, {
        state: status === 'refused' ? 'failed' : status,
        result,
        ...(status === 'refused' && written.startsWith(MIXED_QUESTION_REFUSAL_PREFIX) && { modelOnly: true }),
      }),
      entries: answer(entries, call, status, written, result?.display),
    }));
  }
}

/** The history keeps arguments as compact JSON text, which is the same call as the text that the model wrote. */
function sameArguments(kept: string, written: string): boolean {
  try {
    return kept === JSON.stringify(JSON.parse(written));
  } catch {
    return false;
  }
}

/** The fields of a request, an entry and an item that say where an answer comes from. */
function chosen(choice: ModelChoice | undefined): { provider?: string; model?: string } {
  return choice ? { provider: choice.provider, ...(choice.model !== undefined && { model: choice.model }) } : {};
}

function readsState(tool: AssistantTool): boolean {
  return tool.effect === 'read' && tool.readsState !== false;
}

function startTurn(view: UserInput['view'], start: number): Turn {
  return {
    view,
    start,
    controller: new AbortController(),
    tools: [],
    instructions: '',
    limitTokens: 0,
    calls: [],
    refusedRounds: 0,
    questionsAsked: 0,
    seen: new Map(),
    done: new Set(),
    doneBefore: new Set(),
  };
}

/** The result that answers a write in a retry, in place of running it again. */
function resultBefore({ doneBefore, lastWrite }: Turn, { key }: RunnableCall): ToolResult | undefined {
  return doneBefore.has(key) && lastWrite?.key === key ? lastWrite.result : undefined;
}

function interruptedState({ id, state }: ToolItem, calls: Call[]): ToolItem['state'] {
  switch (state) {
    case 'preparing':
      return 'cancelled';
    case 'awaiting-approval':
      return 'rejected';
    case 'running':
      return calls.some((call) => call.itemId === id && 'tool' in call && call.tool.effect === 'write')
        ? 'unknown'
        : 'cancelled';
    default:
      return state;
  }
}

function changeTool(items: TimelineItem[], { itemId }: Call, change: Partial<ToolItem>): TimelineItem[] {
  return items.map((item) => (item.type === 'tool' && item.id === itemId ? updateTool(item, change) : item));
}

function updateTool(item: ToolItem, change: Partial<ToolItem>): ToolItem {
  const next = { ...item, ...change };
  if (next.state !== 'awaiting-approval' && next.preview?.dashboard) {
    next.preview = { ...next.preview };
    delete next.preview.dashboard;
  }
  return next;
}

function updateQuestion(items: TimelineItem[], { itemId }: QuestionCall, change: (item: QuestionItem) => QuestionItem) {
  return items.map((item) => (item.type === 'question' && item.id === itemId ? change(item) : item));
}

/** Replaces the answer of a call in the history. */
function answer(
  entries: ConversationEntry[],
  { itemId }: Call,
  status: AnswerStatus,
  text: string,
  display?: ConversationEntry['display']
): ConversationEntry[] {
  return entries.map((entry) =>
    entry.id === itemId
      ? { ...entry, message: { ...entry.message, content: writeAnswer(status, text) }, ...(display && { display }) }
      : entry
  );
}

function withoutDraft(items: TimelineItem[], { textId, callIds }: NonNullable<Turn['draft']>): TimelineItem[] {
  return items.filter(({ id }) => id !== textId && !callIds.includes(id));
}

async function makePreview({ tool, args }: RunnableCall, context: ToolContext): Promise<ApprovalPreview> {
  const values: Record<string, unknown> = JSON.parse(args);
  if (tool.effect === 'write') {
    return tool.preview(values, context);
  }
  // a policy can ask for a read, which has no preview of its own
  return {
    title: `Run ${tool.name}`,
    target: tool.name,
    changes: Object.entries(values).map(([setting, value]) => ({
      setting,
      before: null,
      after: JSON.stringify(value),
    })),
  };
}

/** Copied and checked, because the tool can keep the object and an MCP server decides what is in it. */
function readResult(value: ToolResult, maxChars: number): ToolResult {
  const { text, truncated, isError, display } = copy(value);
  const bounded = toolResult(text, { maxChars, isError, display: tolerant(parseToolDisplay)(display) });
  return { ...bounded, truncated: truncated || bounded.truncated };
}

function errorResult(reason: string, error: unknown): ToolResult {
  const detail = boundText(error instanceof Error ? error.message : String(error), MAX_ERROR_CHARS).text;
  return toolResult(`${reason} ${detail}`, { maxChars: Infinity, isError: true });
}

function toFailure(error: unknown): ErrorBody {
  return error instanceof RequestFailure
    ? error.body
    : { code: 'internal', message: `The assistant stopped: ${error instanceof Error ? error.message : String(error)}` };
}

/** For JSON data only. A tool or a caller that changes its object later does not change ours. */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

// crypto.randomUUID exists only on https and localhost, and many Grafana servers have neither
function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
