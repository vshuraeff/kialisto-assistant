import { getBackendSrv, isFetchError } from '@grafana/runtime';

import { pageIdentityHeaders } from '../assistant/viewer';
import { PLUGIN_ID } from '../constants';
import {
  type Conversation,
  ContractError,
  type ErrorBody,
  parseConversation,
  parseConversationSummary,
  parseList,
  type Parser,
  toErrorBody,
} from '../contracts';
import type { ConversationStorage } from './recorder';

const CONVERSATIONS = `/api/plugins/${PLUGIN_ID}/resources/v1/conversations`;
/** For a request of the plugin backend on behalf of the user of this page. The chat shows failures itself. */
export const requestOptions = () => ({
  showErrorAlert: false,
  showSuccessAlert: false,
  validatePath: true,
  headers: pageIdentityHeaders(),
});

const recordPath = (id: string) => `${CONVERSATIONS}/${encodeURIComponent(id)}`;

/** Keeps conversations in the backend of this plugin. */
export const backendStorage: ConversationStorage = {
  list: async () =>
    (
      await answer(
        getBackendSrv().get<unknown>(CONVERSATIONS, undefined, undefined, requestOptions()),
        parseList(parseConversationSummary)
      )
    ).items,
  load: (id) =>
    answer(getBackendSrv().get<unknown>(recordPath(id), undefined, undefined, requestOptions()), parseRecord(id)),
  create: (input) => answer(getBackendSrv().post<unknown>(CONVERSATIONS, input, requestOptions()), parseConversation),
  update: (id, input) => answer(getBackendSrv().put<unknown>(recordPath(id), input, requestOptions()), parseRecord(id)),
  remove: (id, version, mode) =>
    answer(
      getBackendSrv().delete(
        `${recordPath(id)}?version=${version}${mode === 'permanent' ? '&permanent=true' : ''}`,
        undefined,
        requestOptions()
      ),
      () => undefined
    ),
};

/** Later saves go to the id of the answer, so it must be the record that was asked for. */
function parseRecord(id: string): Parser<Conversation> {
  return (value) => {
    const record = parseConversation(value);
    if (record.id !== id) {
      throw new ContractError('$.id', 'the requested id');
    }
    return record;
  };
}

/** Waits for an answer of the plugin backend. Every failure rejects with an ErrorBody. */
export async function answer<T>(request: Promise<unknown>, parse: Parser<T>): Promise<T> {
  try {
    return parse(await request);
  } catch (error) {
    throw describe(error);
  }
}

function describe(error: unknown): ErrorBody {
  if (isFetchError(error)) {
    return toErrorBody(error.status, error.data);
  }
  return {
    code: 'internal',
    message:
      error instanceof ContractError
        ? 'The plugin backend gave an answer that does not fit this version.'
        : 'Grafana could not be reached.',
  };
}
