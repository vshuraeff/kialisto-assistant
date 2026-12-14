-- roles of the lab database; the host auth method is trust, so they have no passwords
CREATE ROLE lab_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE lab_writer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;

-- only a default: a session of the role can turn it off with SET. what keeps lab_reader from writing are its rights:
-- SELECT on the tables of 02-tables.sql, no CREATE in a schema, no temporary tables and none of the functions below
ALTER ROLE lab_reader SET default_transaction_read_only = on;

REVOKE CONNECT, TEMPORARY ON DATABASE lab FROM PUBLIC;
GRANT CONNECT ON DATABASE lab TO lab_reader, lab_writer;

-- functions that every role may call and that act outside the query: large objects, notifications, waits, advisory
-- locks, messages to the WAL, signals to other sessions of the same role. the NOTIFY command has no right to revoke
DO $$
DECLARE
  target regprocedure;
BEGIN
  FOR target IN
    SELECT p.oid::regprocedure FROM pg_catalog.pg_proc AS p
    WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proname = ANY (ARRAY[
      'lo_open', 'lo_close', 'loread', 'lowrite', 'lo_lseek', 'lo_lseek64', 'lo_tell', 'lo_tell64', 'lo_truncate',
      'lo_truncate64', 'lo_creat', 'lo_create', 'lo_from_bytea', 'lo_get', 'lo_put', 'lo_unlink', 'lo_import',
      'lo_export',
      'pg_notify', 'set_config',
      'pg_sleep', 'pg_sleep_for', 'pg_sleep_until',
      'pg_advisory_lock', 'pg_advisory_lock_shared', 'pg_advisory_xact_lock', 'pg_advisory_xact_lock_shared',
      'pg_try_advisory_lock', 'pg_try_advisory_lock_shared', 'pg_try_advisory_xact_lock',
      'pg_try_advisory_xact_lock_shared', 'pg_advisory_unlock', 'pg_advisory_unlock_shared', 'pg_advisory_unlock_all',
      'pg_logical_emit_message',
      'pg_cancel_backend', 'pg_terminate_backend'
    ])
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', target);
  END LOOP;
  IF pg_catalog.has_function_privilege('lab_reader', 'pg_catalog.pg_notify(text,text)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('lab_reader', 'pg_catalog.set_config(text,text,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'lab_reader still has EXECUTE on pg_notify or set_config';
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO lab_writer;

CREATE SCHEMA reporting;
