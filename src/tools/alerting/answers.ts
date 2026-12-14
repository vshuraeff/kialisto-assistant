import { arrayOf, ContractError, jsonObject, object, string, tolerant, type Parser } from '../../contracts/parse';
import { ToolFailure } from '../query/request';

/**
 * Reads an answer of Grafana. One in another form must not pass for an empty one, so it throws. After a write that
 * means that its outcome is not known.
 */
export function readAnswer<T>(parse: Parser<T>, answer: unknown, what: string, afterWrite = false): T {
  try {
    return parse(answer);
  } catch {
    throw new ToolFailure(
      `Grafana sent ${what} in a form that this tool does not know.${afterWrite ? ' It is not known whether the change was made.' : ''}`,
      afterWrite
    );
  }
}

/** For text about a list: reads what it can, and counts the rest, so that the text can say so. */
export function readItems<T>(parse: Parser<T>, items: unknown[]): { known: T[]; unreadable: number } {
  const known = items.map((item) => tolerant(parse)(item)).filter((item) => item !== undefined);
  return { known, unreadable: items.length - known.length };
}

export const unreadableLines = (count: number, what: string): string[] =>
  count > 0 ? [`${count} ${what} have a form that this tool does not know.`] : [];

/** A list whose items are read one by one later. */
export const list = arrayOf((item) => item);

export const number: Parser<number> = (value, path = '$') => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ContractError(path, 'number');
  }
  return value;
};

/** An object with any names in it. */
export function mapOf<T>(parse: Parser<T>): Parser<Record<string, T>> {
  return (value, path = '$') =>
    Object.fromEntries(
      Object.entries(jsonObject(value, path)).map(([name, item]) => [name, parse(item, `${path}.${name}`)])
    );
}

/** Checks the fields of `parse` and keeps all the others too. */
export function withOthers<T>(parse: Parser<T>): Parser<T & Record<string, unknown>> {
  return (value, path) => ({ ...jsonObject(value, path), ...parse(value, path) });
}

export const named = object<{ name: string }>({ name: string });
