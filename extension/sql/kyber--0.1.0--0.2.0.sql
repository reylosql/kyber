-- kyber 0.1.0 to 0.2.0. ASCII alone, as the install script is.
\echo Use "ALTER EXTENSION kyber UPDATE TO '0.2.0'" to load this file. \quit

-- Loss windows (tick.c). A table's window is how long a crash may take back its acknowledged
-- commits: a transaction that writes only such tables commits without waiting for its flush, and
-- one background worker for the server flushes by the end of each window. kyber.loss_window is the
-- way to write this table: it checks that the role owns the table, and tells every backend.
-- pg_dump keeps the rows, naming each table. A dropped table's row goes with it (the event
-- trigger), so that a table that takes its OID later does not take its window.
CREATE TABLE kyber.loss_windows (
  relid regclass PRIMARY KEY,
  loss_window interval NOT NULL
);
SELECT pg_catalog.pg_extension_config_dump('kyber.loss_windows', '');
GRANT SELECT ON kyber.loss_windows TO PUBLIC;

CREATE FUNCTION kyber.loss_window(rel regclass, loss_window interval) RETURNS interval
  AS 'MODULE_PATHNAME', 'kyber_set_loss_window' LANGUAGE C VOLATILE;
COMMENT ON FUNCTION kyber.loss_window(regclass, interval) IS 'Declares how long a crash may take back this table''s acknowledged commits, from 1 ms to 1 minute; null or 0 ends it. Its owner may. Needs kyber preloaded';

CREATE FUNCTION kyber.loss_window(rel regclass) RETURNS interval
  LANGUAGE sql STABLE
  RETURN coalesce((SELECT w.loss_window FROM kyber.loss_windows w WHERE w.relid = rel), interval '0');
COMMENT ON FUNCTION kyber.loss_window(regclass) IS 'How long a crash may take back this table''s acknowledged commits: 0 for none';

CREATE FUNCTION kyber.forget_loss_windows() RETURNS event_trigger
  AS 'MODULE_PATHNAME', 'kyber_forget_loss_windows' LANGUAGE C;
CREATE EVENT TRIGGER kyber_forget_loss_windows ON sql_drop EXECUTE FUNCTION kyber.forget_loss_windows();
