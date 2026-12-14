import { compile, operator, textLiteral, type Compiled } from './sqlText';

// what the database says about its tables. a SELECT on a table can run code that the owner of the database wrote, so
// these statements name a relation a table only when it has no place for such code.

/** The kinds that the statements of this file give. */
export const RELATION_KINDS = [
  'table',
  'materialized view',
  'view',
  'foreign table',
  'table with row security',
  'table with foreign parts',
  'relation with own code',
] as const;

/** `unknown` is every other answer. */
export type RelationKind = (typeof RELATION_KINDS)[number] | 'unknown';

/** When `listTablesSql` gives this many rows, more can exist. */
export const MAX_LISTED_TABLES = 500;

const IS = operator('=');
const IS_NOT = operator('<>');
/** What PostgreSQL brings itself has a lower oid than everything that was added later, by extensions too. */
const IS_BUILT_IN = `${operator('<')} 16384`;
const IS_ADDED = `${operator('>=')} 16384`;

// the statements work on sets. a subquery for each relation costs so much in the estimate of the planner that it
// compiles the statement first, which takes seconds

/** The relations that the account may use, which is what information_schema shows, and the schema has to be open too. */
const wanted = (condition: string, limit: number) => `wanted AS (
  SELECT c.oid AS id, c.relowner AS owner, n.nspname AS schema_name, c.relname AS table_name
  FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid ${IS} c.relnamespace
  WHERE c.relkind ${IS} ANY (E'{r,p,m,v,f}'::pg_catalog."char"[])
  AND n.nspname ${IS_NOT} E'information_schema' AND pg_catalog.left(n.nspname, 3) ${IS_NOT} E'pg_'
  AND pg_catalog.has_schema_privilege(n.oid, E'USAGE') AND (
    pg_catalog.pg_has_role(c.relowner, E'USAGE')
    OR pg_catalog.has_table_privilege(c.oid, E'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
    OR pg_catalog.has_any_column_privilege(c.oid, E'SELECT, INSERT, UPDATE, REFERENCES')
  )
  AND ${condition}
  ORDER BY n.nspname, c.relname
  LIMIT ${limit}
)`;

/**
 * The kind of each wanted relation. A SELECT reads the children and partitions too, at every depth, so each of them
 * has to fit.
 *
 * `added` holds the relations with an added function or operator in an index, a check, a partition key or a statistics
 * object. The planner computes calls with constant arguments there, whatever the query reads. What stands above a
 * relation counts too, because the key of a partitioned table is a part of what its partitions check.
 */
const KIND = `below(id, part) AS (
  SELECT wanted.id, wanted.id FROM wanted
  UNION SELECT below.id, i.inhrelid FROM below JOIN pg_catalog.pg_inherits AS i ON i.inhparent ${IS} below.part
), above(id, part) AS (
  SELECT wanted.id, wanted.id FROM wanted
  UNION SELECT above.id, i.inhparent FROM above JOIN pg_catalog.pg_inherits AS i ON i.inhrelid ${IS} above.part
), added(id) AS (
  SELECT COALESCE(x.indrelid, k.conrelid, s.stxrelid, d.objid)
  FROM pg_catalog.pg_depend AS d
  LEFT JOIN pg_catalog.pg_index AS x
    ON d.classid ${IS} E'pg_catalog.pg_class'::pg_catalog.regclass AND x.indexrelid ${IS} d.objid
  LEFT JOIN pg_catalog.pg_constraint AS k
    ON d.classid ${IS} E'pg_catalog.pg_constraint'::pg_catalog.regclass AND k.oid ${IS} d.objid
  LEFT JOIN pg_catalog.pg_statistic_ext AS s
    ON d.classid ${IS} E'pg_catalog.pg_statistic_ext'::pg_catalog.regclass AND s.oid ${IS} d.objid
  WHERE d.refobjid ${IS_ADDED} AND (
    d.refclassid ${IS} E'pg_catalog.pg_proc'::pg_catalog.regclass
    OR d.refclassid ${IS} E'pg_catalog.pg_operator'::pg_catalog.regclass
  )
), family(id, part, is_read) AS (
  SELECT below.id, below.part, true FROM below
  UNION ALL SELECT above.id, above.part, false FROM above
), kinds(id, kind) AS (
  SELECT family.id, CASE
    WHEN pg_catalog.bool_and(
      NOT p.oid ${IS} ANY (SELECT added.id FROM added) AND (
        NOT family.is_read
        OR p.relkind ${IS} ANY (E'{r,p,m}'::pg_catalog."char"[]) AND NOT p.relrowsecurity AND p.relam ${IS_BUILT_IN}
      )
    ) THEN CASE WHEN pg_catalog.bool_or(p.relkind ${IS} E'm') THEN E'materialized view' ELSE E'table' END
    WHEN pg_catalog.bool_or(p.relkind ${IS} E'v') THEN E'view'
    WHEN pg_catalog.bool_or(p.relkind ${IS} E'f' AND p.oid ${IS} family.id) THEN E'foreign table'
    WHEN pg_catalog.bool_or(p.relrowsecurity AND family.is_read) THEN E'table with row security'
    WHEN pg_catalog.bool_or(p.relkind ${IS} E'f' AND family.is_read) THEN E'table with foreign parts'
    ELSE E'relation with own code'
  END
  FROM family JOIN pg_catalog.pg_class AS p ON p.oid ${IS} family.part
  GROUP BY family.id
)`;

/**
 * The columns that the account may use, with their type below its domains, and whether reading them runs nothing but
 * PostgreSQL: each step through domains and arrays has to end at a type of PostgreSQL or at an enum. An added cast
 * counts, because we read many types as text.
 *
 * The compiler knows a type by its name. format_type leaves the schema out along the search_path, so an added type
 * called date would pass for the real one and bring its own casts. That is why an added type always gets its schema.
 */
const COLUMNS = `columns AS (
  SELECT a.attnum, a.attname, a.atttypid
  FROM wanted JOIN pg_catalog.pg_attribute AS a ON a.attrelid ${IS} wanted.id
  WHERE a.attnum ${operator('>')} 0 AND NOT a.attisdropped AND (
    pg_catalog.pg_has_role(wanted.owner, E'USAGE')
    OR pg_catalog.has_column_privilege(a.attrelid, a.attnum, E'SELECT, INSERT, UPDATE, REFERENCES')
  )
), steps(attnum, type, is_column) AS (
  SELECT columns.attnum, columns.atttypid, true FROM columns
  UNION ALL
  SELECT steps.attnum, CASE WHEN y.typtype ${IS} E'd' THEN y.typbasetype ELSE e.oid END,
    steps.is_column AND y.typtype ${IS} E'd'
  FROM steps
  JOIN pg_catalog.pg_type AS y ON y.oid ${IS} steps.type
  LEFT JOIN pg_catalog.pg_type AS e ON e.oid ${IS} y.typelem AND e.typarray ${IS} y.oid
  WHERE y.typtype ${IS} E'd' OR e.oid IS NOT NULL
), types(attnum, data_type, is_built_in) AS (
  SELECT
    steps.attnum,
    pg_catalog.max(
      CASE WHEN y.oid ${IS_ADDED} AND e.oid IS NULL
        THEN pg_catalog.concat(y.typnamespace::pg_catalog.regnamespace, E'.', y.typname)
        ELSE pg_catalog.replace(pg_catalog.format_type(y.oid, NULL), E'pg_catalog.', E'')
      END
    ) FILTER (WHERE steps.is_column AND y.typtype ${IS_NOT} E'd'),
    pg_catalog.bool_and(
      (y.oid ${IS_BUILT_IN} OR y.typtype ${IS} ANY (E'{d,e}'::pg_catalog."char"[]) OR e.oid IS NOT NULL)
      AND NOT y.oid ${IS} ANY (
        SELECT x.castsource FROM pg_catalog.pg_cast AS x
        WHERE x.casttarget ${IS} E'pg_catalog.text'::pg_catalog.regtype AND x.castfunc ${IS_ADDED}
      )
    )
  FROM steps
  JOIN pg_catalog.pg_type AS y ON y.oid ${IS} steps.type
  LEFT JOIN pg_catalog.pg_type AS e ON e.oid ${IS} y.typelem AND e.typarray ${IS} y.oid
  GROUP BY steps.attnum
)`;

/** Gives schema_name, table_name and kind. `search` is a part of a table name. */
export function listTablesSql(search = ''): Compiled<{ sql: string }> {
  return compile(() => {
    const part = `pg_catalog.lower(${textLiteral(search)})`;
    const condition = `pg_catalog.strpos(pg_catalog.lower(c.relname), ${part}) ${operator('>')} 0`;
    return {
      sql: `WITH RECURSIVE ${wanted(condition, MAX_LISTED_TABLES)}, ${KIND}
SELECT wanted.schema_name, wanted.table_name, kinds.kind
FROM wanted JOIN kinds ON kinds.id ${IS} wanted.id
ORDER BY wanted.schema_name, wanted.table_name`,
    };
  });
}

/**
 * Gives schema_name, table_name, kind, column_name, data_type and is_built_in. No rows: there is no such table for
 * this account. One statement gives the columns and the kind, so both belong to the same relation.
 */
export function listColumnsSql(table: { schema: string; name: string }): Compiled<{ sql: string }> {
  return compile(() => {
    const condition = `n.nspname ${IS} ${textLiteral(table.schema)} AND c.relname ${IS} ${textLiteral(table.name)}`;
    return {
      sql: `WITH RECURSIVE ${wanted(condition, 1)}, ${KIND}, ${COLUMNS}
SELECT wanted.schema_name, wanted.table_name, kinds.kind, columns.attname AS column_name, types.data_type, types.is_built_in
FROM wanted JOIN kinds ON kinds.id ${IS} wanted.id
CROSS JOIN columns JOIN types ON types.attnum ${IS} columns.attnum
ORDER BY columns.attnum`,
    };
  });
}
