import { answers, readAnswerText } from '../agent/messages';
import type { ChatMessage, ConversationEntry, HypothesisDecision, ToolCall, ToolDisplay } from '../contracts';
import { actionProblem, isActionName, readAction, type Observation, type Statement } from './actions';

export const ACCEPTED_UPDATE = 'Investigation update accepted.';

export interface InvestigationHypothesis {
  /** The number the user sees and the model uses: 1, 2, ... in proposal order, whatever the slot of the result was. */
  number: number;
  entryId: string;
  text: string;
  status: 'open' | 'supported' | 'refuted' | 'contested' | 'rejected';
  decision?: HypothesisDecision;
  observations: Observation[];
}

export interface InvestigationEvidence {
  number: number;
  entryId: string;
  tool: string;
  args: string;
  text: string;
  display?: ToolDisplay;
}

export interface Investigation {
  complete: boolean;
  hypotheses: Map<number, InvestigationHypothesis>;
  evidence: Map<number, InvestigationEvidence>;
  removedEvidence: Set<number>;
  statements: Statement[];
}

type ToolMessage = Extract<ChatMessage, { role: 'tool' }>;

export interface StoredCall {
  index: number;
  assistantIndex: number;
  number: number;
  entry: ConversationEntry;
  message: ToolMessage;
  call: ToolCall['function'];
}

/** The slot counts every result slot, even a slot which is never completed. It keys evidence and stays internal for hypotheses. */
export function storedCalls(entries: ConversationEntry[]): Map<number, StoredCall> {
  const callIds = new Map<string, number>();
  const resultIds = new Map<string, number>();
  const entryIds = new Set<string>();
  const duplicateEntries = new Set<string>();
  for (const { id, message } of entries) {
    if (entryIds.has(id)) {
      duplicateEntries.add(id);
    }
    entryIds.add(id);
    if (message.role === 'assistant') {
      for (const { id } of message.tool_calls ?? []) {
        count(callIds, id);
      }
    } else if (message.role === 'tool') {
      count(resultIds, message.tool_call_id);
    }
  }

  const matches = new Map<number, StoredCall>();
  let open = new Map<string, ToolCall['function']>();
  let assistantIndex = -1;
  let number = 0;
  for (const [index, entry] of entries.entries()) {
    const { message } = entry;
    if (message.role !== 'tool') {
      open = new Map(message.role === 'assistant' ? message.tool_calls?.map((call) => [call.id, call.function]) : []);
      assistantIndex = index;
      continue;
    }
    number++;
    const id = message.tool_call_id;
    const call = open.get(id);
    if (
      call &&
      callIds.get(id) === 1 &&
      resultIds.get(id) === 1 &&
      !duplicateEntries.has(entry.id) &&
      !duplicateEntries.has(entries[assistantIndex].id)
    ) {
      matches.set(index, { index, assistantIndex, number, entry, message, call });
    }
  }
  return matches;
}

function count(counts: Map<string, number>, id: string) {
  counts.set(id, (counts.get(id) ?? 0) + 1);
}

export function nextHypothesisNumber(hypotheses: ReadonlyMap<number, unknown>): number {
  return Math.max(0, ...hypotheses.keys()) + 1;
}

// the number the model was told is stored in the result; results saved before hypotheses had their own number
// told the slot, and the same line carries it, so old observe calls still find their hypothesis
function toldNumber(text: string): number | undefined {
  const [, number] = /^Hypothesis (\d+) is open\.$/.exec(text.split('\n', 2)[1] ?? '') ?? [];
  return number ? Number(number) : undefined;
}

/** Replay only paired, completed results. Cite results that already exist at the point of each update. */
export function readInvestigation(
  entries: ConversationEntry[],
  before = entries.length,
  matches = storedCalls(entries)
): Investigation {
  const state: Investigation = {
    complete: false,
    hypotheses: new Map(),
    evidence: new Map(),
    removedEvidence: new Set(),
    statements: [],
  };
  const observations: Observation[] = [];
  let report: Statement[] | undefined;
  let reportPosition = 0;
  let finishedThisTurn = false;

  for (const [index, { message }] of entries.slice(0, before).entries()) {
    if (message.role === 'user') {
      state.complete = false;
      finishedThisTurn = false;
    } else if (message.role === 'assistant' && !message.tool_calls?.length && message.content?.trim()) {
      state.complete = finishedThisTurn;
    }
    const matched = matches.get(index);
    if (!matched) {
      continue;
    }
    const { number, call, entry } = matched;
    const answer = readAnswerText(matched.message.content);
    if (answer.status !== 'done' || answer.text.startsWith(answers.alreadyDone)) {
      continue;
    }
    if (!isActionName(call.name)) {
      if (answer.text === answers.removedPanel) {
        state.removedEvidence.add(number);
        continue;
      }
      state.evidence.set(number, {
        number,
        entryId: entry.id,
        tool: call.name,
        args: call.arguments,
        text: answer.text,
        display: entry.display,
      });
      continue;
    }
    if (answer.text.split('\n', 1)[0] !== ACCEPTED_UPDATE) {
      continue;
    }
    const action = readAction(call);
    // Later decisions and panel removals leave previously accepted updates intact.
    if (!action || actionProblem(state, action, state.removedEvidence)) {
      continue;
    }
    state.complete = false;
    finishedThisTurn = action.name === 'investigation_finish';
    switch (action.name) {
      case 'investigation_propose':
        const own = toldNumber(answer.text) ?? number;
        state.hypotheses.set(own, {
          number: own,
          entryId: entry.id,
          text: action.args.text,
          status: hypothesisStatus(entry.userDecision, []),
          decision: entry.userDecision,
          observations: [],
        });
        break;
      case 'investigation_observe': {
        const { hypothesis: id, ...observation } = action.args;
        const hypothesis = state.hypotheses.get(id);
        if (hypothesis) {
          hypothesis.observations.push(observation);
          hypothesis.status = hypothesisStatus(hypothesis.decision, hypothesis.observations);
          observations.push(observation);
        }
        break;
      }
      case 'investigation_finish':
        report = action.args.statements;
        reportPosition = observations.length;
        break;
    }
  }
  state.statements = report ? [...report, ...observations.slice(reportPosition)] : observations;
  return state;
}

function hypothesisStatus(
  decision: HypothesisDecision | undefined,
  observations: Observation[]
): InvestigationHypothesis['status'] {
  if (decision === 'rejected') {
    return 'rejected';
  }
  const supported = observations.some(({ relation }) => relation === 'supports');
  const refuted = observations.some(({ relation }) => relation === 'refutes');
  return supported ? (refuted ? 'contested' : 'supported') : refuted ? 'refuted' : 'open';
}
