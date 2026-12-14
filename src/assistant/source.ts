import type { SlashCommand } from '../chat/assistant';
import type { AssistantTool, Quickstart } from '../contracts';

/** A part that gives tools, instructions or commands to the chat. */
export interface AssistantSource {
  /**
   * Reads the current state. Called when the chat appears and at the start of each turn, for a source that belongs to
   * one session only at the start of its turns. Never rejects. A turn waits three seconds at most and then goes on with
   * what the other members return.
   */
  refresh(signal: AbortSignal): Promise<void>;
  /** The members below are synchronous and read right after refresh. */
  tools?(): AssistantTool[];
  instructions?(): string;
  /** Only for the tools of this source. The call runs without a question when the default policy or this allows it. */
  runsWithoutApproval?(tool: AssistantTool, args: object): boolean;
  commands?(): SlashCommand[];
  quickstarts?(): Quickstart[];
  /** Something the user must know, for example that the rules could not be loaded. */
  problem?(): string | undefined;
  /** Tells when a member returns something new. */
  subscribe?(listener: () => void): () => void;
}
