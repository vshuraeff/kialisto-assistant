# Answers for the query tools

The tests in `src/tools/query` play these files back. Each file holds the requests of one tool call, in their order,
with the status and the body that Grafana 13.4.0 gave.

They were recorded from the lab with its data stack (`LAB_DATA=1`, see the main README), by the tools themselves. They are
shortened only by whole rows, series and list entries. The tests compare the requests too, without moments, so a change
in a request needs a new recording.

`postgres-view.json` and `postgres-foreign.json` were read with `lab-postgres-reader` marked as read-only.

The schema `kinds` is not a part of the lab. An administrator of the database made it before the recording, readable for
both roles:

- `stored`: a materialized view
- `partitioned`: a partitioned table with partitions at two depths
- `foreign_table`: the foreign side of `public.settings`, with `postgres_fdw` and a server that points to the same
  database. `foreign_child` has such a table as the child of its child, `foreign_partition` has one as its partition
- `row_security`: a table with a policy. `secured_partition` has such a table as its partition
- `index_predicate`, `index_expression`, `index_operator`, `checked`, `checked_parent`, `partition_key`, `statistics`,
  `stored_index`: a function of the administrator, called with constants, in the place that the name says
- `access_method`: a table with an added access method
- `types`: one column for each way to a type: built in, enum, domain, array, composite, range and `citext`. The columns
  with `cast` in their name and `composite` have a cast to `text` that uses the function

The function raises an error for every role but the administrator, so a read that succeeds did not run it.

`postgres-insert-reader.json` and `postgres-insert-writer.json` are the same kind of statement on the read-only and on
the write-capable account.
