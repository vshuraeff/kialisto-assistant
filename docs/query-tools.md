# Settings of the query tools

The assistant asks the user before it runs SQL that it wrote itself. The Queries tab of the plugin settings holds the
exceptions. On an SQL data source that is marked there, such SQL runs without a question. This holds for every user who
can query the source. The marks are read again at the start of each turn. When they cannot be read in time, the assistant
asks and a line above the input says why.

The mark also decides whether the assistant tests a new alert rule with SQL. The card of the rule appears in any case. On a
source without a mark, or when the check below fails, the query is not tested and the card says why.

Immediately before sending a query that depends on a mark, the assistant checks the current Grafana user and
organization against the page and reads the mark again. If either check fails, the query does not run and the next
free-form SQL call asks for approval. The checks and the query are separate requests. A change after the checks
and before Grafana receives the query can still take effect too late to prevent that query.

Without a mark the assistant reads a PostgreSQL table without a question only when nothing that the database owner wrote
can run with the read. The mark opens the rest too, because a read of it can run code of the owner or of an extension:

- views, foreign tables, and tables with a foreign child or partition
- tables with row-level security
- tables and materialized views with an added function or operator in an index, a check, a partition key or a statistics
  object, or with an added access method
- columns whose type comes from an extension or a user. Enums, and arrays and domains of built-in types, are open unless
  an added cast turns them into text

An index with an operator class of an extension, for example `pg_trgm`, does not close a table, so the code of that
extension can run without a question.

About the mark:

- Mark a source only when its database account has read rights and nothing else. Neither Grafana nor the plugin checks
  that.
- The mark belongs to the uid of the source. After a change of the database account or the address of a marked source,
  check the mark again.
- When two administrators save plugin settings at the same moment, one can overwrite the other. A mark that was just
  removed can then come back. Look at the list again after such a change.

The plugin limits what it reads and shows, but not the work of a data source. Set the limits of the sources too:

- Prometheus: the flag `--query.max-samples`, the most samples that one query loads into memory.
- Loki: `max_query_series` in `limits_config`, the most series that a metric query returns.
- PostgreSQL: `statement_timeout`, the longest time of one statement. Its default is no limit. Set it for the role of the
  data source: `ALTER ROLE grafana_reader SET statement_timeout = '30s'`.
