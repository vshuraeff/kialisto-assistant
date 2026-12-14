import { ContractError } from '../../contracts/parse';
import { quoted } from './text';

// every piece of text that comes from outside reaches the SQL through `identifier` or `textLiteral`.
// every compiled statement leaves through `compile`.
// every function, type and operator carries its schema pg_catalog. without it the owner of the database can put one of
// the same name in front, by a search_path or by argument types that fit better. IN looks up its operator by name too.

/** The request cannot become SQL. The message tells the model how to repair it. */
export class SqlRequestError extends Error {}

export interface DiscoveredColumn {
  name: string;
  /** As format_type writes it, but a type that was added to PostgreSQL has its schema. For a domain the type below it. */
  dataType: string;
  /** Reading the column runs nothing but PostgreSQL itself. False for a type of an extension, for example. */
  isBuiltIn: boolean;
}

export type SqlValue = string | number | boolean;

export type Compiled<T> = ({ ok: true } & T) | { ok: false; message: string };

/** `name` must come from the database, never from the request. */
export function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function operator(symbol: string): string {
  return `OPERATOR(pg_catalog.${symbol})`;
}

/**
 * The escapes leave no quote, backslash, `$` or bracket inside the literal, so neither a server setting nor the
 * text search of Grafana for macros and variables can change where it ends.
 */
export function textLiteral(text: string): string {
  if (/[\0\p{Surrogate}]/u.test(text)) {
    throw new SqlRequestError('A text value holds a NUL character or a broken Unicode character. Remove it.');
  }
  const escaped = text.replace(
    /[\p{Cc}'\\$[\]]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
  return `E'${escaped}'`;
}

type TypeKind = 'integer' | 'decimal' | 'text' | 'boolean' | 'uuid' | 'time' | 'other';

const TYPE_KINDS = new Map<string, TypeKind>([
  ['smallint', 'integer'],
  ['integer', 'integer'],
  ['bigint', 'integer'],
  ['numeric', 'decimal'],
  ['real', 'decimal'],
  ['double precision', 'decimal'],
  ['text', 'text'],
  ['character varying', 'text'],
  ['character', 'text'],
  ['boolean', 'boolean'],
  ['uuid', 'uuid'],
  ['timestamp with time zone', 'time'],
  ['timestamp without time zone', 'time'],
  ['date', 'time'],
]);

export function kindOf(column: DiscoveredColumn): TypeKind {
  return TYPE_KINDS.get(column.dataType) ?? 'other';
}

export function isNumeric(column: DiscoveredColumn): boolean {
  return ['integer', 'decimal'].includes(kindOf(column));
}

/** Enums, json, arrays and the rest are read as text, because not all of them can be compared or grouped. */
export function columnSql(column: DiscoveredColumn): string {
  const reference = `t.${identifier(column.name)}`;
  return kindOf(column) === 'other' ? `${reference}::pg_catalog.text` : reference;
}

/** For messages: at most 100 characters, on one line. */
export function quote(text: string): string {
  return quoted(text, 100);
}

export function describeColumn(column: DiscoveredColumn): string {
  return `${quote(column.name)} (${quote(column.dataType)})`;
}

/** Undefined outside the years 1000 to 9999, where the ISO text has another form. */
export function isoUtc(ms: number): string | undefined {
  const date = new Date(ms);
  const iso = Number.isNaN(date.getTime()) ? '' : date.toISOString();
  return /^[1-9]/.test(iso) ? iso : undefined;
}

/** `iso` comes from `isoUtc`. The literal does not depend on the time zone of the database session. */
export function momentLiteral(column: DiscoveredColumn, iso: string): string {
  switch (column.dataType) {
    case 'date':
      return momentOf(column, textLiteral(iso.slice(0, 10)));
    case 'timestamp without time zone':
      return momentOf(column, textLiteral(iso.slice(0, -1)));
    default:
      return momentOf(column, textLiteral(iso));
  }
}

/** A text that PostgreSQL reads as a moment of the type of the column. A zone in it counts for timestamptz only. */
export function momentOf(column: DiscoveredColumn, text: string): string {
  switch (column.dataType) {
    case 'date':
      return `${text}::pg_catalog.date`;
    case 'timestamp without time zone':
      return `${text}::pg_catalog.timestamp`;
    default:
      return `${text}::pg_catalog.timestamptz`;
  }
}

function parseMoment(column: DiscoveredColumn, value: SqlValue): string | undefined {
  const match = /^([1-9]\d{3}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?)(Z|[+-]\d\d:\d\d)?)?$/.exec(
    String(value)
  );
  if (!match) {
    return undefined;
  }
  const [, day, time, zone = 'Z'] = match;
  // Date can turn february 30 into march 2
  const dayExists = isoUtc(Date.parse(`${day}T00:00Z`))?.startsWith(day);
  if (!dayExists || (time && column.dataType === 'date')) {
    return undefined;
  }
  return isoUtc(Date.parse(`${day}T${time ?? '00:00'}${zone}`));
}

function numberLiteral(column: DiscoveredColumn, value: SqlValue): string | undefined {
  const pattern = kindOf(column) === 'integer' ? /^-?\d{1,40}$/ : /^-?\d{1,40}(\.\d{1,40})?(e-\d{1,3})?$/;
  const text = String(value);
  // a larger whole number has already lost digits in JSON
  const lostDigits = Number.isInteger(value) && !Number.isSafeInteger(value);
  if (lostDigits || !pattern.test(text)) {
    return undefined;
  }
  if (column.dataType !== 'real') {
    return text;
  }
  // without the cast a real is compared as double precision, and 0.1 is never equal to itself.
  // the cast fails for a number that a real cannot hold
  const rounded = Math.fround(Number(text));
  return Number.isFinite(rounded) && (rounded === 0) === (Number(text) === 0)
    ? `${text}::pg_catalog.float4`
    : undefined;
}

function literalFor(column: DiscoveredColumn, value: SqlValue): { sql: string | undefined; expected: string } {
  switch (kindOf(column)) {
    case 'integer':
      return { sql: numberLiteral(column, value), expected: 'a whole number, as a string when it is above 2^53' };
    case 'decimal':
      return { sql: numberLiteral(column, value), expected: 'a number, or a string such as "12.50"' };
    case 'boolean':
      return { sql: /^(true|false)$/.test(String(value)) ? String(value) : undefined, expected: 'true or false' };
    case 'uuid':
      return {
        sql: /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(String(value))
          ? `${textLiteral(String(value))}::pg_catalog.uuid`
          : undefined,
        expected: 'a uuid such as "00000000-0000-0000-0000-000000000000"',
      };
    case 'time': {
      const iso = parseMoment(column, value);
      return {
        sql: iso && momentLiteral(column, iso),
        expected:
          column.dataType === 'date' ? 'a date such as "2026-01-31"' : 'a UTC time such as "2026-01-31T08:00:00Z"',
      };
    }
    default: {
      // in a list the text would count as type text, which compares trailing spaces
      const type = column.dataType === 'character' ? '::pg_catalog.bpchar' : '';
      return {
        sql: typeof value === 'string' ? `${textLiteral(value)}${type}` : undefined,
        expected: 'a string in quotes',
      };
    }
  }
}

/** A literal of the type of the column, or a message that says what the column takes. */
export function valueLiteral(column: DiscoveredColumn, value: SqlValue): string {
  const { sql, expected } = literalFor(column, value);
  if (sql === undefined) {
    throw new SqlRequestError(
      `The value ${quote(String(value))} does not fit the column ${describeColumn(column)}. Send ${expected}.`
    );
  }
  return sql;
}

const MAX_SQL_CHARS = 20_000;

/** Runs `build` and checks the SQL it made. A request that does not fit gives a message instead of an exception. */
export function compile<T extends { sql: string }>(build: () => T): Compiled<T> {
  try {
    const result = build();
    // literals are escaped, so only a name can bring these in
    if (/[$\0\p{Surrogate}]|\[\[/u.test(result.sql)) {
      throw new SqlRequestError(
        'A table or column name in this request contains "$", "[[" or a broken character. Grafana would change such ' +
          'a name before the database sees it. Leave that column out, or write free-form SQL, which the user must approve.'
      );
    }
    if (result.sql.length > MAX_SQL_CHARS) {
      throw new SqlRequestError('The request is too long. Use shorter values, fewer filters or fewer columns.');
    }
    return { ok: true, ...result };
  } catch (error) {
    if (error instanceof SqlRequestError || error instanceof ContractError) {
      return { ok: false, message: error.message };
    }
    throw error;
  }
}
