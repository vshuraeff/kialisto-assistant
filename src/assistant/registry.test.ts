import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { estimateTokens } from '../agent/contextWindow';
import { toolDefinition } from '../agent/messages';
import { findTool, renameTool } from '../agent/testSession';
import type { AssistantTool } from '../contracts';
import { createRegistry, type RegisteredSource } from './registry';
import type { AssistantSource } from './source';

const idle = async () => {};
const never = () => new Promise<void>(() => {});
const named = <T extends AssistantTool>(tool: T, name: string): T => ({ ...tool, name });

function entry(name: string, source: Partial<AssistantSource>, remote?: boolean): RegisteredSource {
  return { name, source: { refresh: idle, ...source }, remote };
}

function setup(...entries: RegisteredSource[]) {
  const onChange = vi.fn();
  return { onChange, registry: createRegistry(entries, onChange) };
}

const signal = new AbortController().signal;

it('joins what the sources give, in their order', () => {
  const [find, rename] = [findTool(), renameTool()];
  const command = { name: 'slow', description: 'Find slow queries', prompt: 'Find slow queries' };
  const { registry } = setup(
    entry('A', { tools: () => [find], instructions: () => 'Use UTC.' }),
    entry('B', {}),
    entry('C', { tools: () => [rename], instructions: () => 'Be short.', commands: () => [command] })
  );
  expect(registry.collect(1000)).toMatchObject({
    tools: [find, rename],
    instructions: 'Use UTC.\n\nBe short.',
    commands: [command],
    problems: [],
  });
});

it('a source that throws everywhere is named once, and the others still count', () => {
  const broken = () => {
    throw new Error('broken.');
  };
  const { registry } = setup(
    entry('Bad', { tools: broken, instructions: broken, commands: broken, problem: broken }),
    entry('Good', { tools: () => [findTool()], problem: () => 'The rules are old.' })
  );
  const { tools, problems } = registry.collect(1000);
  expect(tools).toHaveLength(1);
  expect(problems).toEqual(['Bad cannot be used now: broken.', 'The rules are old.']);
});

describe('one name twice', () => {
  it('takes the tool of the first source, reports the other one, and asks only the first about approval', () => {
    const [first, second] = [renameTool(), renameTool()];
    const permissive = vi.fn(() => true);
    const { registry } = setup(
      entry('First', { tools: () => [first] }),
      entry('Second', { tools: () => [second], runsWithoutApproval: permissive })
    );
    const { tools, problems, approvalPolicy } = registry.collect(1000);
    expect(tools).toEqual([first]);
    expect(tools[0]).toBe(first);
    expect(problems).toEqual([
      'The tool "rename" of Second is left out, because First already has one with this name.',
    ]);
    expect(approvalPolicy(first, {})).toBe(false);
    expect(approvalPolicy(second, {})).toBe(false);
    expect(permissive).not.toHaveBeenCalled();
  });
});

describe('a source that each session has for itself', () => {
  it('refreshes and fails for one session only, and keeps its place among the shared ones', async () => {
    const made: Array<Mock<(signal: AbortSignal) => Promise<void>>> = [];
    const refreshShared = vi.fn(idle);
    const shared = named(findTool(), 'shared');
    const own = () => {
      const refresh = vi.fn<(...args: [AbortSignal]) => Promise<void>>(idle);
      made.push(refresh);
      return { refresh, tools: () => [named(findTool(), `own_${made.indexOf(refresh)}`)] };
    };
    const { registry } = setup(
      { name: 'Own', source: own },
      entry('Shared', { refresh: refreshShared, tools: () => [shared] })
    );
    const views = [registry.openView(), registry.openView()];
    const offers = () => [...views, registry].map((view) => view.collect(1000));
    expect(offers().map(({ tools }) => tools.map(({ name }) => name))).toEqual([
      ['own_0', 'shared'],
      ['own_1', 'shared'],
      ['shared'],
    ]);
    expect(offers()[1].tools[1]).toBe(shared);

    made[0].mockRejectedValueOnce(new Error('no marks'));
    await Promise.all(views.map((view) => view.refresh(signal)));
    expect(made.map((refresh) => refresh.mock.calls.length)).toEqual([1, 1]);
    expect(refreshShared).toHaveBeenCalledTimes(2);
    expect(offers().map(({ problems }) => problems)).toEqual([['Own could not be refreshed: no marks.'], [], []]);

    refreshShared.mockRejectedValueOnce(new Error('down'));
    await views[1].refresh(signal);
    const down = 'Shared could not be refreshed: down.';
    expect(offers().map(({ problems }) => problems)).toEqual([
      ['Own could not be refreshed: no marks.', down],
      [down],
      [down],
    ]);
  });
});

describe('remote tools', () => {
  const remoteTools = ['d', 'a', 'c', 'b'].map((name) => named(findTool(), name));
  const size = estimateTokens([toolDefinition(remoteTools[0])]);
  const names = (tools: AssistantTool[]) => tools.map(({ name }) => name);

  it('share a quarter of the context, and whole tools are left out by name, whatever the order of the source', () => {
    const own = named(renameTool(), 'z_own');
    for (const tools of [remoteTools, [...remoteTools].reverse()]) {
      const { registry } = setup(
        entry('Own', { tools: () => [own] }),
        entry('One', { tools: () => tools.slice(0, 2) }, true),
        entry('Two', { tools: () => tools.slice(2) }, true)
      );
      const offer = registry.collect(size * 2 * 4);
      expect(names(offer.tools).sort()).toEqual(['a', 'b', 'z_own']);
      expect(offer.problems).toEqual([expect.stringContaining('2 of 4 tools from other servers are left out')]);
      expect(estimateTokens(offer.tools.filter((tool) => tool !== own).map(toolDefinition))).toBeLessThanOrEqual(
        size * 2
      );
    }
  });

  it('a tool that is too large alone does not push out the ones after it', () => {
    const large = { ...named(findTool(), '_first'), description: 'x'.repeat(20_000) };
    const { registry } = setup(entry('One', { tools: () => [large, ...remoteTools] }, true));
    expect(names(registry.collect(size * 4 * 4).tools)).toEqual(['d', 'a', 'c', 'b']);
  });

  it('own tools go out even when they are larger than the share', () => {
    const { registry } = setup(entry('Own', { tools: () => remoteTools }));
    expect(registry.collect(4)).toMatchObject({ tools: remoteTools, problems: [] });
  });
});

describe('refresh', () => {
  beforeEach(() => installClock());
  afterEach(() => restoreClock());

  it('contains a source that throws and one that rejects, and forgets the failure after the next success', async () => {
    const good = vi.fn(idle);
    const throwing = vi.fn((): Promise<void> => {
      throw new Error('no network');
    });
    const { registry, onChange } = setup(
      entry('Rules', { refresh: throwing }),
      entry('Skills', { refresh: () => Promise.reject('down') }),
      entry('Good', { refresh: good })
    );
    await registry.refresh(signal);
    expect(good).toHaveBeenCalledWith(signal);
    expect(registry.collect(1000).problems.sort()).toEqual([
      'Rules could not be refreshed: no network.',
      'Skills could not be refreshed: down.',
    ]);
    throwing.mockImplementation(idle);
    onChange.mockClear();
    await registry.refresh(signal);
    expect(onChange).toHaveBeenCalled();
    expect(registry.collect(1000).problems).toEqual(['Skills could not be refreshed: down.']);
  });

  it('waits three seconds for a source that never ends, and still takes an answer that comes later', async () => {
    let finish = () => {};
    const late = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { registry } = setup(entry('Slow', { refresh: () => late }), entry('Good', {}));
    const ended = vi.fn();
    const refresh = registry.refresh(signal).then(ended);
    await clock.tickAsync(2999);
    expect(ended).not.toHaveBeenCalled();
    await clock.tickAsync(1);
    await refresh;
    expect(registry.collect(1000).problems).toEqual(['Slow could not be refreshed: there was no answer in time.']);
    finish();
    await clock.tickAsync(0);
    expect(registry.collect(1000).problems).toEqual([]);
  });

  it('an older refresh changes nothing about the outcome of a newer one, whether it works or fails', async () => {
    const ends: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const refresh = () => new Promise<void>((resolve, reject) => ends.push({ resolve, reject }));
    const { registry } = setup(entry('Slow', { refresh }));
    const problems = () => registry.collect(1000).problems;
    const timeout = ['Slow could not be refreshed: there was no answer in time.'];

    for (const end of ['resolve', 'reject'] as const) {
      ends.length = 0;
      void registry.refresh(signal);
      await clock.tickAsync(1000);
      void registry.refresh(signal);
      await clock.tickAsync(0);
      ends[1].reject(new Error('refused'));
      await clock.tickAsync(0);
      expect(problems()).toEqual(['Slow could not be refreshed: refused.']);
      ends[0][end](new Error('older'));
      await clock.tickAsync(5000);
      expect(problems()).toEqual(['Slow could not be refreshed: refused.']);
    }

    ends.length = 0;
    void registry.refresh(signal);
    void registry.refresh(signal);
    await clock.tickAsync(3000);
    ends[0].resolve();
    await clock.tickAsync(0);
    expect(problems()).toEqual(timeout);
    ends[1].resolve();
    await clock.tickAsync(0);
    expect(problems()).toEqual([]);
  });

  it('does not report an old refresh that fails after a newer one worked, nor one that the user stopped', async () => {
    const refresh = vi.fn(idle).mockImplementationOnce(never);
    const { registry } = setup(entry('Slow', { refresh }));
    const first = registry.refresh(signal);
    await registry.refresh(signal);
    await clock.tickAsync(3000);
    await first;
    expect(registry.collect(1000).problems).toEqual([]);

    const controller = new AbortController();
    refresh.mockImplementationOnce(never);
    const stopped = registry.refresh(controller.signal);
    controller.abort();
    await clock.tickAsync(3000);
    await stopped;
    expect(registry.collect(1000).problems).toEqual([]);
  });
});
