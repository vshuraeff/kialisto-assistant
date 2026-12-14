import { expect, it } from 'bun:test';
import { marked } from 'marked';
import { exportInvestigationMarkdown } from './markdown';

function renderReport(markdown: string) {
  const template = document.createElement('template');
  template.innerHTML = marked.parse(markdown, { gfm: true, async: false });
  return template.content;
}

it('exports readable report prose and local citations in complete and partial reports', () => {
  const report = {
    complete: true,
    hypotheses: [{ number: 1, text: 'The worker queue is saturated.', status: 'supported' }],
    statements: [{ text: 'The p95 rose to 1.25 ms at 2026-12-11T12:30:00Z.', sources: [3, 1] }],
  } as const;

  const complete = renderReport(exportInvestigationMarkdown(report));
  expect(complete.querySelector('p')?.textContent).toBe('Status: Complete');
  const partial = renderReport(exportInvestigationMarkdown({ ...report, complete: false }));
  expect(partial.querySelector('p')?.textContent).toBe('Status: Incomplete');
  expect(Array.from(partial.querySelectorAll('li'), (item) => item.textContent)).toEqual([
    'Hypothesis 1: The worker queue is saturated. (supported)',
    'The p95 rose to 1.25 ms at 2026-12-11T12:30:00Z. [3, 1]',
  ]);
});

it('prints the number of each hypothesis, the one the model cites in observe', () => {
  const markdown = exportInvestigationMarkdown({
    complete: false,
    hypotheses: [
      { number: 2, text: 'The queue is saturated.', status: 'open' },
      { number: 5, text: 'The disk is full.', status: 'rejected' },
    ],
    statements: [],
  });
  expect(markdown).toContain('- Hypothesis 2: The queue is saturated\\. (open)');
  expect(markdown).toContain('- Hypothesis 5: The disk is full\\. (rejected)');
});

it('only serializes report fields and positive safe integer citations', () => {
  const report = {
    complete: false,
    hypotheses: [],
    statements: [
      {
        text: 'Errors exceed the baseline.',
        sources: [0, 4, -1, NaN, Infinity, 2.5, Number.MAX_SAFE_INTEGER + 1, 2],
        args: { query: 'Raw query' },
        result: 'Raw output',
        panelUrl: '/d/demo-panel',
      },
    ],
  };
  const markdown = exportInvestigationMarkdown(report);
  expect(renderReport(markdown).querySelector('li')?.textContent).toBe('Errors exceed the baseline. [4, 2]');
  expect(markdown).not.toMatch(/Raw query|Raw output|demo-panel/);
});

it('keeps supporting and refuting observations with their hypothesis in a partial report', () => {
  const markdown = exportInvestigationMarkdown({
    complete: false,
    hypotheses: [
      {
        number: 1,
        text: 'The worker queue is saturated.',
        status: 'open',
        observations: [
          { text: 'The queue grew on worker.internal during the incident.', relation: 'supports', sources: [1, 7] },
          { text: 'The queue drained at 12:30.', relation: 'refutes', sources: [2] },
        ],
      },
    ],
    statements: [{ text: 'The p95 also rose.', sources: [7] }],
  });
  const rendered = renderReport(markdown);
  const observations = rendered.querySelectorAll('li > ul > li');
  expect(Array.from(observations, (item) => item.textContent)).toEqual([
    'Supports: The queue grew on [address omitted] during the incident. [1, 7]',
    'Refutes: The queue drained at 12:30. [2]',
  ]);
  expect(markdown).not.toContain('worker.internal');
  expect(rendered.querySelector('p')?.textContent).toBe('Status: Incomplete');
});

it.each([
  'Latency p99 rose from 0.45s to 1.5ms at 14:05',
  'Traffic is 42 req/s, errors 3.2%',
  'metric job:http_requests:rate5m grew',
  'Recording rules data:requests, data:jobs:rate5m, and tel:latency grew.',
  'version v1.2.3 was deployed',
  '12.5k',
  'Memory is 3.4GB',
  'table public.orders',
  'and/or',
  'e.g.',
  'sum by(pod) (rate(http_requests_total{job="pod-1"}[5m])) > 0.25',
  'node-1 and worker.api.example use backend/health and /d/demo-panel',
  'Private host-like words such as gateway:9090 stay readable.',
  'The job ran at 12:30:00 then again at 12:31:00.',
  'The local version is 1.2.300.4 and public.orders_today grew.',
])('preserves ordinary report prose verbatim (%s)', (text) => {
  const markdown = exportInvestigationMarkdown({
    complete: true,
    hypotheses: [],
    statements: [{ text, sources: [1] }],
  });
  const rendered = renderReport(markdown);
  expect(rendered.querySelector('li')?.textContent).toBe(`${text} [1]`);
  expect(rendered.querySelector('a, code')).toBeNull();
});

it.each([
  'https://tester:sample@metrics.internal:3000/d/diagnostic?viewPanel=2',
  'git+ssh://example.org/reports',
  'https://example.org/overview',
  '//gateway:9090/reports?details=1',
  'www.example.org',
  'metrics.cluster.local:9090/api',
  'worker.internal.:443/graph',
  '例子。internal',
  'DASHBOARDNODE:3000/graphs',
  'localhost:3000/graphs',
  'operator@intranet',
  'operator+alerts@example.org',
  'mailto:operator@example.org',
  'tel:+12025550100',
  'data:text/plain,example',
  'urn:uuid:019c0000-0000-0000-0000-000000000000',
  '10.12.34.56:8080/api',
  '[fd12:3456:789a:1::8]:3000/graphs',
  'fd12:3456:789a:1::8',
  '1:2:3:4:5:6:7:8',
  '::ffff:192.0.2.1',
  '[fe80::1%25eth0]',
  'private\u200b.internal',
  'private\ufeff.internal',
  'private\u0000.internal',
  ...['internal', 'local', 'localdomain', 'lan', 'home', 'corp', 'intranet', 'svc'].map(
    (suffix) => `gateway.${suffix}`
  ),
])('redacts unambiguous addresses and retains the surrounding punctuation (%s)', (address) => {
  const field = `Before ${address}, then after.`;
  const markdown = exportInvestigationMarkdown({
    complete: false,
    hypotheses: [{ number: 1, text: field, status: field }],
    statements: [{ text: field, sources: [1] }],
  });
  const rendered = renderReport(markdown);
  expect(rendered.textContent?.match(/Before \[address omitted\], then after\./g)).toHaveLength(3);
  expect(markdown).not.toContain(address);
  expect(rendered.querySelector('a')).toBeNull();
});

it.each(['[localhost:3000/measure]', '[http://[fd00::1]]', '[/proxy/10.12.34.56:8080/log]'])(
  'keeps the closing prose bracket around an address (%s)',
  (address) => {
    const markdown = exportInvestigationMarkdown({
      complete: false,
      hypotheses: [],
      statements: [{ text: `Before ${address}, then after.`, sources: [1] }],
    });
    expect(renderReport(markdown).querySelector('li')?.textContent).toMatch(
      /^Before \[(?:\/proxy\/)?\[address omitted\]\], then after\. \[1\]$/
    );
  }
);

it.each([
  ['before [outer ![nested](relative-image)](relative-destination "title") after', 'before outer nested after'],
  ['before [text][reference] after\r\n\r\n[reference]:\tprivate-destination', 'before text after'],
  ['before ![chart](relative-destination "chart title") after', 'before chart after'],
  ['before <https://example.org/hidden> after', 'before [address omitted] after'],
  ['before [latency view](relative(destination)) after', 'before latency view after'],
])('keeps the labels and surrounding prose while removing destinations (%s)', (markup, expected) => {
  const markdown = exportInvestigationMarkdown({
    complete: false,
    hypotheses: [{ number: 1, text: 'The device stopped responding.', status: markup }],
    statements: [{ text: markup, sources: [8] }],
  });
  const rendered = renderReport(markdown);
  expect(Array.from(rendered.querySelectorAll('li'), (item) => item.textContent)).toEqual([
    `Hypothesis 1: The device stopped responding. (${expected})`,
    `${expected} [8]`,
  ]);
  expect(markdown).not.toMatch(/relative|private-destination|example\.org/);
  expect(rendered.querySelector('a, img')).toBeNull();
});

it('renders HTML and Markdown punctuation literally while keeping line breaks', () => {
  const html = '<a href="relative">label</a> &lt;span&gt;';
  const fence = '`'.repeat(3);
  const markdown = exportInvestigationMarkdown({
    complete: false,
    hypotheses: [],
    statements: [
      {
        text: `Latency > 0.25 ms.\r\n${fence}\n## Heading\u2028> quote \u202e [777]\t* emphasis\n1. list\n${html}`,
        sources: [7],
      },
      { text: 'rate(errors[5m]) rose 12.5%.', sources: [9] },
    ],
  });
  const rendered = renderReport(markdown);
  expect(Array.from(rendered.querySelectorAll('h1, h2'), (heading) => heading.textContent)).toEqual([
    'Investigation report',
    'Hypotheses',
    'Findings',
  ]);
  const [first, second] = rendered.querySelectorAll('li');
  const lines = Array.from(first.childNodes).filter((node) => node.nodeType === Node.TEXT_NODE);
  expect(lines.map((line) => line.textContent?.trim())).toEqual([
    'Latency > 0.25 ms.',
    fence,
    '## Heading',
    '> quote  [777] * emphasis',
    '1. list',
    `${html} [7]`,
  ]);
  expect(first.querySelectorAll('br')).toHaveLength(5);
  expect(second.textContent).toBe('rate(errors[5m]) rose 12.5%. [9]');
  expect(rendered.querySelector('a, em, strong, blockquote, code, pre, ol, span')).toBeNull();
  expect(markdown).not.toMatch(/[\r\t\p{Cf}\u2028]/u);
});
