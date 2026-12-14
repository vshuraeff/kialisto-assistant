import { isObject } from '../../contracts/parse';
import { pageHostname, redactAddresses } from '../../investigation/addresses';
import { GrafanaError } from '../query/grafana';
import { quotedName } from '../query/text';

/** Stands in an alert, and in the matcher of a silence, with the name of a contact point. */
export const RECEIVER_LABEL = '__grafana_receiver__';

/** People name a contact point after its address, and no address may reach the model. */
export function contactPointName(name: string, quote: (name: string) => string = quotedName): string {
  return withoutAddresses(name) === name ? quote(name) : '(a contact point whose name holds an address)';
}

/** The same text when it holds no address. */
export function withoutAddresses(text: string): string {
  // a hidden character or another width inside an address does not stop a reader
  const plain = text
    .normalize('NFKC')
    .replace(/[\t\n\r\u2028\u2029]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const redacted = redactAddresses(plain, pageHostname());
  return redacted === plain ? text : redacted;
}

/** For `catch` on a request with a contact point in it: the refusal can repeat its name. */
export function omitAddresses(error: unknown): never {
  if (!(error instanceof GrafanaError)) {
    throw error;
  }
  const clean = (text: unknown) => (typeof text === 'string' ? withoutAddresses(text) : undefined);
  const { status, body } = error;
  throw new GrafanaError(
    status,
    isObject(body) ? { message: clean(body.message), error: clean(body.error) } : clean(body)
  );
}

/** For `catch` on a request about contact points: only the status is left of an error. */
export function omitText(error: unknown): never {
  throw error instanceof GrafanaError ? new GrafanaError(error.status, undefined) : error;
}
