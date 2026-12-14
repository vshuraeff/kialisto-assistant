import { describe, expect, it, vi } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { askUserTool } from '../agent/askUser';
import { calls, says, toolTexts } from '../agent/testSession';
import { createGroundedQuestions } from '../assistant/groundedQuestions';
import { getChat, openConversation, startConversation } from '../chat/assistant';
import { memoryStorage } from '../chat/scriptedSession';
import type { ChatRequest } from '../contracts';
import { createQueryTools, GrafanaError, type GrafanaClient } from '../tools/query';
import { testMarks } from '../tools/query/testGrafana';
import { field, log, openQuestions, send, armed } from './chatViewFixtures';

describe('questions from the assistant', () => {
  async function sentAnswer(requests: ChatRequest[]) {
    await waitFor(() => expect(requests).toHaveLength(2));
    return toolTexts(requests[1].messages).at(-1);
  }

  function readings(get: (url: URL) => unknown) {
    const grafana: GrafanaClient = {
      listDataSources: () => [],
      get: async (path) => get(new URL(path, 'http://grafana')),
      post: vi.fn(),
    };
    return createGroundedQuestions(grafana);
  }

  it('distinguishes identical dashboard titles by folder and rechecks the chosen dashboard', async () => {
    const user = userEvent.setup();
    const lookedUp: string[] = [];
    const lookup = readings(({ searchParams }) => {
      const uid = searchParams.get('dashboardUIDs') ?? '';
      lookedUp.push(uid);
      return [{ uid, title: 'Requests', folderTitle: uid === 'west' ? 'Team West' : 'Team East' }];
    });
    const [opened] = openQuestions(
      [
        calls([
          'ask_user',
          { kind: 'dashboard', question: 'Which dashboard?', refs: [{ uid: 'east' }, { uid: 'west' }] },
        ]),
        says('Using Team West.'),
      ],
      undefined,
      [askUserTool],
      lookup
    );
    await send(user);
    const group = within(await screen.findByRole('group', { name: 'Which dashboard?' }));
    const [east, west] = group.getAllByRole('radio', { name: 'Requests' });
    expect(east).toHaveAccessibleDescription('Team East');
    expect(west).toHaveAccessibleDescription('Team West');
    expect(group.getByRole('searchbox', { name: 'Search dashboards' })).toBeVisible();
    await armed(group);
    await user.click(west);
    expect(await group.findByText('You chose: Requests')).toBeVisible();
    expect(lookedUp).toEqual(['east', 'west', 'west']);
    expect(await sentAnswer(opened.requests)).toContain('[{"uid":"west","title":"Requests"}]');
  });

  it('uses the staging metric in the next query and includes its source after reopening', async () => {
    const user = userEvent.setup();
    const storage = memoryStorage();
    const metric = 'http_requests_total';
    const sources = [
      { uid: 'prod', name: 'Production', type: 'prometheus' },
      { uid: 'stage', name: 'Staging', type: 'prometheus' },
    ];
    const post = vi.fn(async () => ({ results: { A: { frames: [] } } }));
    const grafana: GrafanaClient = {
      listDataSources: () => sources,
      post,
      async get(path) {
        const { pathname, searchParams } = new URL(path, 'http://grafana');
        const uid = pathname.split('/')[4];
        if (pathname.endsWith('/values')) {
          expect(searchParams.get('match[]')).toBe(`{__name__="${metric}"}`);
          return { data: [metric] };
        }
        if (pathname.endsWith('/metadata')) {
          expect(searchParams.get('metric')).toBe(metric);
          return { data: { [metric]: [{ unit: 'requests', help: 'Handled requests' }] } };
        }
        return sources.find((source) => source.uid === uid);
      },
    };
    const { tools } = createQueryTools({ grafana, ...testMarks() });
    const [opened] = openQuestions(
      [
        calls([
          'ask_user',
          {
            kind: 'metric',
            question: 'Which metric?',
            refs: ['prod', 'stage'].map((datasourceUid) => ({ datasourceUid, name: metric })),
          },
        ]),
        async function* ({ messages }) {
          const result = toolTexts(messages).at(-1);
          const [selection] = JSON.parse(result?.split('\n')[1] ?? '[]');
          yield* calls(['query_prometheus', { datasource: selection.datasourceUid, query: selection.name }]);
        },
        says('Queried staging.'),
      ],
      storage,
      [askUserTool, ...tools.filter(({ name }) => name === 'query_prometheus')],
      createGroundedQuestions(grafana)
    );
    await send(user);
    const group = within(await screen.findByRole('group', { name: 'Which metric?' }));
    const [prod, stage] = group.getAllByRole('radio', { name: metric });
    expect(prod).toHaveAccessibleDescription('Production · requests · Handled requests');
    expect(stage).toHaveAccessibleDescription('Staging · requests · Handled requests');
    await armed(group);
    await user.click(stage);
    expect(await group.findByText(`You chose: ${metric} (Staging)`)).toBeVisible();
    expect(await log().findByText('Queried staging.')).toBeVisible();
    expect(post).toHaveBeenCalledWith(
      '/api/ds/query',
      expect.objectContaining({
        queries: [expect.objectContaining({ datasource: { uid: 'stage', type: 'prometheus' }, expr: metric })],
      }),
      expect.anything()
    );
    expect(toolTexts(opened.requests[1].messages).at(-1)).not.toContain('Production');
    const id = getChat().conversationId ?? '';
    await waitFor(async () =>
      expect((await storage.load(id)).entries.at(-1)?.message.content).toBe('Queried staging.')
    );
    await act(async () => {
      startConversation();
      await openConversation(id);
    });
    expect(screen.getByText(`You chose: ${metric} (Staging)`)).toBeVisible();
  });

  it('reports empty search and shows four client results without sending the others', async () => {
    const user = userEvent.setup();
    const found = Array.from({ length: 20 }, (_, index) => ({
      uid: `source-${index}`,
      name: `Datasource ${index + 1}`,
      type: 'prometheus',
    }));
    const lookup = readings(({ pathname }) =>
      pathname === '/api/datasources' ? found : found.find(({ uid }) => pathname.endsWith(`/${uid}`))
    );
    const [opened] = openQuestions(
      [
        calls(['ask_user', { kind: 'datasource', question: 'Which data source?', search: 'absent' }]),
        says('Using this source.'),
      ],
      undefined,
      [askUserTool],
      lookup
    );
    await send(user);
    const group = within(await screen.findByRole('group', { name: 'Which data source?' }));
    expect(await group.findByText('Nothing found, try other words')).toBeVisible();
    const searchField = group.getByRole('searchbox', { name: 'Search data sources' });
    await user.clear(searchField);
    await user.type(searchField, 'Datasource');
    await waitFor(() => expect(group.getAllByRole('radio')).toHaveLength(4));
    expect(group.getByRole('radio', { name: 'Datasource 1' })).toHaveAccessibleDescription('prometheus');
    await armed(group);
    await user.click(group.getByRole('radio', { name: 'Datasource 4' }));
    expect(await group.findByText('You chose: Datasource 4')).toBeVisible();
    const result = await sentAnswer(opened.requests);
    expect(result).toContain('[{"uid":"source-3","name":"Datasource 4"}]');
    expect(result).not.toContain('Datasource 1');
    expect(result).not.toContain('source-4');
  });

  it('offers Retry after a search deadline and lets the user type an answer', async () => {
    const user = userEvent.setup();
    const lookup = readings(() => new Promise(() => {}));
    openQuestions(
      [
        calls(['ask_user', { kind: 'dashboard', question: 'Which dashboard?', search: 'Requests' }]),
        says('Using the name.'),
      ],
      undefined,
      [askUserTool],
      lookup
    );
    await send(user);
    const group = within(await screen.findByRole('group', { name: 'Which dashboard?' }));
    expect(await group.findByRole('button', { name: 'Retry' }, { timeout: 2500 })).toBeEnabled();
    await armed(group);
    await user.click(group.getByRole('button', { name: 'Other…' }));
    expect(field()).toHaveFocus();
    await user.type(field(), 'The traffic dashboard{Enter}');
    expect(group.getByText('You answered: The traffic dashboard')).toBeVisible();
  });

  it('retries an unchecked ranked dashboard while keeping the verified one visible', async () => {
    const user = userEvent.setup();
    let first = true;
    const lookup = readings(({ searchParams }) => {
      const uid = searchParams.get('dashboardUIDs') ?? '';
      if (uid === 'west' && first) {
        first = false;
        throw new GrafanaError(504, {});
      }
      return [{ uid, title: uid === 'west' ? 'Team West' : 'Team East' }];
    });
    const [opened] = openQuestions(
      [
        calls([
          'ask_user',
          {
            kind: 'dashboard',
            question: 'Which dashboard?',
            refs: [{ uid: 'west' }, { uid: 'east' }],
          },
        ]),
        says('Using Team West.'),
      ],
      undefined,
      [askUserTool],
      lookup
    );
    await send(user);
    const group = within(await screen.findByRole('group', { name: 'Which dashboard?' }));
    expect(group.getByRole('radio', { name: 'Team East' })).toBeVisible();
    await user.click(group.getByRole('button', { name: 'Retry' }));
    const west = await group.findByRole('radio', { name: 'Team West' });
    expect(group.getByRole('radio', { name: 'Team East' })).toBeVisible();
    await armed(group);
    await user.click(west);
    expect(await group.findByText('You chose: Team West')).toBeVisible();
    expect(await sentAnswer(opened.requests)).not.toContain('could not be verified');
  });

  it('keeps waiting when a dashboard disappears before the answer is sent', async () => {
    const user = userEvent.setup();
    let westFound = false;
    const lookup = readings(({ searchParams }) => {
      const uid = searchParams.get('dashboardUIDs') ?? '';
      if (uid === 'west' && westFound) {
        return [];
      }
      westFound ||= uid === 'west';
      return [{ uid, title: uid === 'west' ? 'Team West' : 'Team East' }];
    });
    const [opened] = openQuestions(
      [
        calls([
          'ask_user',
          { kind: 'dashboard', question: 'Which dashboard?', refs: [{ uid: 'west' }, { uid: 'east' }] },
        ]),
        says('Using Team East.'),
      ],
      undefined,
      [askUserTool],
      lookup
    );
    await send(user);
    const group = within(await screen.findByRole('group', { name: 'Which dashboard?' }));
    await armed(group);
    await user.click(group.getByRole('radio', { name: 'Team West' }));
    expect(await group.findByText(/A selection is no longer available/)).toBeVisible();
    expect(opened.requests).toHaveLength(1);
    await user.click(group.getByRole('radio', { name: 'Team East' }));
    expect(await group.findByText('You chose: Team East')).toBeVisible();
    const result = await sentAnswer(opened.requests);
    expect(result).toContain('[{"uid":"east","title":"Team East"}]');
    expect(result).not.toContain('west');
  });

  it('lets the user select at most five data sources', async () => {
    const user = userEvent.setup();
    const refs = Array.from({ length: 6 }, (_, index) => ({ uid: `source-${index + 1}` }));
    const lookup = readings(({ pathname }) => {
      const uid = pathname.split('/').at(-1);
      if (!uid) {
        throw new GrafanaError(404, {});
      }
      return { uid, name: `Source ${uid.at(-1)}`, type: 'loki' };
    });
    const [opened] = openQuestions(
      [
        calls(['ask_user', { kind: 'datasource', question: 'Which data sources?', refs, multiple: true }]),
        says('Using five data sources.'),
      ],
      undefined,
      [askUserTool],
      lookup
    );
    await send(user);
    const group = within(await screen.findByRole('group', { name: 'Which data sources?' }));
    await armed(group);
    const choices = group.getAllByRole('checkbox');
    for (const choice of choices.slice(0, 5)) {
      await user.click(choice);
    }
    expect(choices[5]).toBeDisabled();
    await user.click(group.getByRole('button', { name: 'Answer' }));
    expect(await group.findByText('You chose: Source 1, Source 2, Source 3, Source 4, Source 5')).toBeVisible();
    expect(await sentAnswer(opened.requests)).not.toContain('source-6');
  });

  it.each([
    [
      'visualization',
      ['timeseries', 'stat'],
      'Trend over time',
      '{"label":"Trend over time","visualization":"timeseries"}',
    ],
    ['time_range', ['last_week', 'current'], 'Last week', '{"label":"Last week","from":"now-1w","to":"now"}'],
  ])('shows plain labels and returns the catalog values for %s', async (kind, ids, label, result) => {
    const user = userEvent.setup();
    const [opened] = openQuestions([calls(['ask_user', { kind, question: 'Which one?', ids }]), says('Done.')]);
    await send(user);
    const shown = await screen.findByRole('group', { name: 'Which one?' });
    const group = within(shown);
    expect(shown.textContent).not.toContain(ids[0]);
    if (kind === 'visualization') {
      expect(shown.querySelectorAll('svg path')).toHaveLength(2);
    }
    await armed(group);
    await user.click(group.getByRole('radio', { name: label }));
    expect(await group.findByText(`You chose: ${label}`)).toBeVisible();
    expect(await sentAnswer(opened.requests)).toContain(`[${result}]`);
  });
});
