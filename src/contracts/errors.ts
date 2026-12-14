import { isObject, nonEmptyString, object, oneOf, optional, positiveInteger, string, tolerant } from './parse';

/** Stable codes. The HTTP status of each one is in testdata/contract/vocabulary.json. */
export const ERROR_CODES = [
  'invalid_request',
  'identity_missing',
  'identity_changed',
  'forbidden',
  'not_found',
  'version_conflict',
  'already_exists',
  'payload_too_large',
  'too_many_requests',
  'approval_required',
  'model_not_allowed',
  'model_incompatible',
  'destination_denied',
  'not_configured',
  'storage_unavailable',
  'upstream_unreachable',
  'upstream_timeout',
  'upstream_auth_failed',
  'upstream_error',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorBody {
  code: ErrorCode;
  /** Safe to show to the user. Branch on `code`, never on this text. */
  message: string;
  /** JSON path of the rejected request field, for example `headers[0].name`. */
  field?: string;
  contextTokens?: number;
}

/** Body of every non-2xx response, and of the error frame inside a chat stream. */
export interface ErrorResponse {
  error: ErrorBody;
}

export const parseErrorBody = object<ErrorBody>({
  code: oneOf(ERROR_CODES),
  message: nonEmptyString,
  field: optional(string),
  contextTokens: optional(positiveInteger),
});

/**
 * Turns any failed response into an ErrorBody. Grafana and reverse proxies answer some requests before
 * the plugin sees them, with `{message}` or with no JSON at all, so the status is the fallback.
 */
export function toErrorBody(status: number, body: unknown): ErrorBody {
  const source = isObject(body) ? body : {};
  const message = typeof source.message === 'string' ? source.message : `Request failed with status ${status}`;
  return tolerant(parseErrorBody)(source.error) ?? { code: codeForStatus(status), message };
}

function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'invalid_request';
    case 401:
      return 'identity_missing';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 413:
      return 'payload_too_large';
    case 429:
      return 'too_many_requests';
    default:
      return 'internal';
  }
}
