import { describe, expect, test } from 'bun:test';
import { boundText, toolResult, type AssistantTool, type ReadTool, type WriteTool } from './index';
import { parseToolDisplay } from './tool';

interface RenameArgs {
  uid: string;
  title: string;
}

const find: ReadTool<{ text: string }> = {
  name: 'find',
  description: 'Find dashboards',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  effect: 'read',
  execute: async ({ text }, { maxResultChars }) => toolResult(`found ${text}`, { maxChars: maxResultChars }),
};

const rename: WriteTool<RenameArgs> = {
  name: 'rename',
  description: 'Rename a dashboard',
  parameters: { type: 'object' },
  effect: 'write',
  preview: async ({ uid, title }) => ({
    title: 'Rename dashboard',
    target: `Dashboard ${uid}`,
    changes: [{ setting: 'title', before: 'Old', after: title }],
  }),
  execute: async ({ title }, { maxResultChars }) => toolResult(title, { maxChars: maxResultChars }),
};

test('a list holds tools with different arguments, and only writes have a preview', async () => {
  const tools: AssistantTool[] = [find, rename];
  const context = {
    signal: new AbortController().signal,
    timeRange: { from: 'now-1h', to: 'now' },
    page: { dashboardUid: 'abc', panelId: 2 },
    maxResultChars: 100,
  };
  const titles = await Promise.all(
    tools.map(async (tool) =>
      tool.effect === 'write' ? (await tool.preview({ uid: 'abc', title: 'New' }, context)).title : undefined
    )
  );
  expect(titles).toEqual([undefined, 'Rename dashboard']);
  expect(await tools[0].execute({ text: 'latency' }, context)).toEqual({
    text: 'found latency',
    truncated: false,
    isError: false,
  });
});

test('a write tool without a preview does not compile', () => {
  const { preview, ...withoutPreview } = rename;
  // @ts-expect-error a write needs a preview
  const tool: AssistantTool = withoutPreview;
  expect(tool.name).toBe('rename');
  expect(preview).toBeDefined();
});

describe('boundText', () => {
  test('keeps a text that fits', () => {
    expect(boundText('12345', 5)).toEqual({ text: '12345', truncated: false });
  });

  test('cuts the text so that the marker fits too', () => {
    const { text, truncated } = boundText('x'.repeat(5000), 1000);
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toMatch(/^x{900,}\n\[truncated: \d+ of 5000 characters shown\]$/);
    expect(text).toContain(`: ${text.indexOf('\n')} of`);
  });

  test.each([0, 1, 10])('holds the limit %i, which is shorter than the marker', (maxChars) => {
    expect(boundText('x'.repeat(100), maxChars).text).toHaveLength(maxChars);
  });

  test('does not split a surrogate pair', () => {
    for (const maxChars of [100, 101]) {
      const { text } = boundText('\u{1F44B}'.repeat(100), maxChars);
      expect(text).toMatch(/^(\u{1F44B})+\n\[/u);
    }
  });
});

test('a stored panel keeps its look', () => {
  const display = {
    kind: 'panel',
    title: 'Requests',
    visualization: 'timeseries',
    queries: [{ refId: 'A', datasource: { uid: 'prom', type: 'prometheus' }, expr: 'up' }],
    timeRange: { from: '1', to: '2' },
    options: { legend: { displayMode: 'table' } },
    look: { description: 'Requests per second.', legend_mode: 'table', legend_values: ['mean'] },
  };
  expect(parseToolDisplay(JSON.parse(JSON.stringify(display)))).toEqual<typeof display>(display);
  expect(() => parseToolDisplay({ ...display, look: 'table' })).toThrow();
});

test('a stored panel keeps the queries for a dashboard', () => {
  const query = { refId: 'A', datasource: { uid: 'pg', type: 'grafana-postgresql-datasource' }, rawSql: 'SELECT 1' };
  const display = {
    kind: 'panel',
    title: 'Orders',
    visualization: 'table',
    queries: [query],
    timeRange: { from: '1', to: '2' },
    dashboardQueries: [{ ...query, rawSql: 'SELECT $__timeFrom()' }],
  };
  expect(parseToolDisplay(JSON.parse(JSON.stringify(display)))).toEqual<typeof display>(display);
});
