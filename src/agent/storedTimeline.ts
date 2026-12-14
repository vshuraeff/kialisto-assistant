import type { ConversationEntry, ToolCall } from '../contracts';
import { jsonObject, tolerant } from '../contracts/parse';
import { askUserTool, checkQuestion, MIXED_QUESTION_REFUSAL_PREFIX, readQuestionAnswer } from './askUser';
import { readAnswerText, readUserMessage } from './messages';
import type { QuestionItem, TimelineItem, ToolItem } from './session';

const readQuestion = tolerant((value) => checkQuestion(String(value)));

/** Shows a stored conversation from its data alone. */
export function storedTimeline(entries: ConversationEntry[]): TimelineItem[] {
  const calls = new Map<string, ToolCall['function']>();
  return entries.flatMap(({ id, message, reasoning = '', display, provider, model }): TimelineItem[] => {
    switch (message.role) {
      case 'user':
        return [{ type: 'user', id, ...readUserMessage(message.content) }];
      case 'assistant':
        message.tool_calls?.forEach((call) => calls.set(call.id, call.function));
        return message.content || reasoning
          ? [
              {
                type: 'assistant',
                id,
                text: message.content ?? '',
                reasoning,
                streaming: false,
                ...(provider !== undefined && { provider }),
                ...(model !== undefined && { model }),
              },
            ]
          : [];
      case 'tool':
        return [toolItem(id, calls.get(message.tool_call_id), message.content, display)];
      default:
        return [];
    }
  });
}

function toolItem(
  id: string,
  call: ToolCall['function'] | undefined,
  content: string,
  display: ConversationEntry['display']
): ToolItem | QuestionItem {
  const { status, text } = readAnswerText(content);
  if (call?.name === askUserTool.name && (status === 'cancelled' || status === 'done')) {
    const checked = readQuestion(call.arguments);
    if (checked && 'question' in checked) {
      const written = status === 'done' ? readQuestionAnswer(text, checked.question.kind) : null;
      return {
        type: 'question',
        id,
        question: checked.question,
        answer: written?.text ?? null,
        ...(written?.typed && { typed: true }),
      };
    }
  }
  const item = { type: 'tool' as const, id, name: call?.name ?? '' };
  const args = tolerant((value) => jsonObject(JSON.parse(String(value))))(call?.arguments);
  const result = {
    text,
    truncated: /\n\[truncated: \d+ of \d+ characters shown\]$/.test(text),
    isError: status !== 'done',
    ...(display && { display }),
  };
  switch (status) {
    case 'refused':
      return {
        ...item,
        state: 'failed',
        result,
        ...(text.startsWith(MIXED_QUESTION_REFUSAL_PREFIX) && { modelOnly: true }),
      };
    case 'done':
    case 'failed':
      return { ...item, args, state: status, result };
    default:
      return { ...item, args, state: status };
  }
}
