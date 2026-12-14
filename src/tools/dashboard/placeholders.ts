import { isObject } from '../../contracts/parse';

/** The value of one variable, from the page, from the saved dashboard or from the model. */
export interface VariableValue {
  /** A list when several can be chosen, also when only one is. */
  value: string | string[];
  /** What the user reads in place of the value. */
  text?: string;
  /** The value that stands for All. Grafana puts it into each query as it is written. */
  isRaw?: true;
}

interface VariableTraits {
  /** Several values can be chosen at once. */
  takesList: boolean;
  /** Grafana escapes the value of such a variable in PromQL and LogQL, and of no other. */
  isEscaped: boolean;
}

/** `unknown` says why the value is not certain. */
export type Variable = VariableTraits & (VariableValue | { unknown: string });
export type KnownVariable = VariableTraits & VariableValue;

/** By name. */
export type Variables = ReadonlyMap<string, Variable>;

export interface Placeholder {
  name: string;
  /** Asks for a property or a notation, as in `${job:regex}`. Empty for a plain one. */
  suffix: string;
}

/** The three notations: $name, ${name} and [[name]]. */
const PLACEHOLDER = /\$(\w+)|\$\{(\w+)([^}]*)\}|\[\[(\w+)((?::\w+)?)\]\]/g;

function readMatch([, plain, inBraces, suffix, old, oldSuffix]: RegExpExecArray | string[]): Placeholder {
  return { name: plain ?? inBraces ?? old, suffix: suffix || oldSuffix || '' };
}

/** All placeholders in the strings of a value. */
export function placeholdersIn(value: unknown): Placeholder[] {
  if (typeof value === 'string') {
    return [...value.matchAll(PLACEHOLDER)].map(readMatch);
  }
  return Array.isArray(value) || isObject(value) ? Object.values(value).flatMap(placeholdersIn) : [];
}

/** Puts values into a text. A placeholder stays when `write` gives nothing for it. */
export function fillText(text: string, write: (placeholder: Placeholder) => string | undefined): string {
  return text.replace(PLACEHOLDER, (...match: string[]) => write(readMatch(match)) ?? match[0]);
}
