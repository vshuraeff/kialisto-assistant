import { defaultApprovalPolicy, type ApprovalPolicy } from '../agent/approvalPolicy';
import { estimateTokens } from '../agent/contextWindow';
import { toolDefinition } from '../agent/messages';
import type { SlashCommand } from '../chat/assistant';
import type { AssistantTool, Quickstart } from '../contracts';
import { inTime, TURN_WAIT_MS } from './inTime';
import type { AssistantSource } from './source';

export interface RegisteredSource {
  /** What the user reads when something of this source is missing. */
  name: string;
  /**
   * A function makes a source of its own for each session, so that what it reads for one counts in no other one. Nobody
   * subscribes to such a source, because nothing tells when a session ends.
   */
  source: AssistantSource | (() => Omit<AssistantSource, 'subscribe'>);
  /** The tools come from other servers, which decide how many there are and how large. They share a limit. */
  remote?: boolean;
}

/** What all sources give together at one moment. */
export interface Offer {
  tools: AssistantTool[];
  instructions: string;
  commands: SlashCommand[];
  quickstarts: Quickstart[];
  /** One sentence for the user for each thing that is missing. */
  problems: string[];
  /** Only for the tools of this offer. */
  approvalPolicy: ApprovalPolicy;
}

interface OpenSource extends Pick<RegisteredSource, 'name' | 'remote'> {
  source: Omit<AssistantSource, 'subscribe'>;
  /** What the newest refresh that ended says. A late end can only replace its own timeout. */
  outcome?: { number: number; failure?: string };
}

/** The sources as one session has them. */
export interface SourceView {
  /** Ends in time, whatever the sources do. One that is late still counts when it ends. */
  refresh(signal: AbortSignal): Promise<void>;
  collect(contextTokens: number): Offer;
}

/** Part of the context of the model that the definitions of remote tools can take. */
const REMOTE_SHARE = 1 / 4;

/** `onChange` is called when a later `collect` can give something else. */
export function createRegistry(registered: RegisteredSource[], onChange: () => void) {
  const shared = new Map<RegisteredSource, OpenSource>();
  for (const entry of registered) {
    if (typeof entry.source !== 'function') {
      shared.set(entry, { ...entry, source: entry.source });
    }
  }
  let refreshes = 0;

  function report(entry: OpenSource, number: number, failure?: string) {
    if (number >= (entry.outcome?.number ?? 0)) {
      entry.outcome = { number, failure };
    }
    // also without a new failure, because a source does not have to tell about its own changes
    onChange();
  }

  async function refreshOne(entry: OpenSource, signal: AbortSignal, number: number) {
    const work = Promise.resolve().then(() => entry.source.refresh(signal));
    const done = work.then(() => report(entry, number));
    try {
      await inTime(done, TURN_WAIT_MS);
    } catch (error) {
      if (!signal.aborted) {
        report(entry, number, `${entry.name} could not be refreshed: ${messageOf(error)}.`);
      }
    }
  }

  const createView = (entries: OpenSource[]): SourceView => ({
    async refresh(signal) {
      const number = ++refreshes;
      await Promise.all(entries.map((entry) => refreshOne(entry, signal, number)));
    },

    collect(contextTokens) {
      const problems = new Set(entries.flatMap(({ outcome }) => outcome?.failure ?? []));
      const read = <T>(entry: OpenSource, member: (source: OpenSource['source']) => T | undefined, empty: T): T => {
        try {
          return member(entry.source) ?? empty;
        } catch (error) {
          problems.add(`${entry.name} cannot be used now: ${messageOf(error)}.`);
          return empty;
        }
      };

      const owners = new Map<AssistantTool, OpenSource>();
      const byName = new Map<string, OpenSource>();
      for (const entry of entries) {
        for (const tool of read(entry, (source) => source.tools?.(), [])) {
          const first = byName.get(tool.name);
          if (first) {
            problems.add(
              `The tool "${tool.name}" of ${entry.name} is left out, because ${first.name} already has one with this name.`
            );
          } else {
            byName.set(tool.name, entry);
            owners.set(tool, entry);
          }
        }
      }

      const remote = [...owners].flatMap(([tool, { remote }]) => (remote ? [tool] : []));
      const unfitting = findUnfitting(remote, contextTokens * REMOTE_SHARE);
      unfitting.forEach((tool) => owners.delete(tool));
      if (unfitting.length > 0) {
        problems.add(
          `${unfitting.length} of ${remote.length} tools from other servers are left out, because their descriptions would take more than a quarter of the context of the model. Turn off servers that you do not need, or use a model with a larger context.`
        );
      }

      const instructions = entries.map((entry) => read(entry, (source) => source.instructions?.(), ''));
      const commands = entries.flatMap((entry) => read(entry, (source) => source.commands?.(), []));
      const quickstarts = entries.flatMap((entry) => read(entry, (source) => source.quickstarts?.(), []));
      for (const entry of entries) {
        const problem = read(entry, (source) => source.problem?.(), undefined);
        if (problem) {
          problems.add(problem);
        }
      }
      return {
        tools: [...owners.keys()],
        instructions: instructions.filter(Boolean).join('\n\n'),
        commands,
        quickstarts,
        problems: [...problems],
        approvalPolicy: (tool, args) =>
          defaultApprovalPolicy(tool, args) || owners.get(tool)?.source.runsWithoutApproval?.(tool, args) === true,
      };
    },
  });

  return {
    /** Separate from the creation, because a source can call the listener at once. */
    subscribe() {
      for (const { source } of registered) {
        try {
          if (typeof source !== 'function') {
            source.subscribe?.(onChange);
          }
        } catch {
          // its changes show from the next turn on, which reads every source anew
        }
      }
    },

    /** Without the sources that each session has for itself. */
    ...createView([...shared.values()]),

    /** For one session: its own sources, and the shared ones in the same places as in every other view. */
    openView: () =>
      createView(
        registered.flatMap((entry) => {
          const { source } = entry;
          return typeof source === 'function' ? { ...entry, source: source() } : (shared.get(entry) ?? []);
        })
      ),
  };
}

/** Ordered by name, so that the same tools are left out in every turn, whichever server answered first. */
function findUnfitting(tools: AssistantTool[], budget: number): AssistantTool[] {
  let used = 0;
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .filter((tool) => {
      // as a list of one, which counts the comma between two of them too
      const size = estimateTokens([toolDefinition(tool)]);
      const fits = used + size <= budget;
      used += fits ? size : 0;
      return !fits;
    });
}

function messageOf(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');
}
