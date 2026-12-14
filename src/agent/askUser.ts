import type { AssistantTool, ObjectSchema, TimeRange } from '../contracts';
import { isObject, tolerant } from '../contracts/parse';
import type { Visualization } from '../tools/dashboard/description';
import { dataBlock } from './messages';
import { findMismatch } from './schema';

export interface QuestionOption {
  id: string;
  label: string;
  hint?: string;
  sketch?: string;
  ref?: QuestionRef;
}

const DATA_KINDS = ['dashboard', 'metric', 'datasource'] as const;
export type DataQuestionKind = (typeof DATA_KINDS)[number];
export type QuestionRef = { uid: string } | { datasourceUid: string; name: string };
export type DataQuestionOption = QuestionOption & { ref: QuestionRef; sourceName?: string };
export type QuestionSearch = (query: string, signal: AbortSignal) => Promise<DataQuestionOption[]>;

export interface GroundedQuestions {
  canSearch(kind: DataQuestionKind, signal: AbortSignal): Promise<boolean>;
  search(
    kind: DataQuestionKind,
    query: string,
    timeRange: TimeRange,
    signal: AbortSignal
  ): Promise<DataQuestionOption[]>;
  resolve(
    kind: DataQuestionKind,
    ref: QuestionRef,
    timeRange: TimeRange,
    signal: AbortSignal,
    details: boolean
  ): Promise<DataQuestionOption | undefined>;
}

export interface UserQuestion {
  question: string;
  options?: QuestionOption[];
  multiple?: boolean;
  recommended?: string;
  kind?: 'choice' | DataQuestionKind | 'visualization' | 'time_range';
  refs?: QuestionRef[];
  search?: string;
  ids?: string[];
}

export type UserAnswer = { ids: readonly string[] } | { refs: readonly QuestionRef[] } | { text: string };

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
export const MAX_QUESTION_SELECTIONS = 5;
export const VISIBLE_SEARCH_RESULTS = 4;

const VISUALIZATION_CHOICES: Record<Visualization, Omit<QuestionOption, 'id'>> = {
  timeseries: { label: 'Trend over time', sketch: 'M2 19 8 13l5 3 5-9 4 2' },
  stat: { label: 'Latest value', sketch: 'M8 7l3-3v15m-4 0h8' },
  gauge: { label: 'Value against a target', sketch: 'M3 18a9 9 0 1 1 18 0m-9-2 5-6' },
  bargauge: { label: 'Values as horizontal bars', sketch: 'M3 6h15M3 12h9M3 18h18' },
  barchart: { label: 'Compare groups', sketch: 'M3 20h18M6 17v-5m6 5V5m6 12V9' },
  piechart: { label: 'Share of a whole', sketch: 'M12 3v9h9a9 9 0 1 1-9-9Zm3 0v6h6a9 9 0 0 0-6-6Z' },
  table: { label: 'Compare rows', sketch: 'M3 5h18v14H3ZM3 10h18M3 15h18M10 5v14' },
  logs: { label: 'Log entries', sketch: 'M3 5h2m3 0h13M3 12h2m3 0h10M3 19h2m3 0h13' },
  heatmap: {
    label: 'How values are distributed',
    sketch: 'M3 4h4v4H3Zm7 0h4v4h-4Zm0 7h4v4h-4Zm7 0h4v4h-4Zm0 7h4v3h-4Z',
  },
  'state-timeline': { label: 'State changes over time', sketch: 'M3 5h8v5H3Zm10 0h8v5h-8ZM3 14h4v5H3Zm6 0h12v5H9Z' },
  text: { label: 'Text or notes', sketch: 'M5 5h14m-7 0v14m-4 0h8' },
  geomap: { label: 'Geographic map', sketch: 'M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3ZM9 3v15m6-12v15' },
  histogram: { label: 'Value frequencies' },
  'status-history': { label: 'Status history' },
  candlestick: { label: 'Open, high, low and close' },
  trend: { label: 'Trend along a numeric field' },
  xychart: { label: 'Compare numeric axes' },
  nodeGraph: { label: 'Nodes and connections' },
  flamegraph: { label: 'Profile flame graph' },
  traces: { label: 'Trace spans' },
  logstable: { label: 'Logs table (hidden)' },
  canvas: { label: 'Canvas' },
  debug: { label: 'Debug (alpha)' },
  alertlist: { label: 'Alert list' },
  annolist: { label: 'Annotations list' },
  dashlist: { label: 'Dashboard list' },
  news: { label: 'News feed' },
  live: { label: 'Live (alpha)' },
};

const TIME_CHOICES: Record<string, { label: string; from?: string }> = {
  current: { label: 'Current range' },
  last_hour: { label: 'Last hour', from: 'now-1h' },
  last_6_hours: { label: 'Last 6 hours', from: 'now-6h' },
  last_day: { label: 'Last day', from: 'now-1d' },
  last_week: { label: 'Last week', from: 'now-1w' },
};

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const refText = { type: 'string', minLength: 1, maxLength: 300 };
const parameters: ObjectSchema = {
  type: 'object',
  properties: {
    question: {
      type: 'string',
      minLength: 1,
      maxLength: 300,
      description: 'One sentence in the user’s language.',
    },
    options: {
      type: 'array',
      description: 'For choice only.',
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      items: {
        type: 'object',
        required: ['id', 'label'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1 },
          label: { type: 'string', minLength: 1, maxLength: 80 },
          hint: { type: 'string', maxLength: 140 },
        },
      },
    },
    multiple: { type: 'boolean' },
    recommended: { type: 'string', description: 'Preferred choice ID.' },
    kind: { type: 'string', enum: ['choice', ...DATA_KINDS, 'visualization', 'time_range'] },
    refs: {
      type: 'array',
      maxItems: MAX_OPTIONS,
      description: 'Dashboard/datasource [{"uid":"object-a"}], metric [{"datasourceUid":"source-a","name":"up"}].',
      items: {
        type: 'object',
        properties: { uid: refText, datasourceUid: refText, name: refText },
        additionalProperties: false,
      },
    },
    search: {
      type: 'string',
      maxLength: 120,
      description: 'Instead of refs, e.g. "traffic".',
    },
    ids: {
      type: 'array',
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      items: { type: 'string', enum: [...Object.keys(VISUALIZATION_CHOICES), ...Object.keys(TIME_CHOICES)] },
      description: 'Catalog IDs, e.g. ["timeseries","stat"] or ["current","last_day"].',
    },
  },
  required: ['question'],
  additionalProperties: false,
};

const EXAMPLES: Record<string, object> = {
  choice: {
    question: 'Compare totals or rates?',
    options: [
      { id: 'totals', label: 'Totals' },
      { id: 'rates', label: 'Rates' },
    ],
  },
  dashboard: { question: 'Which dashboard?', kind: 'dashboard', refs: [{ uid: 'dash-a' }, { uid: 'dash-b' }] },
  datasource: { question: 'Which data source?', kind: 'datasource', refs: [{ uid: 'source-a' }, { uid: 'source-b' }] },
  metric: {
    question: 'Which source for up?',
    kind: 'metric',
    refs: [
      { datasourceUid: 'source-a', name: 'up' },
      { datasourceUid: 'source-b', name: 'up' },
    ],
  },
  visualization: { question: 'Which chart?', kind: 'visualization', ids: ['timeseries', 'stat'] },
  time_range: { question: 'Which range?', kind: 'time_range', ids: ['current', 'last_day'] },
};

export const askUserTool = {
  name: 'ask_user',
  effect: 'read',
  description: `Call alone after discovery. Dashboard example: ${JSON.stringify(EXAMPLES.dashboard)}. For the same metric across sources, use kind metric with one {datasourceUid,name} per source. A choice gives no write approval.`,
  parameters,
} as const;

export type SessionTool = AssistantTool | typeof askUserTool;

export function isQuestionTool(tool: Pick<AssistantTool, 'name'>): boolean {
  return tool.name === askUserTool.name && !('execute' in tool);
}

export const notAnswered = 'The user did not answer.';

export function questionRefusal(reason: string, kind?: unknown): string {
  const example = typeof kind === 'string' && Object.hasOwn(EXAMPLES, kind) ? EXAMPLES[kind] : EXAMPLES.choice;
  return `${reason} Example: ${JSON.stringify(example)}`;
}

/** Stored mixed-batch refusals keep this prefix. */
export const MIXED_QUESTION_REFUSAL_PREFIX = 'No calls ran. Call ask_user alone';

export function checkQuestion(args: string): { question: UserQuestion } | { refusal: string } {
  const input = fromJson(args);
  const kind = isObject(input) ? input.kind : undefined;
  if (isObject(input)) {
    if (Object.hasOwn(input, 'options')) {
      input.options = arrayArgument(input.options);
    }
    if (Object.hasOwn(input, 'refs')) {
      input.refs = arrayArgument(input.refs);
    }
  }
  if (isObject(input) && isDataQuestion(kind) && (input.refs !== undefined || input.search !== undefined)) {
    delete input.options;
    delete input.recommended;
    if (Array.isArray(input.refs)) {
      for (const ref of input.refs) {
        if (!isObject(ref)) {
          continue;
        }
        if (kind === 'datasource' && !Object.hasOwn(ref, 'uid') && Object.hasOwn(ref, 'datasourceUid')) {
          if (Object.hasOwn(ref, 'name')) {
            return {
              refusal: questionRefusal(
                'For a named metric, use kind metric and give the data source UID and metric name.',
                'metric'
              ),
            };
          }
          ref.uid = ref.datasourceUid;
          delete ref.datasourceUid;
        }
        if (kind === 'metric' && !Object.hasOwn(ref, 'datasourceUid') && Object.hasOwn(ref, 'dataSourceUid')) {
          ref.datasourceUid = ref.dataSourceUid;
          delete ref.dataSourceUid;
        }
        if (kind !== 'metric' && Object.hasOwn(ref, 'uid')) {
          delete ref.name;
        }
      }
    }
  }
  const refuse = (reason: string) => ({ refusal: questionRefusal(reason, kind) });
  const problem = findMismatch(input, parameters);
  if (problem) {
    return refuse(`Correct ask_user: ${problem}.`);
  }
  const question = input as UserQuestion;
  const { options, recommended, refs, search, ids } = question;
  const checkedKind = question.kind ?? 'choice';
  if (!question.question.trim()) {
    return refuse('Write a question.');
  }
  if (Array.from(sentences.segment(question.question.trim())).length > 1) {
    return refuse('Ask one question in one sentence.');
  }
  if (checkedKind === 'choice') {
    if (options?.length === 1) {
      return refuse('Only one option was supplied. Send 2 to 6 real options in an array.');
    }
    if (refs || search !== undefined || ids || !options || !validCount(options.length)) {
      return refuse('For kind choice, ask with 2 to 6 options.');
    }
    if (options.some(({ id, label }) => !id.trim() || !label.trim())) {
      return refuse('Give each option an ID and a label.');
    }
    const optionIds = new Set(options.map(({ id }) => id));
    if (optionIds.size !== options.length || (recommended !== undefined && !optionIds.has(recommended))) {
      return refuse('Use unique option IDs and choose a recommendation from those IDs.');
    }
  } else if (options || recommended !== undefined) {
    return refuse(
      isDataQuestion(checkedKind) ? 'Provide refs or search for a data question.' : 'Use catalog ids for this kind.'
    );
  } else if (isDataQuestion(checkedKind)) {
    const validRefs = refs?.every((ref) => validRef(checkedKind, ref));
    if (
      ids ||
      (refs ? search !== undefined || refs.length === 0 || refs.length > MAX_OPTIONS || !validRefs : !search?.trim())
    ) {
      return refuse('Send 1 to 6 refs of this kind or a search query.');
    }
  } else {
    const catalog = checkedKind === 'visualization' ? VISUALIZATION_CHOICES : TIME_CHOICES;
    if (
      refs ||
      search !== undefined ||
      !ids ||
      !validCount(ids.length) ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !Object.hasOwn(catalog, id))
    ) {
      return refuse(`Send 2 to 6 distinct IDs from the ${checkedKind} catalog.`);
    }
  }
  return { question };
}

function arrayArgument(value: unknown): unknown {
  const decoded = typeof value === 'string' ? fromJson(value) : value;
  return Array.isArray(decoded) ? decoded : isObject(decoded) ? [decoded] : value;
}

const validCount = (count: number) => count >= MIN_OPTIONS && count <= MAX_OPTIONS;

export function isDataQuestion(kind: unknown): kind is DataQuestionKind {
  return DATA_KINDS.some((dataKind) => dataKind === kind);
}

export function validRef(kind: DataQuestionKind, ref: QuestionRef) {
  return kind === 'metric'
    ? 'datasourceUid' in ref && Object.keys(ref).length === 2 && !!ref.datasourceUid?.trim() && !!ref.name?.trim()
    : 'uid' in ref && Object.keys(ref).length === 1 && !!ref.uid.trim();
}

export function refId(ref: QuestionRef): string {
  return JSON.stringify('uid' in ref ? [ref.uid] : [ref.datasourceUid, ref.name]);
}

export function fixedQuestionOptions({ kind, ids, options }: UserQuestion): QuestionOption[] {
  if (kind === 'visualization' || kind === 'time_range') {
    const catalog: Record<string, Omit<QuestionOption, 'id'>> = kind === 'visualization'
      ? VISUALIZATION_CHOICES
      : TIME_CHOICES;
    return (ids ?? []).map((id) => ({ id, ...catalog[id] }));
  }
  return options ?? [];
}

const CHOSE = 'The user chose: ';
const WROTE = 'The user answered in their own words: ';
const CHOICE_TAG = 'choice-data';
const CHOICE_START = `${CHOSE}<${CHOICE_TAG}>\n`;
const fromJson = tolerant((value): unknown => JSON.parse(String(value)));
const asData = (value: unknown) => dataBlock(CHOICE_TAG, JSON.stringify(value).replaceAll('<', '\\u003c'));

export interface QuestionAnswer {
  text: string;
  result: string;
  typed?: boolean;
}

export function writeQuestionAnswer(
  question: UserQuestion,
  answer: Exclude<UserAnswer, { refs: readonly QuestionRef[] }>,
  timeRange: TimeRange
): QuestionAnswer | undefined {
  if ('text' in answer) {
    const text = answer.text.trim();
    return text
      ? { text, result: WROTE + (isDataQuestion(question.kind) ? asData(text) : text), typed: true }
      : undefined;
  }
  const ids = new Set(answer.ids);
  if (ids.size === 0 || (!question.multiple && ids.size !== 1)) {
    return undefined;
  }
  const chosen = fixedQuestionOptions(question).filter(({ id }) => ids.has(id));
  if (chosen.length !== ids.size) {
    return undefined;
  }
  const labels = chosen.map(({ label }) => label);
  if (question.kind === 'visualization' || question.kind === 'time_range') {
    return {
      text: labels.join(', '),
      result:
        CHOSE +
        asData(
          chosen.map(({ id, label }) => {
            const value =
              question.kind === 'visualization'
                ? { visualization: id }
                : TIME_CHOICES[id].from
                  ? { from: TIME_CHOICES[id].from, to: 'now' }
                  : timeRange;
            return { label, ...value };
          })
        ),
    };
  }
  return {
    text: labels.join(', '),
    result: `${CHOSE}${asData(labels)} (ids ${JSON.stringify(chosen.map(({ id }) => id))})`,
  };
}

export function droppedReferences(refs: QuestionRef[]): string {
  return refs.length ? `\nReferences that could not be verified: ${asData(refs)}.` : '';
}

export function writeDataQuestionAnswer(kind: DataQuestionKind, chosen: DataQuestionOption[]): QuestionAnswer {
  const selections = chosen.map(({ ref, label, sourceName }) => ({
    ...ref,
    ...(kind === 'dashboard' ? { title: label } : { name: label }),
    ...(sourceName && { sourceName }),
  }));
  return {
    text: chosen.map(({ label, sourceName }) => optionText(label, sourceName)).join(', '),
    result: CHOSE + asData(selections),
  };
}

const optionText = (label: string, sourceName?: string) => (sourceName ? `${label} (${sourceName})` : label);

export function readQuestionAnswer(
  result: string,
  kind: UserQuestion['kind']
): Pick<QuestionAnswer, 'text' | 'typed'> | null {
  if (result.startsWith(WROTE)) {
    const text = isDataQuestion(kind) ? fromJson(result.split('\n', 2)[1]) : result.slice(WROTE.length);
    return typeof text === 'string' ? { text, typed: true } : null;
  }
  if (!result.startsWith(CHOICE_START)) {
    return null;
  }
  const selections = fromJson(result.slice(CHOICE_START.length).split('\n', 1)[0]);
  if (!Array.isArray(selections)) {
    return null;
  }
  const labels = selections.flatMap((value: unknown) => {
    if (typeof value === 'string') {
      return [value];
    }
    if (!isObject(value)) {
      return [];
    }
    const label = value.label ?? value.title ?? value.name;
    return typeof label === 'string'
      ? [optionText(label, typeof value.sourceName === 'string' ? value.sourceName : undefined)]
      : [];
  });
  return labels.length > 0 ? { text: labels.join(', ') } : null;
}
