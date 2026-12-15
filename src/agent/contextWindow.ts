import {
  boundText,
  type ChatMessage,
  type ChatRequest,
  type ChatUsage,
  type ConversationEntry,
  type ToolDefinition,
} from '../contracts';
import { dataBlock } from './messages';
import type { ModelChoice } from './session';

// english prose has about 4 bytes per token. numbers and JSON, which fill most tool results, have fewer.
const BYTES_PER_TOKEN = 3;
const MAX_ANSWER_TOKENS = 8192;
/** Part of the budget that is left after a cut, so that not every later request cuts again. */
const TARGET_SHARE = 0.75;
const OLD_RESULT_CHARS = 400;

/** `scale` corrects the estimate for one model. */
export function estimateTokens(value: unknown, scale = 1): number {
  return Math.ceil((new TextEncoder().encode(JSON.stringify(value)).length / BYTES_PER_TOKEN) * scale);
}

/** Limit for the text of one tool result: with a few results in one round the newest round still fits. */
export function maxResultChars(limitTokens: number): number {
  return Math.min(20_000, Math.floor(limitTokens * 0.15 * BYTES_PER_TOKEN));
}

const summaryChars = (limitTokens: number) => Math.min(3000, Math.floor(limitTokens * 0.3));

interface Contents {
  entries: ConversationEntry[];
  /** Position of the user message that started the current turn. */
  turnStart: number;
  system: string;
  tools: ToolDefinition[];
  limitTokens: number;
  maxInputTokens?: number;
  /** Where the request goes. Answers of another provider or model go without their provider state. */
  choice?: ModelChoice;
}

/** Decides what of the conversation is sent. The entries themselves are never changed. */
export class ContextWindow {
  /** Corrects the estimate by what the model server counted. */
  private scale = 1;
  /** Entry ids of tool results that are sent shortened, with their size. */
  private readonly shortened = new Map<string, number>();
  /** Entries before this position are left out. It is always the start of a turn. */
  private start = 0;
  private summary = '';
  /** Entries from this position on were written after the latest cut, with what goes out now before them. */
  private writtenAfterCut = Infinity;

  tokens(value: unknown): number {
    return estimateTokens(value, this.scale);
  }

  /** Without the provider state, which is opaque and says little about the tokens that the model reads. */
  requestTokens(request: ChatRequest): number {
    return this.tokens({ ...request, messages: request.messages.map(withoutProviderState) });
  }

  learn(request: ChatRequest, { prompt_tokens }: ChatUsage) {
    if (prompt_tokens > 0) {
      // a server that counts only the tokens it did not find in its cache reports far too few
      this.scale = Math.min(4, Math.max(0.7, (prompt_tokens * this.scale) / this.requestTokens(request)));
    }
  }

  /**
   * Returns the messages to send. `compacted` is true when this call left out something new, and `fits` is false when
   * that was not enough. `summarize` gives undefined when the model could not do it.
   */
  /**
   * Size of the request that the next turn would send, before its own message. It makes the same cuts as `fit`, with a
   * summary of the longest size where one is needed, on a copy, so that this window stays as it is.
   */
  async estimate(contents: Contents): Promise<number> {
    const next = new ContextWindow();
    next.scale = this.scale;
    next.start = this.start;
    next.summary = this.summary;
    this.shortened.forEach((chars, id) => next.shortened.set(id, chars));
    const placeholder = 'x'.repeat(summaryChars(contents.limitTokens));
    const turnStart = contents.entries.length;
    await next.fit({ ...contents, turnStart }, async () => placeholder);
    return next.tokens([next.messages(contents), contents.tools]);
  }

  async fit(
    contents: Contents,
    summarize: (conversation: string) => Promise<string | undefined>
  ): Promise<{ messages: ChatMessage[]; compacted: boolean; fits: boolean }> {
    const { entries, turnStart, tools, limitTokens } = contents;
    const inputLimit = Math.min(limitTokens, contents.maxInputTokens ?? limitTokens);
    const budget = Math.min(inputLimit, limitTokens - Math.min(MAX_ANSWER_TOKENS, Math.floor(limitTokens / 4)));
    const target = budget * TARGET_SHARE;
    const size = (start = this.start) => this.tokens([this.messages(contents, start), tools]);
    if (size() <= budget) {
      return { messages: this.messages(contents, this.start, true), compacted: false, fits: true };
    }

    const leftOut = () => JSON.stringify([this.start, ...this.shortened]);
    const before = leftOut();
    const newestRound = entries.map(({ message }) => message.role === 'assistant').lastIndexOf(true);
    this.shorten(entries.slice(this.start, Math.max(turnStart, newestRound)), OLD_RESULT_CHARS, size() - target);

    if (size() > budget && this.start < turnStart) {
      const room = target - this.tokens('x'.repeat(summaryChars(limitTokens)));
      let start = this.start;
      do {
        start++;
      } while (start < turnStart && (entries[start].message.role !== 'user' || size(start) > room));
      const conversation = this.transcript(entries.slice(this.start, start), budget);
      const summary = conversation && (await summarize(conversation));
      // set together and only now, because a stop can end the turn while the model writes the summary
      this.start = start;
      this.summary = summary ? boundText(summary, summaryChars(limitTokens)).text : this.summary;
    }

    for (const chars of [2000, OLD_RESULT_CHARS]) {
      this.shorten(entries.slice(turnStart), chars, size() - budget);
    }
    const compacted = leftOut() !== before;
    if (compacted) {
      this.writtenAfterCut = entries.length;
    }
    return { messages: this.messages(contents, this.start, true), compacted, fits: size() <= inputLimit };
  }

  /**
   * `withState` keeps the provider state of the answers that the provider and model of the request wrote. The state
   * belongs to what came before the answer, so an answer after a part that goes out cut keeps it only when the model
   * wrote it after that cut.
   */
  messages(
    { entries, system, choice }: Pick<Contents, 'entries' | 'system' | 'choice'>,
    start = this.start,
    withState = false
  ): ChatMessage[] {
    const messages: ChatMessage[] = [{ role: 'system', content: system }];
    let summary = this.summary;
    // the turns before the start are left out, or a summary stands for them
    let changed = start > 0;
    for (const [offset, entry] of entries.slice(start).entries()) {
      const { id, message } = entry;
      if (message.role === 'tool') {
        const { text, truncated } = boundText(message.content, this.shortened.get(id) ?? Infinity);
        changed ||= truncated;
        messages.push({ ...message, content: text });
      } else if (message.role === 'user') {
        // the chat templates of some models refuse a user message that does not follow an answer
        if (messages.length > 1 && messages.at(-1)?.role !== 'assistant') {
          messages.push({ role: 'assistant', content: 'The turn ended without an answer.' });
        }
        messages.push(summary ? { role: 'user', content: `${summaryBlock(summary)}\n\n${message.content}` } : message);
        summary = '';
      } else if (
        withState &&
        (!changed || start + offset >= this.writtenAfterCut) &&
        entry.provider === choice?.provider &&
        entry.model === choice?.model
      ) {
        messages.push(message);
      } else {
        messages.push(withoutProviderState(message));
      }
    }
    return messages;
  }

  /** Cuts tool results, oldest first, until `excess` tokens are saved. */
  private shorten(entries: ConversationEntry[], chars: number, excess: number) {
    for (const { id, message } of entries) {
      if (excess <= 0) {
        return;
      }
      const current =
        message.role === 'tool' ? boundText(message.content, this.shortened.get(id) ?? Infinity).text : '';
      if (current.length > chars) {
        this.shortened.set(id, chars);
        excess -= this.tokens(current) - this.tokens(boundText(message.content ?? '', chars).text);
      }
    }
  }

  /** The text to summarize, with long messages cut so that it fits into one request. */
  private transcript(entries: ConversationEntry[], budget: number): string | undefined {
    for (let chars = 2000; chars >= 50; chars /= 2) {
      const lines = entries.map(({ message }) => {
        const calls = message.role === 'assistant' ? (message.tool_calls ?? []) : [];
        const texts = [
          message.content ?? '',
          ...calls.map((call) => `${call.function.name} ${call.function.arguments}`),
        ];
        return `${message.role}: ${boundText(texts.filter(Boolean).join('\n'), chars).text}`;
      });
      const text = [...(this.summary ? [summaryBlock(this.summary)] : []), ...lines].join('\n\n');
      // the rest is for the prompt of the summary
      if (this.tokens(text) <= budget * 0.8) {
        return text;
      }
    }
    return undefined;
  }
}

export function withoutProviderState(message: ChatMessage): ChatMessage {
  if (message.role !== 'assistant' || message.providerState === undefined) {
    return message;
  }
  const { role, content, tool_calls } = message;
  return { role, content, ...(tool_calls && { tool_calls }) };
}

function summaryBlock(summary: string): string {
  return dataBlock('conversation-summary', `Summary of the earlier conversation, made by the model.\n${summary}`);
}
