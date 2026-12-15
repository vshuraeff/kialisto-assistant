import { afterEach, beforeEach, expect, it, vi, mock } from 'bun:test';
import { mocked } from '../testMocks';
import React from 'react';
import { render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formattedValueToString, getValueFormat, OrgRole, type PanelData } from '@grafana/data';
import { config } from '@grafana/runtime';
import { fakeLayout } from '../components/fakeLayout';
import { ChatUsage } from '../components/ChatUsage';
import { WORKSPACE_PATH } from '../components/workspace';
import { usePanelState } from '../shell/panelState';
import { getModelChoice, useModelChoice } from '../chat/modelChoice';
import { deferred } from '../chat/scriptedSession';
import { cost, exactCost, money, priceNote, type UsageTotal } from '../chat/usage';

import UsagePage from './UsagePage';

const mockGet = vi.fn();
const mockTokenChart = vi.fn();
const actualUseModelChoice = useModelChoice;
mock.module('../chat/modelChoice', () => ({
  useModelChoice: vi.fn(),
}));
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet }),
  PluginPage: ({ children }: { children: React.ReactNode }) => children,
  PanelRenderer: (props: { pluginId: string; title: string }) => {
    if (props.pluginId === 'barchart') {
      mockTokenChart(props);
    }
    return props.pluginId + ' / ' + props.title;
  },
}));

const total: UsageTotal = {
  requests: 2,
  partialRequests: 1,
  unpricedRequests: 1,
  status: { ok: 1, cancelled: 1 },
  values: {
    inputUncached: '8',
    cacheRead: '2',
    cacheWrite: '3',
    output: null,
    reasoning: null,
    reportedMicroUSD: '0',
    estimatedMicroUSD: null,
  },
  known: {
    inputUncached: 1,
    cacheRead: 1,
    cacheWrite: 1,
    output: 0,
    reasoning: 0,
    reportedMicroUSD: 1,
    estimatedMicroUSD: 0,
  },
};
const report = {
  total,
  series: [{ startMs: 0, total, inPaid: '0', inFree: '13', outPaid: '0', outFree: null }],
  providers: [{ provider: 'ollama', total }],
  breakdown: [{ model: { provider: 'ollama', instance: 'ollama', requestedModel: 'local', reportedModel: '' }, total }],
  conversations: [{ conversationId: 'chat', record: { id: 'saved', title: 'My first question' }, startMs: 0, total }],
};
const original = config.bootData.user;
const emptyCatalog = { ...getModelChoice(), offer: { defaultProvider: '', providers: [] } };
beforeEach(() => {
  fakeLayout(640);
  mocked(useModelChoice).mockReturnValue(emptyCatalog);
  config.bootData.user = { ...original, id: 3, orgId: 8, login: 'member', isSignedIn: true, orgRole: OrgRole.Viewer };
  mockGet.mockReset().mockResolvedValue(report);
});
afterEach(() => {
  config.bootData.user = original;
  vi.restoreAllMocks();
});

it('keeps absent counts distinct from known zero and includes both cache categories', () => {
  expect(cost(total)).toBe(0);
  expect(money({ ...total, free: true })).toBe('Free (runs locally)');
  expect(money({ ...total, values: { ...total.values, reportedMicroUSD: null } })).toBe('—');
  expect(
    cost({ ...total, values: { ...total.values, reportedMicroUSD: '250000', estimatedMicroUSD: '1500000' } })
  ).toBe(1.75);
});
it.each([
  ['0', '$0.00'],
  ['1', '$0.000001'],
  ['4200', '$0.0042'],
  ['9999', '$0.009999'],
  ['10000', '$0.01'],
  ['1235000', '$1.24'],
])('formats %s microdollars', (micro, expected) => {
  expect(money({ ...total, unpricedRequests: 0, values: { ...total.values, reportedMicroUSD: micro } })).toBe(expected);
});
it('marks mixed totals and keeps partial amounts below one cent visible', () => {
  const mixed = {
    ...total,
    known: { ...total.known, estimatedMicroUSD: 1 },
    values: { ...total.values, reportedMicroUSD: '100000', estimatedMicroUSD: '25999' },
    unpricedRequests: 0,
  };
  expect(money(mixed)).toBe('≈ $0.13');
  expect(exactCost(mixed)).toBe('≈ $0.125999');
  expect(money({ ...mixed, unpricedRequests: 1 })).toBe('≈ $0.12');
  expect(money({ ...total, values: { ...total.values, reportedMicroUSD: '1234' } })).toBe('≈ $0.001234');
});
it('shows a sub-cent cost with the precise amount on hover', async () => {
  const tiny = { ...total, unpricedRequests: 0, values: { ...total.values, reportedMicroUSD: '1234' } };
  expect(exactCost(tiny)).toBe('$0.001234');
  mockGet.mockResolvedValue({ ...report, total: tiny, series: [{ startMs: 0, total: tiny }] });
  render(<UsagePage />);
  const bar = await screen.findByLabelText(/\$0.001234/);
  expect(screen.getAllByText('$0.001234')).toHaveLength(2);
  await userEvent.setup().hover(bar);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('$0.001234');
});
it('shows Ollama plan billing without a zero chart or an unknown price', async () => {
  const plan = {
    ...total,
    ollamaPlanRequests: 2,
    unpricedRequests: 2,
    values: { ...total.values, reportedMicroUSD: null },
  };
  expect(priceNote({ ...plan, ollamaPlanRequests: 1 })).toBe(
    '1 request on your Ollama plan · price unknown for 1 request'
  );
  mockGet.mockResolvedValue({
    ...report,
    total: plan,
    series: [{ startMs: 0, total: plan }],
    providers: [],
    conversations: [],
    breakdown: [{ ...report.breakdown[0], total: plan, priceSource: 'plan' }],
  });
  render(<UsagePage />);
  expect(await screen.findAllByText('Billed by your Ollama plan')).toHaveLength(3);
  expect(screen.queryByText(/Price unknown|Price not known|Free(?! or plan:)|\$0.00/)).not.toBeInTheDocument();
});
async function openChatUsage() {
  const button = await screen.findByRole('button', { name: /^Chat / }, { timeout: 2000 });
  await userEvent.click(button);
  const details = screen.getByRole('group', { name: 'This chat' });
  expect(details).not.toHaveTextContent('OpenRouter');
  return within(details);
}

it.each([
  ['5559', null, '≈ $0.0056', '≈ $0.005559'],
  ['150', null, '≈ $0.0002', '≈ $0.00015'],
  [null, '4234', '$0.004234', '$0.004234'],
] as const)(
  'shows chat cost for %s estimated and %s reported microdollars',
  async (estimated, reported, summary, exact) => {
    mockGet.mockResolvedValue({
      total: {
        ...total,
        unpricedRequests: 0,
        catalogRequests: estimated ? 2 : 0,
        known: { ...total.known, estimatedMicroUSD: estimated ? 2 : 0, reportedMicroUSD: reported ? 2 : 0 },
        values: {
          ...total.values,
          inputUncached: '179601',
          output: '2867',
          estimatedMicroUSD: estimated,
          reportedMicroUSD: reported,
        },
      },
    });
    render(<ChatUsage id="chat" idle />);
    const trigger = await screen.findByRole('button', { name: 'Chat ' + summary }, { timeout: 2000 });
    expect(screen.queryByText('179,606')).toBeNull();
    const details = await openChatUsage();
    expect(details.getByText('179,606')).toBeVisible();
    expect(details.getByText('2,867')).toBeVisible();
    expect(details.getByText(exact)).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  }
);

it('separates Ollama plan requests from the partial estimate on the card, in chat and in tables', async () => {
  const mixed = { ...total, ollamaPlanRequests: 1, values: { ...total.values, reportedMicroUSD: '240000' } };
  const note = '+ 1 request on your Ollama plan (not included)';
  mockGet.mockResolvedValue({
    ...report,
    total: mixed,
    providers: [],
    breakdown: [],
    series: [{ startMs: 0, total: mixed }],
    conversations: [{ conversationId: 'chat', total: mixed }],
  });
  render(
    <>
      <UsagePage />
      <ChatUsage id="chat" idle />
    </>
  );
  const amount = '≈ $0.24';
  expect(await screen.findByText(amount, { selector: 'strong' })).toHaveStyle({ whiteSpace: 'nowrap' });
  expect(screen.getByText(note)).toBeInTheDocument();
  expect(within(screen.getByRole('table', { name: 'Chats' })).getByLabelText(note)).toBeInTheDocument();
  expect((await openChatUsage()).getByText(note)).toBeVisible();
  expect(exactCost(mixed)).toBe(amount + ' · ' + note);
  expect(priceNote({ ...mixed, requests: 3, unpricedRequests: 2 })).toBe(
    note + ' · price unknown for 1 request (not included)'
  );
  expect(priceNote({ ...total, requests: 1 })).toBe('price unknown for 1 request (missing charges not included)');
});
it('keeps the return link available when usage fails and uncovers the docked chat on exit', async () => {
  mockGet.mockRejectedValueOnce(new Error('unavailable'));
  const panel = renderHook(usePanelState);
  const view = render(<UsagePage />);
  expect(await screen.findByText('Could not load usage')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Back to assistant' })).toHaveAttribute('href', WORKSPACE_PATH);
  expect(panel.result.current.covered).toBe(true);
  view.unmount();
  expect(panel.result.current.covered).toBe(false);
});

it('hides overlapping segment labels and keeps the full totals in the token tooltip', async () => {
  const sample = { ...total, values: { ...total.values, output: '10573' } };
  mockGet.mockResolvedValue({
    ...report,
    series: [{ startMs: 0, total: sample, inPaid: '13', inFree: '0', outPaid: '8537', outFree: '2036' }],
  });
  render(<UsagePage />);
  await screen.findByText('barchart / Tokens by day');
  const { data, options } = mockTokenChart.mock.lastCall![0];
  expect(options).toMatchObject({ showValue: 'never', tooltip: { mode: 'multi' } });
  expect(data.series[0].fields.slice(-2)).toMatchObject([
    { name: 'Total in', values: ['13'] },
    { name: 'Total out', values: ['10,573'] },
  ]);
});

it('mirrors tokens on independent centered scales and keeps the original counts for labels and tooltips', async () => {
  const sample = { ...total, values: { ...total.values, inputUncached: '547027', output: '10573' } };
  mockGet.mockResolvedValue({
    ...report,
    series: [
      { startMs: 0, total: sample, inPaid: '540000', inFree: '7032', outPaid: '9000', outFree: '1573' },
      { ...report.series[0], startMs: 86400000 },
    ],
  });
  render(<UsagePage />);
  await screen.findByText('barchart / Tokens by day');
  const { data, fieldConfig, options }: { data: PanelData; fieldConfig: unknown; options: { stacking: string } } =
    mockTokenChart.mock.lastCall![0];
  const legend = screen.getByRole('list', { name: 'Token legend' });
  expect(
    within(legend)
      .getAllByRole('listitem')
      .map((item) => item.textContent)
  ).toEqual(['In · paid', 'In · free or plan', 'Out · paid', 'Out · free or plan']);
  const fields = data.series[0].fields.slice(1);
  expect({ fieldConfig, stacking: options.stacking, fields: fields.map(({ name, config }) => ({ name, config })) })
    .toMatchInlineSnapshot(`
    {
      "fieldConfig": {
        "defaults": {
          "custom": {
            "axisCenteredZero": true,
          },
          "noValue": "—",
        },
        "overrides": [],
      },
      "fields": [
        {
          "config": {
            "color": {
              "fixedColor": "dark-green",
              "mode": "fixed",
            },
            "custom": {
              "axisLabel": "Tokens in",
              "axisPlacement": "left",
            },
            "decimals": 0,
            "noValue": "—",
            "unit": "vshuraeff-kialisto-app-tokens-in",
          },
          "name": "In · paid",
        },
        {
          "config": {
            "color": {
              "fixedColor": "light-green",
              "mode": "fixed",
            },
            "custom": {
              "axisLabel": "Tokens in",
              "axisPlacement": "left",
            },
            "decimals": 0,
            "noValue": "—",
            "unit": "vshuraeff-kialisto-app-tokens-in",
          },
          "name": "In · free or plan",
        },
        {
          "config": {
            "color": {
              "fixedColor": "dark-yellow",
              "mode": "fixed",
            },
            "custom": {
              "axisLabel": "Tokens out",
              "axisPlacement": "right",
              "transform": "negative-Y",
            },
            "decimals": 0,
            "noValue": "—",
            "unit": "vshuraeff-kialisto-app-tokens-out",
          },
          "name": "Out · paid",
        },
        {
          "config": {
            "color": {
              "fixedColor": "light-yellow",
              "mode": "fixed",
            },
            "custom": {
              "axisLabel": "Tokens out",
              "axisPlacement": "right",
              "transform": "negative-Y",
            },
            "decimals": 0,
            "noValue": "—",
            "unit": "vshuraeff-kialisto-app-tokens-out",
          },
          "name": "Out · free or plan",
        },
        {
          "config": {},
          "name": "Total in",
        },
        {
          "config": {},
          "name": "Total out",
        },
      ],
      "stacking": "normal",
    }
  `);
  expect(
    fields.slice(0, 4).map(({ config }, i) => getValueFormat(config.unit)([-250000, -500000, -5000, -10000][i]).text)
  ).toEqual(['250,000', '500,000', '5,000', '10,000']);
  expect(fields.map((field) => field.values)).toEqual([
    [540000, 0],
    [7032, 13],
    [9000, 0],
    [1573, null],
    ['547,032', '13'],
    ['10,573', '—'],
  ]);
  expect(
    fields
      .slice(0, 4)
      .map(({ config, values }) =>
        formattedValueToString(getValueFormat(config.unit)(values[0], config.decimals)).trim()
      )
  ).toEqual(['540,000', '7,032', '9,000', '1,573']);
});

it('requests personal data with page identity and renders native frames', async () => {
  render(<UsagePage />);
  expect(await screen.findByRole('table', { name: 'Chats' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'My first question' })).toHaveAttribute(
    'href',
    expect.stringContaining('?chat=saved')
  );
  expect(screen.getByText('stat / Requests')).toBeInTheDocument();
  expect(screen.getByText('barchart / Tokens by day')).toBeInTheDocument();
  expect(screen.queryByText('All users')).not.toBeInTheDocument();
  expect(mockGet).toHaveBeenCalledWith(
    expect.stringContaining('/usage/me?from='),
    undefined,
    undefined,
    expect.objectContaining({ headers: { 'X-Assistant-Page-Org': '8', 'X-Assistant-Page-Login': 'member' } })
  );
});
it('shows the model price source and keeps individual rates in the tooltip', async () => {
  const rates = { input: '0', output: '1.25', cacheRead: '', cacheWrite: '' };
  mockGet.mockResolvedValue({
    ...report,
    breakdown: [
      {
        ...report.breakdown[0],
        priceSource: 'mixed',
        prices: [
          { source: 'catalog', requests: 1, catalogId: 'vendor/model', rates },
          { source: 'admin', requests: 1, rates: { ...rates, output: '2.5' } },
        ],
      },
    ],
  });
  render(<UsagePage />);
  const label = await screen.findByText(/Multiple price sources/);
  expect(screen.queryByText(/vendor\/model/)).not.toBeInTheDocument();
  await userEvent.setup().hover(label);
  expect(await screen.findByText(/From OpenRouter · 1 request · vendor\/model/)).toBeInTheDocument();
  expect(screen.getByText(/input 0, output 1.25, cache read —/)).toBeInTheDocument();
  expect(screen.getByText(/output 2.5,/)).toBeInTheDocument();
});
it.each([
  ['anthropic', 'claude-sonnet-5-5', '7098', '0', '19956', '27,054', '727', '71356', '$0.07'],
  ['openai', 'gpt-6.2-sol', '626', '0', '29933', '30,559', '15', '76235', '$0.08'],
  ['openai', 'gpt-6.2-sol', '626', '29933', '212', '30,771', '457', '9345', '$0.009345'],
  ['openai', 'gpt-6.2-sol', '626', '30145', '1107', '31,878', '125', '8284', '$0.008284'],
])(
  'shows the catalog estimate for %s %s with %s uncached and %s cached',
  async (provider, model, inputUncached, cacheRead, cacheWrite, input, output, estimatedMicroUSD, amount) => {
    const priced = {
      ...total,
      requests: 1,
      partialRequests: 0,
      unpricedRequests: 0,
      catalogRequests: 1,
      values: {
        ...total.values,
        inputUncached,
        cacheRead,
        cacheWrite,
        output,
        reportedMicroUSD: null,
        estimatedMicroUSD,
      },
      known: { ...total.known, output: 1, reportedMicroUSD: 0, estimatedMicroUSD: 1 },
    };
    mockGet.mockResolvedValue({
      total: priced,
      series: [{ startMs: 0, total: priced }],
      providers: [],
      conversations: [],
      breakdown: [
        {
          model: { provider, instance: provider, requestedModel: model, reportedModel: model },
          total: priced,
          priceSource: 'catalog',
        },
      ],
    });
    render(
      <>
        <UsagePage />
        <ChatUsage id="chat" idle />
      </>
    );
    expect(await screen.findByText('From OpenRouter')).toBeInTheDocument();
    const models = screen.getByRole('table', { name: 'Models' });
    expect(models).toHaveTextContent(provider === 'anthropic' ? 'Claude Sonnet 5.5' : 'GPT 6.2 sol');
    expect(models).toHaveTextContent('From OpenRouter');
    expect(models).toHaveTextContent('≈ ' + amount);
    const details = await openChatUsage();
    expect(details.getByText(input)).toBeVisible();
    expect(details.getByText(output)).toBeVisible();
    expect(details.getByText(money(priced, true))).toBeVisible();
  }
);
it('explains a missing cache lifetime in usage and chat', async () => {
  const unclear = {
    ...total,
    requests: 1,
    unknownCacheRequests: 1,
    values: { ...total.values, reportedMicroUSD: null },
  };
  const reason = 'price unknown for 1 request · cache lifetime unclear for 1 request';
  expect(priceNote({ ...unclear, requests: 2, unpricedRequests: 2 })).toBe(
    'price unknown for 2 requests · cache lifetime unclear for 1 request'
  );
  mockGet.mockResolvedValue({ ...report, total: unclear });
  render(
    <>
      <UsagePage />
      <ChatUsage id="chat" idle />
    </>
  );
  expect(await screen.findAllByText(reason)).toHaveLength(2);
  expect((await openChatUsage()).getByText(reason)).toBeVisible();
});
it.each([
  [0, '144673', '≈ $0.14', 'From OpenRouter'],
  [2, '79998', '≈ $0.07', 'price unknown for 2 requests (not included)'],
] as const)(
  'shows the same four-request Claude chat with %i missing prices everywhere',
  async (missing, micro, amount, note) => {
    const priced = {
      ...total,
      requests: 4,
      unpricedRequests: missing,
      partialRequests: 0,
      catalogRequests: 4 - missing,
      values: {
        ...total.values,
        inputUncached: '34398',
        cacheRead: '59824',
        cacheWrite: '20006',
        output: '1988',
        estimatedMicroUSD: micro,
        reportedMicroUSD: null,
      },
      known: {
        ...total.known,
        inputUncached: 4,
        cacheRead: 4,
        cacheWrite: 4,
        output: 4,
        estimatedMicroUSD: 4 - missing,
        reportedMicroUSD: 0,
      },
    };
    mockGet.mockResolvedValue({
      ...report,
      total: priced,
      series: [{ startMs: 0, total: priced }],
      providers: [],
      breakdown: [],
      conversations: [{ conversationId: 'chat', total: priced }],
    });
    render(
      <>
        <UsagePage />
        <ChatUsage id="chat" idle />
      </>
    );
    expect(await screen.findByText(amount, { selector: 'strong' })).toHaveStyle({ whiteSpace: 'nowrap' });
    expect(screen.getByText(note)).toBeInTheDocument();
    const chats = screen.getByRole('table', { name: 'Chats' });
    expect(chats).toHaveTextContent(amount);
    expect(chats).toHaveTextContent('Chat without a saved record');
    if (missing) {
      expect(screen.getByLabelText(note)).toBeInTheDocument();
      expect(screen.getByLabelText(/≈ \$0\.079998 .*price unknown for 2 requests/)).toBeInTheDocument();
    } else {
      expect(screen.queryByText(/price unknown/)).not.toBeInTheDocument();
    }
    const details = await openChatUsage();
    expect(details.getByText('114,228')).toBeVisible();
    expect(details.getByText('1,988')).toBeVisible();
    expect(details.getByText(money(priced, true))).toBeVisible();
    if (missing) {
      expect(details.getByText(note)).toBeVisible();
    }
    expect(exactCost(priced)).toContain('Estimated from OpenRouter prices');
    expect(exactCost({ ...priced, catalogRequests: 0, adminRequests: 4 - missing })).toContain('From your prices');
  }
);

it('loads OpenRouter catalog names on cold Usage while keeping reported sub-cent charges visible', async () => {
  expect(getModelChoice().offer).toBeUndefined();
  expect(getModelChoice().models).toEqual({});
  mocked(useModelChoice).mockImplementation(actualUseModelChoice);

  config.bootData.user.orgRole = OrgRole.Admin;
  const provider = 'openrouter';
  const billed = { ...total, unpricedRequests: 0, values: { ...total.values, reportedMicroUSD: '4200' } };
  const items = [
    { id: 'meta-llama/muse-ember-1.1:free', displayName: 'Meta: Muse Ember 1.1 (free)' },
    { id: 'upstage/solar-mini-4-5', displayName: 'Upstage: Solar Mini 4.5' },
  ];
  const catalog = deferred<{ items: typeof items }>();
  const usage = {
    ...report,
    total: billed,
    providers: [{ provider, total: billed }],
    breakdown: items.map(({ id }, index) => ({
      model: { provider, instance: provider, requestedModel: id, reportedModel: '' },
      total: {
        ...billed,
        requests: 1,
        values: { ...billed.values, reportedMicroUSD: index === 0 ? '0' : '4200' },
      },
    })),
  };
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('/providers')) {
      return {
        defaultProvider: 'custom',
        providers: [
          { id: 'custom', label: 'Custom', ready: true, keySet: true },
          { id: provider, label: 'OpenRouter', ready: true, keySet: true },
        ],
      };
    }
    if (path.endsWith('/models?provider=openrouter')) {
      return catalog.promise;
    }
    if (path.endsWith('/models?provider=custom')) {
      return { items: [] };
    }
    if (path === '/api/org/users') {
      return [];
    }
    return usage;
  });

  const user = userEvent.setup();
  render(<UsagePage />);
  const table = await screen.findByRole('table', { name: 'Models' });
  expect(table).toHaveTextContent('$0.0042');
  expect(table).not.toHaveTextContent(/Muse ember|Solar Mini/);
  catalog.resolve({ items });
  const models = within(table);
  const solar = await models.findByRole('row', { name: /Upstage: Solar Mini 4\.5/ });
  expect(solar).toHaveTextContent('$0.0042');
  expect(models.getByRole('row', { name: /Meta: Muse Ember 1\.1 \(free\)/ })).toBeVisible();
  expect(screen.getByRole('table', { name: 'Providers' })).toHaveTextContent('$0.0042');

  await user.click(screen.getByLabelText('All users'));
  await user.click(screen.getByLabelText('Today'));
  expect(await screen.findByText('barchart / Tokens by hour')).toBeInTheDocument();
  const hourlyModels = screen.getByRole('table', { name: 'Models' });
  for (const { displayName } of items) {
    expect(hourlyModels).toHaveTextContent(displayName);
  }
  expect(mockGet.mock.calls.map(([path]) => path)).toContainEqual(
    expect.stringMatching(/\/usage\/users\?.*&interval=hour$/)
  );
});

it('identifies summary-only charges and mixed archived usage', async () => {
  const summary = {
    ...total,
    requests: 1,
    summaryRequests: 1,
    unpricedRequests: 0,
    values: { ...total.values, reportedMicroUSD: '10' },
  };
  const deleted = { title: 'Dashboard', digest: 'Added a graph.', deletedMs: 0 };
  mockGet.mockResolvedValue({
    ...report,
    conversations: [
      { conversationId: 'a', deleted, total: summary },
      { conversationId: 'b', deleted, total: { ...total, summaryRequests: 1 } },
    ],
  });
  render(<UsagePage />);
  const [, only, mixed] = within(await screen.findByRole('table', { name: 'Chats' })).getAllByRole('row');
  expect(only).toHaveTextContent('Summary only');
  await userEvent.setup().hover(within(only).getByText('$0.00001'));
  expect(await screen.findByRole('tooltip')).toHaveTextContent('$0.00001 · Cost from provider');
  expect(mixed).toHaveTextContent('Includes 1 summary');
  expect(mixed).toHaveTextContent('≈');
});

it('falls back to readable names for unknown provider and model IDs', async () => {
  const provider = 'constructor';
  mockGet.mockResolvedValue({
    ...report,
    providers: [{ provider, total }],
    breakdown: [{ model: { provider, instance: provider, requestedModel: 'toString', reportedModel: '' }, total }],
  });
  render(<UsagePage />);
  expect(await screen.findByRole('table', { name: 'Providers' })).toHaveTextContent('Constructor');
  expect(screen.getByRole('table', { name: 'Models' })).toHaveTextContent('ToString · Constructor');
});

it('uses the model names available to the picker for each provider', async () => {
  const providers = ['anthropic', 'openai', 'ollama-local', 'ollama-cloud', 'openrouter', 'custom'];
  const models = Object.fromEntries(
    providers.map((provider) => [provider, [{ id: 'alias', displayName: 'Name for ' + provider }]])
  );
  mocked(useModelChoice).mockReturnValue({ ...emptyCatalog, models });
  const breakdown = providers.map((provider) => ({
    model: { provider, instance: provider, requestedModel: 'alias', reportedModel: '' },
    total,
  }));
  mockGet.mockResolvedValue({ ...report, breakdown });
  render(<UsagePage />);
  const table = await screen.findByRole('table', { name: 'Models' });
  for (const provider of providers) {
    expect(table).toHaveTextContent('Name for ' + provider);
  }
});
it('shows archived chat digests to the owner and the admin without linking to a live record', async () => {
  config.bootData.user = { ...config.bootData.user, orgRole: OrgRole.Admin };
  const deleted = { title: 'API latency', digest: 'Checked p95 → found a spike', deletedMs: 1000 };
  const estimate = {
    ...total,
    unpricedRequests: 0,
    known: { ...total.known, estimatedMicroUSD: 2, reportedMicroUSD: 0 },
    values: { ...total.values, reportedMicroUSD: null, estimatedMicroUSD: '4000' },
  };
  const page = { ...report, conversations: [{ conversationId: 'gone', deleted, total: estimate }] };
  mockGet.mockImplementation(async (path: string) =>
    path === '/api/org/users'
      ? []
      : path.endsWith('/users') || path.includes('/users?')
        ? { ...report, users: [{ userId: 'abc', total }], conversations: [] }
        : page
  );
  const user = userEvent.setup();
  render(<UsagePage />);
  const check = async () => {
    const table = within(await screen.findByRole('table', { name: 'Chats' }));
    expect(table.getByText(/API latency · Archived/)).toBeInTheDocument();
    const digest = table.getByText(deleted.digest);
    expect(digest).toHaveStyle({ whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' });
    await user.hover(digest);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(deleted.digest);
    await user.unhover(digest);
    expect(table.getByText('≈ $0.004')).toBeVisible();
    expect(table.queryByRole('link')).not.toBeInTheDocument();
  };
  await check();
  await user.click(screen.getByLabelText('All users'));
  for (const name of ['Users', 'Providers', 'Models']) {
    expect(await screen.findByRole('table', { name })).toHaveTextContent('≈ $0.00');
  }
  await user.click(screen.getByLabelText('View a user’s chats'));
  await user.keyboard('{ArrowDown}{Enter}');
  await check();
});

it('switches to organization totals and clears them when returning to personal data', async () => {
  config.bootData.user.orgRole = OrgRole.Admin;
  mockGet.mockImplementation(async (path: string) =>
    path === '/api/org/users'
      ? []
      : path.includes('usage/users?')
        ? { ...report, conversations: [], users: [{ userId: 'abc', total }] }
        : path.includes('usage/users/abc?')
          ? {
              ...report,
              conversations: [
                { conversationId: 'live', title: 'Latency review', total },
                { conversationId: 'missing', startMs: 0, total },
              ],
            }
          : report
  );
  const user = userEvent.setup();
  render(<UsagePage />);
  await user.click(screen.getByLabelText('All users'));
  expect(await screen.findByRole('table', { name: 'Users' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Change prices' })).toHaveAttribute(
    'href',
    '/plugins/vshuraeff-kialisto-app?page=model'
  );
  expect(screen.queryByRole('table', { name: 'Chats' })).not.toBeInTheDocument();
  await user.click(screen.getByLabelText('View a user’s chats'));
  await user.keyboard('{ArrowDown}{Enter}');
  expect(await screen.findByRole('table', { name: 'Daily totals' })).toBeInTheDocument();
  expect(screen.getByRole('table', { name: 'Chats' })).toBeInTheDocument();
  expect(screen.queryByText('My first question')).not.toBeInTheDocument();
  const chats = within(screen.getByRole('table', { name: 'Chats' }));
  expect(chats.getByText('Latency review')).toBeVisible();
  expect(chats.queryByRole('link')).not.toBeInTheDocument();
  expect(chats.getByText(/Chat 2 · started/)).toBeVisible();
  expect(mockGet.mock.calls.at(-1)?.[0]).toContain('/usage/users/abc?');
  await user.click(screen.getByLabelText('My usage'));
  expect(await screen.findByRole('link', { name: 'My first question' })).toBeVisible();
  expect(screen.queryByText('Latency review')).not.toBeInTheDocument();
  expect(screen.queryByRole('table', { name: 'Users' })).not.toBeInTheDocument();
});
it('reads lifetime usage after a turn and includes reported zero', async () => {
  const view = render(<ChatUsage id="chat" idle={false} />);
  expect(mockGet).not.toHaveBeenCalled();
  view.rerender(<ChatUsage id="chat" idle />);
  const details = await openChatUsage();
  expect(details.getByText('13')).toBeVisible();
  expect(details.getByText('—')).toBeVisible();
  expect(details.getByText('≈ $0.00')).toBeVisible();
  expect(details.getByText('price unknown for 1 request (not included)')).toBeVisible();
  const link = details.getByRole('link', { name: 'View usage' });
  expect(link).toHaveAttribute('href', WORKSPACE_PATH + '/usage');
  expect(mockGet.mock.calls[0][0]).toMatch(/usage\/me\/conversations\/chat$/);
});

it('links the chat token counts even when no charge is known', async () => {
  mockGet.mockResolvedValueOnce({ total: { ...total, values: { ...total.values, reportedMicroUSD: null } } });
  render(<ChatUsage id="chat" idle />);
  const details = await openChatUsage();
  expect(details.getByText('price unknown for 1 request')).toBeVisible();
  expect(details.getByText('13')).toBeVisible();
  const link = details.getByRole('link', { name: 'View usage' });
  expect(link).toHaveAttribute('href', WORKSPACE_PATH + '/usage');
});
