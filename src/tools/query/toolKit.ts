import { toolResult, type PanelDisplay, type PanelQuery, type ToolContext, type ToolResult } from '../../contracts';
import { ToolFailure } from './request';
import { escapeHidden, type BoundedText } from './text';
import { absoluteRange, type ResolvedRange } from './timeRange';

export const DATASOURCE_PARAMETER = {
  type: 'string',
  description: 'The uid from list_datasources, or the id of a datasource in mentions.',
};

export const TITLE_PARAMETER = {
  type: 'string',
  description:
    'A short human title for the panel that shows the result, for example "Revenue and orders by region". Without it the title is made from the query.',
};

/** Turns what the model can repair into an error result. An abort and a defect still reject. */
export async function reportFailures(context: ToolContext, run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ToolFailure) {
      return toolResult(error.message, { maxChars: context.maxResultChars, isError: true });
    }
    throw error;
  }
}

export function boundedResult({ text, truncated }: BoundedText, maxChars: number, display?: PanelDisplay): ToolResult {
  return { ...toolResult(text, { maxChars, display }), truncated };
}

/** A live panel with the query that the model saw the answer of. */
export function panelFor(title: string, visualization: string, query: PanelQuery, range: ResolvedRange): PanelDisplay {
  const line = title.replace(/\s+/g, ' ').trim();
  return {
    kind: 'panel',
    title: escapeHidden(line.length > 80 ? `${line.slice(0, 77)}...` : line),
    visualization,
    queries: [query],
    timeRange: absoluteRange(range),
  };
}
