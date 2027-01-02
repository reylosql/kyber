-- kyber 0.3.0 to 0.4.0. ASCII alone.
\echo Use "ALTER EXTENSION kyber UPDATE TO '0.4.0'" to load this file. \quit

-- A table with rows past the column's time already is refused, unless the call says to delete them:
-- they went at the next sweep, so that created_at, named by mistake, emptied the table. A table whose
-- rows expire already goes on as it was. Replaced in place, which keeps the function's grants and
-- what depends on it; the form with delete_expired is a function of its own, which whoever may
-- execute this one may call (kyber_declare_expiry), so a lock-down holds for both.
CREATE OR REPLACE FUNCTION kyber.expiry(rel regclass, column_name name) RETURNS name
  AS 'MODULE_PATHNAME', 'kyber_declare_expiry' LANGUAGE C VOLATILE;
COMMENT ON FUNCTION kyber.expiry(regclass, name) IS 'Names the timestamptz column at whose time each row of this table is deleted; null ends it. Its owner may. Needs kyber preloaded, and an index that leads with the column. Refuses a table with rows past that time already, which delete_expired => true deletes';
CREATE FUNCTION kyber.expiry(rel regclass, column_name name, delete_expired boolean) RETURNS name
  AS 'MODULE_PATHNAME', 'kyber_declare_expiry' LANGUAGE C VOLATILE;
COMMENT ON FUNCTION kyber.expiry(regclass, name, boolean) IS 'The same, where delete_expired => true deletes the rows past that time already. Whoever may execute kyber.expiry(regclass, name) may';
