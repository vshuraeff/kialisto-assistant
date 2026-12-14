import { findMismatch } from '../agent/schema';
import type { JsonSchema, ObjectSchema, ToolCall } from '../contracts';
import { arrayOf, jsonObject, nonEmptyString, object, oneOf, positiveInteger } from '../contracts/parse';

const PROPOSE = 'investigation_propose';
const OBSERVE = 'investigation_observe';
const FINISH = 'investigation_finish';
const MAX_STATEMENTS = 12;
const MAX_SOURCES = 8;
const sides = ['supports', 'refutes'] as const;

export interface Statement {
  text: string;
  sources: number[];
}

export type Observation = Statement & { relation: (typeof sides)[number] };

export type Action =
  | { name: typeof PROPOSE; args: { text: string } }
  | { name: typeof OBSERVE; args: Observation & { hypothesis: number } }
  | { name: typeof FINISH; args: { statements: Statement[] } };

function shape(properties: Record<string, JsonSchema>): ObjectSchema {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

const text = { type: 'string', minLength: 1, maxLength: 400 };
const number = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const sources = { type: 'array', items: number, minItems: 1, maxItems: MAX_SOURCES };

export const actionDefinitions = {
  [PROPOSE]: {
    description:
      'Propose a hypothesis to investigate. Returns its hypothesis number and the available evidence numbers.',
    parameters: shape({ text }),
  },
  [OBSERVE]: {
    description: 'Record an observation that supports or refutes a hypothesis. Cite the evidence by its numbers.',
    parameters: shape({ hypothesis: number, relation: { enum: [...sides] }, text, sources }),
  },
  [FINISH]: {
    description: 'Finish the report. Cite one or more evidence numbers for every statement.',
    parameters: shape({
      statements: { type: 'array', items: shape({ text, sources }), minItems: 1, maxItems: MAX_STATEMENTS },
    }),
  },
};

export function isActionName(name: string): name is Action['name'] {
  return Object.hasOwn(actionDefinitions, name);
}

const statementShape = { text: nonEmptyString, sources: arrayOf(positiveInteger) };
const parseProposal = object({ text: nonEmptyString });
const parseObservation = object({ ...statementShape, hypothesis: positiveInteger, relation: oneOf(sides) });
const parseFinish = object({ statements: arrayOf(object(statementShape)) });

export function readAction(call: ToolCall['function']): Action | undefined {
  const { name } = call;
  if (!isActionName(name)) {
    return undefined;
  }
  try {
    const args = jsonObject(JSON.parse(call.arguments));
    if (findMismatch(args, actionDefinitions[name].parameters)) {
      return undefined;
    }
    switch (name) {
      case PROPOSE:
        return { name, args: parseProposal(args) };
      case OBSERVE:
        return { name, args: parseObservation(args) };
      case FINISH:
        return { name, args: parseFinish(args) };
    }
  } catch {
    // an imported result whose call does not parse cannot change the investigation
    return undefined;
  }
}

export function actionProblem(
  state: { hypotheses: Map<number, { text: string; status: string }>; evidence: Map<number, unknown> },
  action: Action,
  replayRemoved?: ReadonlySet<number>
): string | undefined {
  if (action.name === PROPOSE) {
    const text = normalizeHypothesis(action.args.text);
    if (!text) {
      return 'Write a hypothesis.';
    }
    for (const [number, hypothesis] of state.hypotheses) {
      if (normalizeHypothesis(hypothesis.text) === text) {
        return `Hypothesis ${number} already exists (${hypothesis.status}).`;
      }
    }
    return undefined;
  }
  if (action.name === OBSERVE) {
    const hypothesis = state.hypotheses.get(action.args.hypothesis);
    if (!hypothesis) {
      return 'Use the number of a hypothesis that has already been proposed.';
    }
    if (!replayRemoved && hypothesis.status === 'rejected') {
      return 'The user rejected that hypothesis. Only the user can reopen it.';
    }
  }
  const statements = action.name === FINISH ? action.args.statements : [action.args];
  if (statements.length === 0 || statements.length > MAX_STATEMENTS) {
    return `Provide 1 to ${MAX_STATEMENTS} statements.`;
  }
  for (const { text, sources } of statements) {
    if (!text.trim()) {
      return 'Write the observation or statement.';
    }
    if (
      sources.length === 0 ||
      sources.length > MAX_SOURCES ||
      new Set(sources).size !== sources.length ||
      sources.some((id) => !state.evidence.has(id) && !replayRemoved?.has(id))
    ) {
      return `Cite 1 to ${MAX_SOURCES} distinct available evidence numbers for each statement.`;
    }
  }
  return undefined;
}

export function normalizeHypothesis(text: string) {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}
