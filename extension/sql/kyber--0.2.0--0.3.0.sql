-- kyber 0.2.0 to 0.3.0. ASCII alone.
\echo Use "ALTER EXTENSION kyber UPDATE TO '0.3.0'" to load this file. \quit

-- A restore's row goes in through the checks kyber.expiry and kyber.loss_window make, its table held
-- from dropping until it commits, so that no row outlives its table for a later one to take its OID.
-- Replaced in place, which keeps the function's triggers and grants.
CREATE OR REPLACE FUNCTION kyber.check_owner() RETURNS trigger
  AS 'MODULE_PATHNAME', 'kyber_check_owner' LANGUAGE C;
-- A row 0.2.0 let in for a temporary table, or one whose table is gone, goes before a later table
-- can take its OID.
DELETE FROM kyber.expirations e WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_class c
  WHERE c.oid OPERATOR(pg_catalog.=) e.relid::pg_catalog.oid AND c.relpersistence OPERATOR(pg_catalog.<>) 't');
DELETE FROM kyber.loss_windows w WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_class c
  WHERE c.oid OPERATOR(pg_catalog.=) w.relid::pg_catalog.oid AND c.relpersistence OPERATOR(pg_catalog.<>) 't');

-- Making a table that references a proxy or a connection needs REFERENCES, which the database's
-- owner has and may grant: a close runs that table's foreign key and triggers in its own session, and
-- a key with no action keeps the row. The grant names pg_database_owner, not a role, so it holds in a
-- database made from a template with kyber in it, and after a change of owner.
REVOKE REFERENCES (id) ON kyber.proxies, kyber.connections FROM PUBLIC;
GRANT REFERENCES (id) ON kyber.proxies, kyber.connections TO pg_database_owner WITH GRANT OPTION;
-- A foreign key made before, by a role that may no longer make one, keeps working: each is named, for the
-- database's owner to drop, or to keep by granting its table's owner REFERENCES.
DO $$
DECLARE
  k record;
BEGIN
  FOR k IN
    SELECT con.conname, con.conrelid::pg_catalog.regclass AS tab, cls.relowner::pg_catalog.regrole AS owner, con.confrelid::pg_catalog.regclass AS target
    FROM pg_catalog.pg_constraint con JOIN pg_catalog.pg_class cls ON cls.oid OPERATOR(pg_catalog.=) con.conrelid
    WHERE con.contype OPERATOR(pg_catalog.=) 'f'
      AND con.confrelid OPERATOR(pg_catalog.=) ANY (ARRAY['kyber.proxies'::pg_catalog.regclass, 'kyber.connections'::pg_catalog.regclass]::pg_catalog.oid[])
      AND NOT pg_catalog.has_column_privilege(cls.relowner, con.confrelid, 'id', 'REFERENCES')
  LOOP
    RAISE WARNING 'foreign key % on table % references %, and its owner % no longer holds REFERENCES', k.conname, k.tab, k.target, k.owner
      USING DETAIL = 'Its ON DELETE action and its table''s triggers run in the session of whoever closes a connection or proxy it names.',
        HINT = 'Drop it, or grant its owner REFERENCES (id) if the role is trusted.';
  END LOOP;
END $$;

-- A foreign key onto kyber's tables takes a column of the type it references, or of a domain over
-- it: Postgres checks each row written to the referencing table by reading kyber's as its owner, and
-- a cast from any other type would run there, as that owner. 0.2.0 let one in; each is named, and
-- the update refuses until it is dropped. From here on, kyber holds each key to this as it is made,
-- in a session kyber is loaded in, and the trigger below loads it before any DDL command runs, under
-- session_replication_role = replica too.
CREATE FUNCTION kyber.check_existing_references() RETURNS void
  AS 'MODULE_PATHNAME', 'kyber_check_existing_references' LANGUAGE C;
SELECT kyber.check_existing_references();
DROP FUNCTION kyber.check_existing_references();
CREATE FUNCTION kyber.check_references() RETURNS event_trigger
  AS 'MODULE_PATHNAME', 'kyber_check_references' LANGUAGE C;
CREATE EVENT TRIGGER kyber_check_references ON ddl_command_start EXECUTE FUNCTION kyber.check_references();
ALTER EVENT TRIGGER kyber_check_references ENABLE ALWAYS;

-- A lapse is told by the clock, not by now(), which is when the caller's transaction began: one begun before a
-- proxy lapsed finds it lapsed too.
CREATE OR REPLACE FUNCTION kyber.open_proxy(lapse interval DEFAULT interval '30 seconds') RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
BEGIN
  PERFORM kyber.need_sweeper();
  IF lapse IS NULL OR lapse < interval '1 second' OR lapse > interval '1 day' THEN
    RAISE EXCEPTION 'a proxy''s lapse is from 1 second to 1 day' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO kyber.proxies (token_hash, lapse, expires_at) VALUES (sha256(convert_to(token, 'UTF8')), lapse, clock_timestamp() + lapse);
  RETURN token;
END
$$;

CREATE OR REPLACE FUNCTION kyber.renew_proxy(token text) RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
WITH renewed AS (
  UPDATE kyber.proxies p SET expires_at = clock_timestamp() + p.lapse
  WHERE p.token_hash = sha256(convert_to(token, 'UTF8')) AND p.expires_at > clock_timestamp()
  RETURNING 1
)
SELECT count(*) > 0 FROM renewed
$$;

CREATE OR REPLACE FUNCTION kyber.open_connection(proxy_token text, OUT id uuid, OUT token text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  proxy uuid;
BEGIN
  SELECT p.id INTO proxy FROM kyber.proxies p
  WHERE p.token_hash = sha256(convert_to(proxy_token, 'UTF8')) AND p.expires_at > clock_timestamp();
  IF proxy IS NULL THEN
    RAISE EXCEPTION 'kyber.open_connection: the proxy token names no open proxy'
      USING ERRCODE = 'invalid_parameter_value', DETAIL = 'It was closed, or it lapsed.', HINT = 'Open another with kyber.open_proxy().';
  END IF;
  token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO kyber.connections AS c (proxy_id, token_hash) VALUES (proxy, sha256(convert_to(token, 'UTF8'))) RETURNING c.id INTO id;
END
$$;

-- kyber-proxy's sessions register as an instance, whose WatchLocks are theirs alone and go with its
-- last session: they name its queries by its own numbers, which no other instance's sessions can name.
CREATE FUNCTION kyber.watch_register(instance text) RETURNS bigint
  AS 'MODULE_PATHNAME', 'kyber_watch_register' LANGUAGE C VOLATILE STRICT;
COMMENT ON FUNCTION kyber.watch_register(text) IS 'Registers this session as one of a kyber-proxy instance''s: the WatchLocks its sessions record are theirs alone, until the last one ends';
REVOKE EXECUTE ON FUNCTION kyber.watch_register(text) FROM PUBLIC;
