import type { DashboardPreview } from '../tools/dashboard/previewPanels';
import type { ObjectSchema } from './chat';
import {
  arrayOf,
  isObject,
  jsonObject,
  matching,
  nonEmptyString,
  object,
  oneOf,
  optional,
  string,
  type Parser,
} from './parse';

/** Grafana time expressions: `now-1h`, or epoch milliseconds as text. */
export interface TimeRange {
  from: string;
  to: string;
}

/** A query as its data source plugin defines it. `refId` and `datasource` are common to all of them. */
export interface PanelQuery {
  refId: string;
  datasource: { uid: string; type: string };
  [setting: string]: unknown;
}

/** Enough to draw a live panel: it holds the queries, not their data. */
export interface PanelDisplay {
  kind: 'panel';
  title: string;
  /** Panel plugin id, for example `timeseries`. */
  visualization: string;
  queries: PanelQuery[];
  timeRange: TimeRange;
  /** The queries for a dashboard, when those of the panel hold the moments of its time range. */
  dashboardQueries?: PanelQuery[];
  dashboardUid?: string;
  options?: Record<string, unknown>;
  fieldConfig?: Record<string, unknown>;
  /**
   * The look in the form of add_panel, from which a query tool made `options` and `fieldConfig`, so that a dashboard
   * panel gets the same.
   */
  look?: Record<string, unknown>;
}

export interface LinkDisplay {
  kind: 'link';
  title: string;
  /** Path inside this Grafana, without its sub-path. An absolute URL is rejected. */
  path: string;
}

/** What the UI shows for a tool result. It is stored with the conversation and never sent to the model. */
export type ToolDisplay = PanelDisplay | LinkDisplay;

export interface ToolResult {
  /** The only part the model sees. Build the result with `toolResult`, which limits its size. */
  text: string;
  truncated: boolean;
  /** The tool ran and failed in a way the model can react to. */
  isError: boolean;
  display?: ToolDisplay;
}

/** What the approval card shows before a write. */
export interface ApprovalPreview {
  title: string;
  /** The object that changes, in words the user knows: `Dashboard "API latency"`. */
  target: string;
  changes: SettingChange[];
  rawDiff?: string;
  /** only while waiting for a decision. dashboard documents and live queries stay out of JSON. */
  dashboard?: () => DashboardPreview;
  dashboardSummary?: { text: string; warnings: string[]; uid?: string; note?: string };
}

/** Null means that the setting does not exist on that side. */
export interface SettingChange {
  setting: string;
  before: string | null;
  after: string | null;
}

export interface ExploreState {
  datasourceUid?: string;
  queries: PanelQuery[];
}

/** What the user is looking at. Every field is absent when it does not apply. */
export interface PageContext {
  dashboardUid?: string;
  panelId?: number;
  explore?: ExploreState;
}

export interface ToolContext {
  /** Pass it to every request. An aborted tool rejects with the signal's reason. */
  signal: AbortSignal;
  timeRange: TimeRange;
  page: PageContext;
  /** Limit for `ToolResult.text`. The agent loop sets it from the context size of the model. */
  maxResultChars: number;
}

interface ToolBase<Args extends object> {
  /** Matches ^[a-zA-Z0-9_-]{1,64}$ and is unique among the tools of a turn. */
  name: string;
  /** Written for the model: what the tool does and when to use it. */
  description: string;
  parameters: ObjectSchema;
  /**
   * An empty text in an optional top-level parameter means that the model left it out: weak models fill in every
   * parameter. The loop drops it before anything else reads the arguments. Never for a tool of another server, whose
   * parameters can give an empty text a meaning.
   */
  dropsEmptyTexts?: boolean;
  /**
   * Optional top-level parameters that `execute` checks itself: a mistake in one leaves it out with a note in the
   * result, instead of refusing the whole call. `parameters` still describes them to the model.
   */
  checksOwnParameters?: readonly string[];
  /** `args` were validated against `parameters`. Throw only for a defect: report the rest with isError. */
  execute(args: Args, context: ToolContext): Promise<ToolResult>;
}

export interface ReadTool<Args extends object = object> extends ToolBase<Args> {
  effect: 'read';
  /** A tool that only reads within the assistant cannot check the result of a write. */
  readsState?: false;
}

/**
 * A tool that can change state outside the conversation, and every MCP tool, whatever its server claims. A call
 * asks the user first, unless the approval policy of the loop makes an exception.
 */
export interface WriteTool<Args extends object = object> extends ToolBase<Args> {
  effect: 'write';
  /** Must not change anything. The loop runs `execute` with these same arguments after the approval. */
  preview(args: Args, context: ToolContext): Promise<ApprovalPreview>;
}

/** Declare a tool as ReadTool<MyArgs> or WriteTool<MyArgs>. Both fit into an AssistantTool[]. */
export type AssistantTool = ReadTool | WriteTool;

/** Cuts `text` to `maxChars`, a closing marker included. */
export function boundText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const marker = (shown: number) => `\n[truncated: ${shown} of ${text.length} characters shown]`;
  let shown = Math.max(0, maxChars - marker(maxChars).length);
  if (/[\uD800-\uDBFF]/.test(text.charAt(shown - 1))) {
    // do not split a surrogate pair
    shown--;
  }
  return { text: (text.slice(0, shown) + marker(shown)).slice(0, maxChars), truncated: true };
}

export function toolResult(
  text: string,
  options: { maxChars: number; isError?: boolean; display?: ToolDisplay }
): ToolResult {
  return {
    ...boundText(text, options.maxChars),
    isError: options.isError ?? false,
    ...(options.display && { display: options.display }),
  };
}

const parseDataSourceRef = object<PanelQuery['datasource']>({ uid: string, type: string });

const parsePanelQuery: Parser<PanelQuery> = (value, path = '$') => {
  const query = jsonObject(value, path);
  return {
    ...query,
    refId: nonEmptyString(query.refId, `${path}.refId`),
    datasource: parseDataSourceRef(query.datasource, `${path}.datasource`),
  };
};

const parsePanelDisplay = object<PanelDisplay>({
  kind: oneOf(['panel']),
  title: string,
  visualization: nonEmptyString,
  queries: arrayOf(parsePanelQuery),
  timeRange: object<TimeRange>({ from: nonEmptyString, to: nonEmptyString }),
  dashboardQueries: optional(arrayOf(parsePanelQuery)),
  dashboardUid: optional(matching('dashboard UID', /^[A-Za-z0-9_-]+$/)),
  options: optional(jsonObject),
  fieldConfig: optional(jsonObject),
  look: optional(jsonObject),
});

const parseLinkDisplay = object<LinkDisplay>({
  kind: oneOf(['link']),
  title: string,
  // browsers read `//host` and `/\host` as another site and drop tabs and line breaks from a URL
  path: matching('path inside Grafana', /^\/(?!\/)[^\\\s]*$/),
});

export const parseToolDisplay: Parser<ToolDisplay> = (value, path) =>
  isObject(value) && value.kind === 'link' ? parseLinkDisplay(value, path) : parsePanelDisplay(value, path);
