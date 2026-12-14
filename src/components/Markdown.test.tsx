import { beforeEach, describe, expect, it, vi } from 'bun:test';
import { locationService } from '@grafana/runtime';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';

import type { ToolItem } from '../agent/session';
import { scriptSession } from '../chat/scriptedSession';
import { Markdown } from './Markdown';
import { ToolCard } from './ToolCard';

const asModelText = async (text: string) => {
  render(<Markdown text={text} />);
};

const asToolResult = async (text: string) => {
  const item: ToolItem = {
    type: 'tool',
    id: 'tool-1',
    name: 'read_page',
    args: {},
    state: 'done',
    result: { text, truncated: false, isError: false },
  };
  render(<ToolCard item={item} session={scriptSession().session} renderPanel={undefined} />);
  await userEvent.click(screen.getByRole('button', { name: /read_page/ }));
};

const HOSTILE = {
  script: '<script>window.hacked = true</script>',
  'script in a line': 'text <script>window.hacked = true</script> text',
  'event handler': '<img src=x onerror="window.hacked = true">',
  'handler on a link': '<a href="https://evil.example" onclick="window.hacked = true">x</a>',
  iframe: '<iframe src="https://evil.example"></iframe>',
  style: '<style>@import "https://evil.example/x.css";</style>',
  svg: '<svg onload="window.hacked = true"><image href="https://evil.example/x"/></svg>',
  'javascript link': '[x](javascript:window.hacked=true)',
  'javascript link with entities':
    '[x](javascript&colon;alert(1)) [y](&#106;avascript:alert(1)) [z](java&#x09;script:alert(1))',
  'javascript link in angle brackets': '[x](<javascript:alert(1)>) <javascript:alert(1)>',
  'javascript definition': '[x]\n\n[x]: javascript:alert(1)',
  'data link': '[x](data:text/html,<script>alert(1)</script>)',
  'remote image': '![secret](https://evil.example/x.png?q=secret)',
  'remote image by definition': '![secret][i]\n\n[i]: https://evil.example/x.png',
  'remote image in a link': '[![a](https://evil.example/x.png)](https://evil.example)',
  'data image': '![a](data:image/svg+xml,<svg onload=alert(1)>)',
  'address with another scheme': '[x](//evil.example) [y](/\\evil.example) [z](vbscript:x) [f](file:///etc/hosts)',
  'code language': '```"><img src=x onerror=alert(1)>\ncode\n```',
  'table cell': '| a |\n|---|\n| <img src=x onerror=alert(1)> ![b](https://evil.example/x) |',
};

describe.each([
  ['model text', asModelText],
  ['a tool result', asToolResult],
])('hostile Markdown in %s', (_, show) => {
  it.each(Object.entries(HOSTILE))('%s runs nothing and loads nothing', async (_name, text) => {
    await show(text);

    expect(
      document.querySelectorAll('script, img, iframe, style:not(head style), object, embed, link:not(head link)')
    ).toHaveLength(0);
    expect(document.querySelectorAll('body [src], body [srcset], body [style*="url"]')).toHaveLength(0);
    // the only links to other sites are buttons, so nothing looks up their host before the click
    expect(document.querySelectorAll('body [href]')).toHaveLength(0);
    for (const element of document.body.querySelectorAll('*')) {
      expect(element.getAttributeNames().filter((name) => name.startsWith('on'))).toEqual([]);
    }
    expect(window).not.toHaveProperty('hacked');
  });

  it('shows HTML as text and an image as its description and address', async () => {
    await show('<b>bold</b> ![chart](https://evil.example/x.png)');
    const shown = '<b>bold</b> [image: chart (https://evil.example/x.png)]';
    expect(
      screen.getByText((_text, element) => element?.tagName === 'P' && element.textContent === shown)
    ).toBeVisible();
  });
});

describe('links', () => {
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  beforeEach(() => open.mockClear());

  it('opens another site only on a click, without access to this page', async () => {
    render(<Markdown text="[docs](https://example.com/a?b=1&amp;c=2)" />);
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('link', { name: 'docs' }));
    expect(open).toHaveBeenCalledWith('https://example.com/a?b=1&c=2', '_blank', 'noopener,noreferrer');
  });

  it.each([
    ['[docs](https://example.com/a)', 'docs (https://example.com/a)'],
    ['[https://good.example](https://evil.example)', 'https://good.example (https://evil.example/)'],
    ['https://example.com', 'https://example.com'],
    ['me@example.com', 'me@example.com'],
    // the first letter is cyrillic
    [
      '[https://\u0430pple.example](https://\u0430pple.example)',
      'https://\u0430pple.example (https://xn--pple-43d.example/)',
    ],
    ['[x](javascript:alert)', 'x (javascript:alert)'],
    ['[x](https://good.example@evil.example)', 'x (https://good.example@evil.example)'],
  ])('%s reads as %s', (text, shown) => {
    const { container } = render(<Markdown text={text} />);
    expect(container.textContent).toBe(shown);
  });

  it('does not make a link of an address with a user name', () => {
    render(<Markdown text="[x](https://good.example@evil.example)" />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('opens a path inside Grafana in place', async () => {
    const push = vi.spyOn(locationService, 'push').mockImplementation(() => {});
    render(<Markdown text="[latency](/d/abc?from=now-1h)" />);
    await userEvent.click(screen.getByRole('link', { name: 'latency' }));
    expect(push).toHaveBeenCalledWith('/d/abc?from=now-1h');
    expect(open).not.toHaveBeenCalled();
  });
});

describe('formatting', () => {
  it('renders the usual elements', () => {
    const { container } = render(
      <Markdown
        text={[
          '# Title\n\n### Detail',
          'a **b** *c* ~~d~~ `e &lt;` &lt;f&gt; \\*',
          '3. three\n4. four',
          '- [x] done\n- open',
          '> quote',
          '| l | r |\n|---|--:|\n| 1 | 2 |',
          '```promql\nup{job="a"}\n```',
        ].join('\n\n')}
      />
    );
    expect(screen.getByRole('heading', { name: 'Title', level: 3 })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Detail', level: 3 })).toBeVisible();
    expect(container.querySelector('p')).toHaveTextContent('a b c d e &lt; <f> *');
    expect(container.querySelector('ol')).toHaveAttribute('start', '3');
    expect(screen.getByText('[x] done')).toBeVisible();
    expect(container.querySelector('blockquote')).toHaveTextContent('quote');
    expect(screen.getByRole('cell', { name: '2' })).toHaveStyle({ textAlign: 'right' });
    expect(screen.getByText('up{job="a"}').tagName).toBe('PRE');
    expect(screen.getByText('promql')).toBeVisible();
  });

  it('wraps code in a line, in a paragraph and in a cell', () => {
    render(<Markdown text={'`sum by (job) (up)`\n\n| a |\n|---|\n| `max by (job) (up)` |'} />);
    for (const code of ['sum by (job) (up)', 'max by (job) (up)']) {
      expect(screen.getByText(code)).toHaveStyle({ whiteSpace: 'pre-wrap' });
    }
  });

  it('gives only a column with a long text a least width', () => {
    render(<Markdown text={`| Name | Why |\n|---|---|\n| cpu | ${'a word '.repeat(10)} |\n| memory | short |`} />);
    const widths = (role: string) => screen.getAllByRole(role).map((element) => getComputedStyle(element).minWidth);
    expect(widths('columnheader')).toEqual(['', '23ch']);
    expect(widths('cell')).toEqual(['', '23ch', '', '23ch']);
  });

  it.each([
    ['deep quotes', '>'.repeat(20_000) + ' end'],
    ['quotes deeper than the renderer goes', '>'.repeat(40) + ' end'],
    ['deep lists', Array.from({ length: 100 }, (_, level) => `${'  '.repeat(level)}- a`).join('\n')],
    ['a long run of emphasis marks', '_a'.repeat(10_000)],
    ['a text over the limit', 'a '.repeat(40_000)],
  ])('shows %s without failing', (_, text) => {
    const { container } = render(<Markdown text={text} />);
    expect(container.textContent?.length).toBeGreaterThan(0);
  });
});

describe('streaming', () => {
  /** The elements in the order in which they appear while the text grows by one character at a time. */
  function grow(text: string) {
    const { container, rerender } = render(<Markdown text="" streaming />);
    const seen: string[][] = [];
    for (let length = 1; length <= text.length; length++) {
      rerender(<Markdown text={text.slice(0, length)} streaming />);
      const tags = Array.from(container.firstElementChild!.children, (child) =>
        child.querySelector('pre, table') ? child.querySelector('pre, table')!.tagName : child.tagName
      );
      if (tags.join() !== seen.at(-1)?.join()) {
        seen.push(tags);
      }
    }
    return { seen, container };
  }

  it('a code block is a code block from its first line on', () => {
    const { seen, container } = grow('Query:\n\n```promql\nrate(a[5m])\n```\n\nDone');
    expect(seen).toEqual([['P'], ['P', 'PRE'], ['P', 'PRE', 'P']]);
    expect(container.querySelector('pre')).toHaveTextContent(/^rate\(a\[5m\]\)$/);
  });

  it('a table never shows as a paragraph of pipes', () => {
    const { seen } = grow('Result:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nDone');
    expect(seen).toEqual([['P'], ['P', 'TABLE'], ['P', 'TABLE', 'P']]);
  });

  it('a list under a line of text does not turn that line into a heading', () => {
    const { seen } = grow('Found:\n- one\n- two');
    expect(seen).toEqual([['P'], ['P', 'UL']]);
  });

  it('shows everything once the text is complete', () => {
    const { container } = render(<Markdown text={'| not a table'} />);
    expect(container).toHaveTextContent('| not a table');
  });
});
