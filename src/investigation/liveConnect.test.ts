import { expect, test, vi, mock } from 'bun:test';
import { mocked } from '../testMocks';
import { postChat } from '../agent/chatTransport';
import { calls, findTool, input, says, until } from '../agent/testSession';
import { connectAssistant } from '../assistant/connect';
import { getChat } from '../chat/assistant';
import type { ChatRequest, Status } from '../contracts';
import { readInvestigation } from './state';

mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({
    get: async () =>
      ({
        pluginVersion: '0.1.0',
        model: { ready: true, keySet: false, contextTokens: 50_000 },
        storage: { ready: true },
      }) satisfies Status,
  }),
}));
mock.module('../agent/chatTransport', () => ({ postChat: vi.fn() }));

test('the live connector binds instructions, actions and evidence to the opened conversation', async () => {
  const injected = { ...findTool(), name: 'investigation_propose' };
  const lookup = findTool();
  const requests: ChatRequest[] = [];
  const script = [
    calls(['find', { text: 'alpha result' }]),
    calls(['investigation_propose', { text: 'Alpha hypothesis' }]),
    says('Recorded the Alpha hypothesis.'),
    calls(['find', { text: 'beta result' }]),
    calls(['investigation_propose', { text: 'Beta hypothesis' }]),
    says('Recorded the Beta hypothesis.'),
    says('Continuing the investigation.'),
    says('Continuing the investigation.'),
    says('This turn is a chat.'),
  ];
  mocked(postChat).mockImplementation(async function* (request) {
    requests.push(request);
    const answer = script.shift();
    if (!answer) {
      throw new Error('unexpected model request');
    }
    yield* answer;
  });
  connectAssistant([
    {
      name: 'Fixture tools',
      source: { refresh: async () => {}, tools: () => [lookup, injected] },
    },
  ]);
  const open = await until(() => getChat().config.openSession);
  const alpha = open({ mode: 'investigation', entries: [] });
  const beta = open({ mode: 'investigation', entries: [] });
  try {
    await alpha.send(input('Investigate Alpha.'));
    await beta.send(input('Investigate Beta.'));
    expect(requests[0].tools?.map(({ function: tool }) => tool.name)).toEqual([
      'ask_user',
      'find',
      'investigation_propose',
      'investigation_observe',
      'investigation_finish',
    ]);
    expect(injected.execute).not.toHaveBeenCalled();
    const stateOf = (session: typeof alpha) => readInvestigation(session.getSnapshot().entries);
    const alphaEvidence = stateOf(alpha).evidence.get(1);
    const betaEvidence = stateOf(beta).evidence.get(1);
    expect(alphaEvidence).toMatchObject({ text: 'found alpha result' });
    expect(betaEvidence).toMatchObject({ text: 'found beta result' });
    expect(alphaEvidence?.entryId).not.toBe(betaEvidence?.entryId);

    await alpha.send(input('Continue Alpha.'));
    const alphaPrompt = requests.at(-1)?.messages[0].content;
    expect(alphaPrompt).toContain('Alpha hypothesis');
    expect(alphaPrompt).toContain('found alpha result');
    expect(alphaPrompt).not.toContain('Beta hypothesis');
    expect(alphaPrompt).not.toContain('found beta result');

    await beta.send(input('Continue Beta.'));
    const betaPrompt = requests.at(-1)?.messages[0].content;
    expect(betaPrompt).toContain('Beta hypothesis');
    expect(betaPrompt).toContain('found beta result');
    expect(betaPrompt).not.toContain('Alpha hypothesis');
    expect(betaPrompt).not.toContain('found alpha result');

    beta.setMode('chat');
    await beta.send(input('Switch to chat.'));
    expect(requests.at(-1)?.tools?.map(({ function: tool }) => tool.name)).toEqual(['ask_user', 'find']);
    expect(requests.at(-1)?.messages[0].content).not.toContain('investigation-state');
    expect(script).toHaveLength(0);
  } finally {
    alpha.dispose();
    beta.dispose();
  }
});
