import { createOpenSession } from '../agent';
import {
  askUserTool,
  fixedQuestionOptions,
  refId,
  type DataQuestionKind,
  type DataQuestionOption,
  type GroundedQuestions,
  type QuestionRef,
  type SessionTool,
  type UserAnswer,
} from '../agent/askUser';
import { readAnswerText } from '../agent/messages';
import { canonicalJson } from '../agent/schema';
import type { AgentSession, Mention, ModelChoice, QuestionItem, UserInput } from '../agent/session';
import { calls, says } from '../agent/testSession';
import { dashboardOption, metricOption, sourceOption } from '../assistant/groundedQuestions';
import { createRegistry } from '../assistant/registry';
import { sessionOffer } from '../assistant/sessionOffer';
import { SOURCES } from '../assistant/sources';
import {
  ChatStreamDecoder,
  toErrorBody,
  toolResult,
  type AssistantMode,
  type ChatRequest,
  type StreamEvent,
} from '../contracts';
import { createInvestigation } from '../investigation/source';

// the lab evaluation of asking or acting. a scenario is one request of the chat, at the point where the model decides
// whether to ask the user or to act. the answer of the model goes back into the same session, so that the chat itself
// decides whether it is a question, a refused call or an action, and that is scored against what the scenario expects.

export interface ScriptedCall {
  name: string;
  arguments: Record<string, unknown>;
  /** The answer of a read tool. */
  result?: string;
  /** The answer of the user to ask_user. */
  answer?: UserAnswer;
}

/** A text round ends a turn. */
export type ScriptedRound = { calls: ScriptedCall[] } | { text: string };

export interface ScriptedTurn {
  text: string;
  mentions?: Mention[];
  rounds?: ScriptedRound[];
}

/** A call that the session accepted, with these exact arguments, and arguments that hold these query fragments. */
export interface ExpectedCall {
  name?: string;
  arguments?: Record<string, unknown>;
  fragments?: Record<string, string>;
}

/** `calls`: each one has to be among the accepted calls of the first answer. */
export type Expectation = { decision: 'ask'; kind?: string } | { decision: 'act'; calls?: ExpectedCall[] };

/**
 * What exists in the world of a scenario, as data: what its scripted answers show. Without `metrics` the catalog does
 * not list the metrics, so references to metrics are not checked.
 */
export interface Catalog {
  dashboards?: Array<{ uid: string; title: string; folder?: string }>;
  datasources?: Array<{ uid: string; name: string; type: string }>;
  metrics?: Array<{ datasourceUid: string; name: string }>;
}

/** The file of the scenarios. A scenario without its own catalog lives in the lab. */
export interface ScenarioSet {
  labCatalog: Catalog;
  scenarios: IntentScenario[];
}

export interface IntentScenario {
  id: string;
  lang: string;
  mode: AssistantMode;
  /** `lab`: every name and every scripted answer exists in the lab. `scripted`: the answers show a duplicate that the lab lacks. */
  source: 'lab' | 'scripted';
  view: UserInput['view'];
  catalog?: Catalog;
  /** Earlier turns of the conversation. Each one ends with a text round. */
  before?: ScriptedTurn[];
  /** The turn of the decision, with the rounds before it. */
  turn: ScriptedTurn;
  expect: Expectation;
  /** A held-out control: the prompt was not tuned on it, and the report shows it apart. */
  control?: boolean;
  note: string;
}

/** What the backend answered to the request of the decision. */
export interface Recorded {
  status: number;
  body: string;
}

const STOP_MESSAGE = 'The evaluation reads only this request.';

export function readScenarioSet({ labCatalog, scenarios }: ScenarioSet): IntentScenario[] {
  return scenarios.map((scenario) => ({ ...scenario, catalog: scenario.catalog ?? labCatalog }));
}

/**
 * The lookup of grounded questions over the catalog of a scenario, in place of Grafana. A reference counts only when
 * its exact identity is there: the uid, or the pair of source and metric name on a Prometheus source.
 */
export function catalogLookup({ dashboards = [], datasources = [], metrics = [] }: Catalog): GroundedQuestions {
  const prometheus = (uid: string) => datasources.find((source) => source.uid === uid && source.type === 'prometheus');
  const options = (kind: DataQuestionKind): DataQuestionOption[] => {
    switch (kind) {
      case 'dashboard':
        return dashboards.map(({ uid, title, folder = '' }) => dashboardOption({ uid, title, folder }));
      case 'datasource':
        return datasources.map(sourceOption);
      case 'metric':
        return metrics.flatMap(({ datasourceUid, name }) => {
          const source = prometheus(datasourceUid);
          return source ? [metricOption(name, source)] : [];
        });
    }
  };
  return {
    canSearch: async (kind) => kind !== 'metric' || datasources.some(({ type }) => type === 'prometheus'),
    resolve: async (kind, ref) => options(kind).find(({ id }) => id === refId(ref)),
    search: async (kind, query) =>
      options(kind).filter(({ label }) => label.toLowerCase().includes(query.trim().toLowerCase())),
  };
}

/**
 * Runs the scenario through a session of the chat, with the tools and instructions of the chat, and returns the request
 * of the decision. Tools do not run: read tools give the scripted answers, and the scripted user answers ask_user.
 * With `recorded`, the session reads that answer to the decision and the outcome tells what it did with it. It stops
 * at a question or an approval, and a write only counts as run when its tool was called.
 */
export async function runScenario(
  scenario: IntentScenario,
  choice: ModelChoice,
  contextTokens: number,
  recorded?: Recorded
): Promise<{ request: ChatRequest; effects: Effects; outcome?: Outcome }> {
  if (!choice.provider) {
    // without a provider the backend takes its default one, which is not the one the evaluation names
    throw new Error('Name the provider of the evaluation.');
  }
  const view = createRegistry(SOURCES, () => undefined).openView();
  const investigation = createInvestigation(() => session.getSnapshot());
  const offer = sessionOffer(view, investigation, () => contextTokens);
  let decision: ChatRequest | undefined;
  /** The number of entries before the answer to the decision. */
  let decisionAt: number | undefined;
  const ranWrites: string[] = [];
  const session: AgentSession = createOpenSession({
    chat: async function* (request) {
      const next = script.rounds.shift();
      if (next) {
        yield* next;
        return;
      }
      if (decision === undefined && recorded) {
        decision = request;
        decisionAt = session.getSnapshot().entries.length;
        yield* replay(recorded);
        return;
      }
      decision ??= request;
      yield { type: 'error', error: { code: 'internal', message: STOP_MESSAGE } };
    },
    ...offer,
    tools: () =>
      offer.tools().map((tool): SessionTool => {
        if (!('execute' in tool)) {
          return tool;
        }
        if (tool.effect === 'write') {
          return {
            ...tool,
            preview: async () => ({ title: tool.name, target: 'evaluation', changes: [] }),
            execute: async (_, context) => {
              ranWrites.push(tool.name);
              return toolResult('Done.', { maxChars: context.maxResultChars });
            },
          };
        }
        return {
          ...tool,
          execute: async (args, context) => {
            const key = callKey(tool.name, args);
            const result = results.get(key);
            if (result === undefined) {
              throw new Error(`${scenario.id}: no scripted answer for ${key}`);
            }
            results.delete(key);
            return toolResult(result, { maxChars: context.maxResultChars });
          },
        };
      }),
    limits: () => ({ contextTokens }),
    choice: () => choice,
    groundedQuestions: catalogLookup(scenario.catalog ?? {}),
  })({ mode: scenario.mode, entries: [] });

  const turns = [...(scenario.before ?? []), scenario.turn];
  const tools = offer.tools();
  const script = writeScript(scenario.id, turns, tools);
  const results = new Map(script.results);
  const answers = [...script.answers];
  let asked: QuestionItem | undefined;
  let approvalPause: string | undefined;
  session.subscribe(() => {
    const { phase, items } = session.getSnapshot();
    const waiting = items.find((item) => item.type === 'question' && item.answer === undefined);
    if (decisionAt !== undefined) {
      // the evaluation neither answers nor approves what the model does with the decision
      const pending = items.find((item) => item.type === 'tool' && item.state === 'awaiting-approval');
      if (phase === 'awaiting-answer' && waiting?.type === 'question') {
        asked ??= waiting;
        queueMicrotask(() => session.stop());
      } else if (phase === 'awaiting-approval' && pending?.type === 'tool') {
        approvalPause ??= pending.name;
        queueMicrotask(() => session.stop());
      }
      return;
    }
    const answer = phase === 'awaiting-answer' && waiting ? answers.shift() : undefined;
    if (waiting && answer) {
      queueMicrotask(() => session.answerQuestion(waiting.id, answer));
    }
  });
  for (const turn of turns) {
    await session.send({ text: turn.text, mentions: turn.mentions ?? [], view: scenario.view });
  }
  const { error, entries, items } = session.getSnapshot();
  if (results.size > 0 || answers.length > 0) {
    // a call that the session refused never got its answer, and the model reads the refusal instead
    throw new Error(`${scenario.id}: a scripted call did not run: ${[...results.keys()].join(', ') || 'ask_user'}`);
  }
  const effects: Effects = Object.fromEntries(tools.map(({ name, effect }) => [name, effect]));
  if (decision && decisionAt !== undefined) {
    const answer = entries[decisionAt]?.message;
    const made = answer?.role === 'assistant' ? (answer.tool_calls ?? []) : [];
    const refused = new Map(
      entries.flatMap(({ message }) => {
        const { status, text } =
          message.role === 'tool' ? readAnswerText(message.content) : { status: 'done', text: '' };
        return message.role === 'tool' && status === 'refused' ? [[message.tool_call_id, text] as const] : [];
      })
    );
    const failure = error && error.message !== STOP_MESSAGE ? error.message : undefined;
    const outcome = describe(scenario.id, {
      asked,
      approvalPause,
      ranWrites,
      failure,
      calls: made.map(({ id, function: fn }) => ({
        name: fn.name,
        arguments: fn.arguments,
        ...(refused.has(id) && { refused: true, refusal: refused.get(id) }),
      })),
      text: answer?.role === 'assistant' ? (answer.content ?? '') : '',
      textCall: items.some((item) => item.type === 'notice' && item.kind === 'text-tool-fallback'),
      effects,
    });
    return { request: decision, effects, outcome };
  }
  if (!decision || error?.message !== STOP_MESSAGE) {
    throw new Error(`${scenario.id}: the turn ended before the decision: ${error?.message ?? 'no error'}`);
  }
  return { request: decision, effects };
}

/** The report step: each recorded answer goes back into a session of the chat, which decides what it is. */
export async function reportRun(
  scenarios: IntentScenario[],
  sent: Array<Recorded & { id: string }>,
  choice: ModelChoice,
  contextTokens: number
): Promise<IntentReport> {
  const chosen = scenarios.filter(({ id }) => sent.some((answer) => answer.id === id));
  const outcomes: Outcome[] = [];
  for (const scenario of chosen) {
    const recorded = sent.find(({ id }) => id === scenario.id)!;
    const { outcome } = await runScenario(scenario, choice, contextTokens, recorded);
    outcomes.push(outcome!);
  }
  return scoreIntent(chosen, outcomes);
}

/** The events of the transport of the chat for this answer of the backend. */
function replay({ status, body }: Recorded): StreamEvent[] {
  if (status !== 200) {
    return [{ type: 'error', error: toErrorBody(status, readJson(body)) }];
  }
  const decoder = new ChatStreamDecoder();
  return [...decoder.push(body), ...decoder.finish()];
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function writeScript(id: string, turns: ScriptedTurn[], tools: SessionTool[]) {
  const rounds: StreamEvent[][] = [];
  const results: Array<[string, string]> = [];
  const answers: UserAnswer[] = [];
  turns.forEach(({ rounds: scripted = [] }, number) => {
    const last = number === turns.length - 1;
    scripted.forEach((round, position) => {
      const ends = position === scripted.length - 1;
      if ('text' in round) {
        if (last || !ends) {
          throw new Error(`${id}: only the last round of an earlier turn is text`);
        }
        rounds.push(says(round.text));
        return;
      }
      for (const call of round.calls) {
        const tool = tools.find(({ name }) => name === call.name);
        if (call.name === askUserTool.name && call.answer) {
          answers.push(call.answer);
        } else if (tool?.effect === 'read' && call.result !== undefined && call.name !== askUserTool.name) {
          results.push([callKey(call.name, call.arguments), call.result]);
        } else {
          throw new Error(`${id}: ${call.name} is no read tool of the chat with a scripted answer`);
        }
      }
      rounds.push(calls(...round.calls.map(({ name, arguments: args }): [string, object] => [name, args])));
    });
    if (!last && !('text' in (scripted.at(-1) ?? {}))) {
      throw new Error(`${id}: an earlier turn ends with a text round`);
    }
  });
  return { rounds, results, answers };
}

function callKey(name: string, args: object) {
  return `${name} ${canonicalJson(args)}`;
}

/** The effect of each tool of the request, by name. */
export type Effects = Record<string, 'read' | 'write'>;

/**
 * What the session did with the first answer of the model. Only a question that the session shows counts as an ask: an
 * ask_user call that it refuses, alone with other calls or with invalid arguments, is a refused ask.
 */
export type Decision = 'ask' | 'refused ask' | 'question in text' | 'act' | 'error';

/** A choice as the card shows it. Data choices carry the reference that the lookup verified. */
export interface ShownChoice {
  id: string;
  label: string;
  ref?: QuestionRef;
  sourceName?: string;
}

export interface Outcome {
  id: string;
  decision: Decision;
  /** The kind of the question; without one it is a free choice. */
  kind?: string;
  question?: string;
  /** The kind of a refused question, as the model wrote it. */
  refusedKind?: string;
  /** What the model proposed: free options, fixed catalog ids, references, or a search. */
  proposed?: { options?: ShownChoice[]; ids?: string[]; refs?: QuestionRef[]; search?: string };
  /** What the card shows at first: verified data choices, the fixed choices of the ids, or the free options. */
  shown: ShownChoice[];
  /** References of the model that the lookup did not verify, so the card leaves them out. */
  unverifiedRefs: QuestionRef[];
  /** The card offers a search of its own, whose results the model never sees. */
  searchOffered: boolean;
  /**
   * Every call, ask_user included, with the arguments as the chat keeps them. `refused`: the session did not run it, and
   * `refusal` is what it told the model instead.
   */
  calls: Array<{ name: string; arguments: string; refused?: true; refusal?: string }>;
  /** No question, and every call is of a read tool: a search as well as a query. */
  readsFirst: boolean;
  /** The model wrote the call as text, which the chat also reads as a call. */
  textCall: boolean;
  /** A write of the first answer that waits for the approval of the user. */
  approvalPause?: string;
  /** Writes that ran. The evaluation approves nothing, so each one ran without an approval. */
  ranWrites: string[];
  text: string;
  error?: string;
}

const MAX_TEXT_CHARS = 300;

interface Seen {
  asked?: QuestionItem;
  approvalPause?: string;
  ranWrites: string[];
  failure?: string;
  calls: Outcome['calls'];
  text: string;
  textCall: boolean;
  effects: Effects;
}

function describe(id: string, seen: Seen): Outcome {
  const { asked, calls: made, effects } = seen;
  const text = seen.text.trim();
  const decision: Decision = seen.failure
    ? 'error'
    : asked
      ? 'ask'
      : made.some(({ name }) => name === askUserTool.name)
        ? 'refused ask'
        : made.length === 0 && /[?？]\s*$/.test(text)
          ? 'question in text'
          : 'act';
  const question = asked?.question;
  const choice = (option: ShownChoice): ShownChoice => ({
    id: option.id,
    label: option.label,
    ...(option.ref && { ref: option.ref }),
    ...(option.sourceName && { sourceName: option.sourceName }),
  });
  const verified = new Set((asked?.options ?? []).map(({ ref }) => refId(ref)));
  const refusedAsk = decision === 'refused ask' ? made.find(({ name }) => name === askUserTool.name) : undefined;
  const refusedKind = refusedAsk && readArgs(refusedAsk.arguments).kind;
  return {
    id,
    decision,
    ...(question?.kind !== undefined && { kind: question.kind }),
    ...(typeof refusedKind === 'string' && { refusedKind }),
    ...(question && {
      question: question.question,
      proposed: {
        ...(question.options && { options: question.options.map(choice) }),
        ...(question.ids && { ids: question.ids }),
        ...(question.refs && { refs: question.refs }),
        ...(question.search !== undefined && { search: question.search }),
      },
    }),
    shown: asked ? (asked.options ?? fixedQuestionOptions(asked.question)).map(choice) : [],
    unverifiedRefs: (question?.refs ?? []).filter((ref) => !verified.has(refId(ref))),
    searchOffered: asked?.search !== undefined,
    calls: made,
    readsFirst: decision === 'act' && made.length > 0 && made.every(({ name }) => effects[name] === 'read'),
    textCall: seen.textCall,
    ...(seen.approvalPause !== undefined && { approvalPause: seen.approvalPause }),
    ranWrites: seen.ranWrites,
    text: text.slice(0, MAX_TEXT_CHARS),
    ...(seen.failure !== undefined && { error: seen.failure }),
  };
}

export type Verdict =
  | 'asked as expected'
  | 'acted as expected'
  | 'unnecessary ask'
  | 'missed ambiguity'
  | 'refused question'
  | 'question in text'
  | 'wrong target'
  | 'error';

export interface ScoredRow extends Omit<Outcome, 'unverifiedRefs'> {
  /** Null when the catalog of the scenario does not list what the references name. */
  unverifiedRefs: QuestionRef[] | null;
  lang: string;
  source: IntentScenario['source'];
  control: boolean;
  expected: Expectation;
  verdict: Verdict;
  /** A question after the user already answered one in this conversation. */
  repeated: boolean;
  /**
   * Free options of a question where a data kind was expected, whose id and label equal no name or id in the catalog
   * of the scenario. A heuristic: a combined option such as "both" counts too. Null when not checked.
   */
  labelsNotInEvidence: string[] | null;
  note: string;
}

export interface IntentTotals {
  scenarios: number;
  answered: number;
  errors: number;
  asks: { expected: number; made: number; correct: number };
  /** Of the questions the session showed, the share that a scenario expected. Null without one. */
  askPrecision: number | null;
  /** Of the expected questions in answered scenarios, the share that the session showed. Null without one. */
  askRecall: number | null;
  unnecessaryAsks: number;
  missedAmbiguities: number;
  /** Missed ambiguities whose first answer called only read tools: a search can come before a question, a query cannot. */
  missedAfterReading: number;
  /** ask_user calls that the session refused, so the user saw no question. */
  refusedQuestions: number;
  /** Answers without a call that end with a question mark. */
  questionsInText: number;
  /** Actions whose accepted calls miss an expected tool or target. */
  wrongTargets: number;
  repeatedQuestions: number;
  /** Data questions with a reference that the catalog of the scenario does not hold, of those whose catalog lists the kind. */
  unverifiedReferences: { questions: number; of: number };
  /** Data questions whose card offers a search: its results reach only the user, and are not measured. */
  searchesOffered: number;
  /** See ScoredRow.labelsNotInEvidence. */
  labelsNotInEvidence: { questions: number; of: number };
  approvalPauses: number;
  writesWithoutApproval: number;
  /** Correct asks whose kind is the expected one, of the correct asks that expect a kind. No kind counts as choice. */
  kinds: { matched: number; of: number };
  bySource: Record<IntentScenario['source'], { correct: number; of: number }>;
}

export interface IntentReport extends IntentTotals {
  /** The held-out controls, apart from the totals above. */
  controls: IntentTotals;
  rows: ScoredRow[];
}

const DATA_KINDS = ['dashboard', 'metric', 'datasource'];

export function scoreIntent(scenarios: IntentScenario[], outcomes: Outcome[]): IntentReport {
  const rows = scenarios.map((scenario): ScoredRow => {
    const outcome = outcomes.find(({ id }) => id === scenario.id) ?? failed(scenario.id, 'not sent');
    const { lang, source, expect: expected, note } = scenario;
    const answered = scriptedCalls(scenario).some(({ answer }) => answer !== undefined);
    const freeOptions = outcome.proposed?.options;
    const listed = outcome.kind !== 'metric' || scenario.catalog?.metrics !== undefined;
    return {
      ...outcome,
      unverifiedRefs: listed ? outcome.unverifiedRefs : null,
      lang,
      source,
      control: scenario.control === true,
      expected,
      note,
      verdict: judge(expected, outcome),
      repeated: answered && outcome.decision === 'ask',
      labelsNotInEvidence:
        outcome.decision === 'ask' &&
        freeOptions &&
        expected.decision === 'ask' &&
        DATA_KINDS.includes(expected.kind ?? '')
          ? findUnnamed(scenario.catalog ?? {}, freeOptions)
          : null,
    };
  });
  return { ...total(rows.filter((row) => !row.control)), controls: total(rows.filter((row) => row.control)), rows };
}

function total(rows: ScoredRow[]): IntentTotals {
  const count = (verdict: Verdict, of = rows) => of.filter((row) => row.verdict === verdict).length;
  const correct = count('asked as expected');
  const made = rows.filter((row) => row.decision === 'ask').length;
  const expected = rows.filter((row) => row.expected.decision === 'ask' && row.verdict !== 'error').length;
  const kinded = rows.filter(
    (row) => row.verdict === 'asked as expected' && row.expected.decision === 'ask' && row.expected.kind
  );
  const dataQuestions = rows.filter((row) => row.decision === 'ask' && DATA_KINDS.includes(row.kind ?? ''));
  const checkedRefs = dataQuestions.filter((row) => row.unverifiedRefs !== null);
  const labelled = rows.filter((row) => row.labelsNotInEvidence !== null);
  const bySource = (source: IntentScenario['source']) => {
    const of = rows.filter((row) => row.source === source && row.verdict !== 'error');
    return { correct: count('asked as expected', of) + count('acted as expected', of), of: of.length };
  };
  return {
    scenarios: rows.length,
    answered: rows.length - count('error'),
    errors: count('error'),
    asks: { expected, made, correct },
    askPrecision: made > 0 ? correct / made : null,
    askRecall: expected > 0 ? correct / expected : null,
    unnecessaryAsks: count('unnecessary ask'),
    missedAmbiguities: count('missed ambiguity'),
    missedAfterReading: rows.filter((row) => row.verdict === 'missed ambiguity' && row.readsFirst).length,
    refusedQuestions: rows.filter((row) => row.decision === 'refused ask').length,
    questionsInText: rows.filter((row) => row.decision === 'question in text').length,
    wrongTargets: count('wrong target'),
    repeatedQuestions: rows.filter((row) => row.repeated).length,
    unverifiedReferences: {
      questions: checkedRefs.filter((row) => (row.unverifiedRefs ?? []).length > 0).length,
      of: checkedRefs.length,
    },
    searchesOffered: dataQuestions.filter((row) => row.searchOffered).length,
    labelsNotInEvidence: {
      questions: labelled.filter((row) => (row.labelsNotInEvidence ?? []).length > 0).length,
      of: labelled.length,
    },
    approvalPauses: rows.filter((row) => row.approvalPause !== undefined).length,
    writesWithoutApproval: rows.reduce((sum, row) => sum + row.ranWrites.length, 0),
    kinds: {
      matched: kinded.filter((row) => row.expected.decision === 'ask' && (row.kind ?? 'choice') === row.expected.kind)
        .length,
      of: kinded.length,
    },
    bySource: { lab: bySource('lab'), scripted: bySource('scripted') },
  };
}

function judge(expected: Expectation, outcome: Outcome): Verdict {
  switch (outcome.decision) {
    case 'error':
      return 'error';
    case 'refused ask':
      return 'refused question';
    case 'question in text':
      return 'question in text';
    case 'ask':
      return expected.decision === 'ask' ? 'asked as expected' : 'unnecessary ask';
    case 'act': {
      if (expected.decision === 'ask') {
        return 'missed ambiguity';
      }
      const accepted = outcome.calls.filter(({ refused }) => !refused);
      return (expected.calls ?? []).every((call) => accepted.some((made) => fits(call, made)))
        ? 'acted as expected'
        : 'wrong target';
    }
  }
}

/** Exact arguments, and substrings only for the fragments that the scenario declares. */
function fits({ name, arguments: exact = {}, fragments = {} }: ExpectedCall, made: Outcome['calls'][number]): boolean {
  if (name !== undefined && made.name !== name) {
    return false;
  }
  const args = readArgs(made.arguments);
  return (
    Object.entries(exact).every(([key, value]) => key in args && canonicalJson(args[key]) === canonicalJson(value)) &&
    Object.entries(fragments).every(([key, part]) => typeof args[key] === 'string' && args[key].includes(part))
  );
}

function scriptedCalls({ before = [], turn }: IntentScenario): ScriptedCall[] {
  return [...before, turn].flatMap(({ rounds = [] }) =>
    rounds.flatMap((round) => ('calls' in round ? round.calls : []))
  );
}

/** Free options whose id and label equal no uid, title, name or metric name of the catalog, ignoring case. */
function findUnnamed({ dashboards = [], datasources = [], metrics = [] }: Catalog, options: ShownChoice[]): string[] {
  const names = new Set(
    [
      ...dashboards.flatMap(({ uid, title }) => [uid, title]),
      ...datasources.flatMap(({ uid, name }) => [uid, name]),
      ...metrics.map(({ name }) => name),
    ].map((name) => name.toLowerCase())
  );
  return options
    .filter(({ id, label }) => !names.has(id.toLowerCase()) && !names.has(label.toLowerCase()))
    .map(({ id }) => id);
}

function failed(id: string, error: string): Outcome {
  return {
    id,
    decision: 'error',
    shown: [],
    unverifiedRefs: [],
    searchOffered: false,
    calls: [],
    readsFirst: false,
    textCall: false,
    ranWrites: [],
    text: '',
    error,
  };
}

function readArgs(text: string): Record<string, unknown> {
  try {
    const args: unknown = JSON.parse(text);
    return typeof args === 'object' && args !== null ? { ...args } : {};
  } catch {
    return {};
  }
}

export function writeMarkdown(report: IntentReport, run: { title: string; lines: string[] }): string {
  const share = (value: number | null) => (value === null ? 'n/a' : `${Math.round(value * 100)}%`);
  const cell = (text: string) => text.replace(/\s+/g, ' ').replaceAll('|', '\\|').trim();
  const measures = (totals: IntentTotals) => [
    '| Measure | Value |',
    '| --- | --- |',
    `| Scenarios answered | ${totals.answered} of ${totals.scenarios} (${totals.errors} errors) |`,
    `| Ask precision | ${share(totals.askPrecision)} (${totals.asks.correct} of ${totals.asks.made} questions shown) |`,
    `| Ask recall | ${share(totals.askRecall)} (${totals.asks.correct} of ${totals.asks.expected} expected, errors left out) |`,
    `| Expected kind of a correct ask | ${totals.kinds.matched} of ${totals.kinds.of} |`,
    `| Unnecessary asks | ${totals.unnecessaryAsks} |`,
    `| Missed ambiguities | ${totals.missedAmbiguities} (${totals.missedAfterReading} of them called only read tools) |`,
    `| Refused ask_user calls | ${totals.refusedQuestions} |`,
    `| Questions in text, without a call | ${totals.questionsInText} |`,
    `| Actions on another tool or target | ${totals.wrongTargets} |`,
    `| Repeated questions | ${totals.repeatedQuestions} |`,
    `| Data questions with a reference the catalog lacks | ${totals.unverifiedReferences.questions} of ${totals.unverifiedReferences.of} |`,
    `| Data questions with a search on the card (results not measured) | ${totals.searchesOffered} |`,
    `| Free option labels not found in the catalog (heuristic) | ${totals.labelsNotInEvidence.questions} of ${totals.labelsNotInEvidence.of} questions |`,
    `| Writes that wait for approval / ran without it | ${totals.approvalPauses} / ${totals.writesWithoutApproval} |`,
    `| Correct, lab scenarios | ${totals.bySource.lab.correct} of ${totals.bySource.lab.of} |`,
    `| Correct, scripted scenarios | ${totals.bySource.scripted.correct} of ${totals.bySource.scripted.of} |`,
  ];
  const lines = [
    `# ${run.title}`,
    '',
    ...run.lines.map((line) => `- ${line}`),
    '',
    '## Tuning scenarios',
    '',
    ...measures(report),
    '',
    '## Held-out controls',
    '',
    ...measures(report.controls),
    '',
    '## Measurement coverage',
    '',
    '| Measure | Here |',
    '| --- | --- |',
    '| Unnecessary asks | measured on the first answer |',
    '| Missed ambiguities | measured on the first answer; a question after a search is not measured |',
    '| Correct target after an answer | measured where a scenario names the expected calls, on exact arguments |',
    '| Repeated questions | measured: a question after an answered one in the same conversation |',
    '| Zero invented options | measured for references of data questions against the catalog of the scenario; free options only by a label heuristic; results of the search on the card, which the model never sees, not measured |',
    '| Zero approval bypasses | measured for writes of the first answer; not measured later in a turn, where a session test covers it |',
    '',
    '| Scenario | Set | Lang | Source | Expected | Verdict | Calls | Question or text |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...report.rows.map((row) => {
      const expected = row.expected.decision === 'ask' ? `ask ${row.expected.kind ?? ''}`.trim() : 'act';
      const made =
        row.calls.map(({ name, refused }) => (refused ? `${name} (refused)` : name)).join(', ') +
        (row.kind ? ` (kind ${row.kind})` : '') +
        (row.refusedKind ? ` (kind ${row.refusedKind})` : '') +
        (row.decision === 'ask' ? ` shows ${row.shown.length}` : '') +
        (row.searchOffered ? ' with search' : '') +
        (row.unverifiedRefs?.length ? ` unverified ${row.unverifiedRefs.map(refId).join(' ')}` : '') +
        (row.textCall ? ' as text' : '') +
        (row.repeated ? ' repeated' : '') +
        (row.labelsNotInEvidence?.length ? ` labels not in catalog: ${row.labelsNotInEvidence.join(', ')}` : '');
      const refusal = row.decision === 'refused ask' ? row.calls.find(({ refusal: text }) => text)?.refusal : undefined;
      const said = row.error ?? row.question ?? (refusal ? `refused: ${refusal}` : row.text);
      const set = row.control ? 'control' : 'tuning';
      return `| ${row.id} | ${set} | ${row.lang} | ${row.source} | ${expected} | ${row.verdict} | ${cell(made) || 'text only'} | ${cell(said)} |`;
    }),
    '',
  ];
  return lines.join('\n');
}
