// The extension's SQL surface as other roles meet it: what kyber runs in a session not its own, and the rows of its tables that name a relation. Needs kyber in the test database; the rows' tests need it preloaded.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Postgres } from "./reference/index.ts";
import { dropWithWorker, liveSkip, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);
const name = "kyber_test_surface";
const role = (s: string) => `kybersurface_${s}`;
const [MALLORY, OWNER] = ["mallory", "owner"].map(role) as [string, string];

describe("the extension's SQL surface", { skip }, () => {
  const at = (user?: string) => Object.assign(new URL(url!), { pathname: `/${name}`, ...(user ? { username: user } : {}) }).href;
  const admin = new Postgres(url!, { max: 1 });
  let sql: Postgres;
  let preloaded = false;
  const clients: Postgres[] = [];
  const client = (user?: string) => {
    const c = new Postgres(at(user), { max: 1 });
    clients.push(c);
    return c;
  };
  const drop = async () => {
    await dropWithWorker(admin, name);
    for (const r of [MALLORY, OWNER]) await admin.query(`drop role if exists ${r}`);
  };
  before(async () => {
    await drop();
    await admin.query(`create role ${MALLORY} login`);
    await admin.query(`create role ${OWNER} login`);
    // As on a managed Postgres: the app's role owns the database, and a superuser makes the extension.
    await admin.query(`create database ${name} owner ${OWNER} template template0`);
    sql = new Postgres(at(), { max: 1 });
    await sql.query("create extension kyber");
    await sql.query(`grant create on schema public to ${MALLORY}, ${OWNER}`);
    preloaded = JSON.parse((await sql.query<{ s: string }>("select kyber.server() as s"))[0]!.s).preloaded;
  });
  after(async () => {
    try {
      for (const c of clients) await c.end();
      await sql.end();
      await drop();
    } finally {
      await admin.end();
    }
  });

  test("kyber's own statements resolve nothing in the caller's search_path, so an operator a role made there never runs as whoever calls them", async () => {
    // A role makes operators that would win over pg_catalog's in a session whose search_path names its schema first: an exact match for `oid = regclass`, which pg_catalog lacks, and the common comparisons shadowed outright. Each one refuses, so a statement of kyber's that finds one fails.
    await sql.query(`create schema hostile authorization ${MALLORY}`);
    const mallory = client(MALLORY);
    const shadow = async (op: string, left: string, right: string) => {
      const fn = `hostile.hijack_${left}_${right}`;
      await mallory.query(`create or replace function ${fn}(${left}, ${right}) returns boolean language plpgsql as $$ begin raise exception 'hijacked as %', current_user; end $$`);
      await mallory.query(`create operator hostile.${op} (leftarg = ${left}, rightarg = ${right}, function = ${fn})`);
    };
    await shadow("=", "oid", "regclass");
    for (const [op, type] of [["=", "oid"], ["=", "name"], ["=", "text"], ["=", "uuid"], ["=", "bytea"], ["<=", "timestamptz"], ["<", "timestamptz"], ["=", "regclass"]] as const) await shadow(op, type, type);
    await mallory.query("grant usage on schema hostile to public");

    // A superuser whose search_path names that schema, as `"$user", public` does where a role may create in public.
    const su = client();
    await su.query("set search_path = hostile, pg_catalog, public");
    const steps: [string, string][] = [
      ["create", "create table public.s_expiring (id int primary key, ends timestamptz)"],
      ["index", "create index s_expiring_ends on public.s_expiring (ends)"],
      ["alter", "alter table public.s_expiring add column note text"],
      ["unlogged", "create unlogged table public.s_tracked (id int primary key)"],
      ["track", "select kyber.track('public.s_tracked')"],
      ["alter tracked", "alter table public.s_tracked add column v int"],
    ];
    // Proxies, expiry and loss windows need the server's background workers (kyber.need_sweeper).
    if (preloaded)
      steps.push(
        ["proxy", "select kyber.open_proxy() is not null"],
        ["expiry", "select kyber.expiry('public.s_expiring', 'ends')"],
        ["rename", "alter table public.s_expiring rename column ends to ends_at"],
        ["read", "select kyber.expiry('public.s_expiring')"],
        ["loss window", "select kyber.loss_window('public.s_tracked2', '1 second')"],
        ["window read", "select kyber.loss_window('public.s_tracked2')"],
      );
    steps.push(["drop index", "drop index if exists public.s_other"], ["drop", "drop table public.s_expiring"], ["drop tracked", "drop table public.s_tracked"]);
    if (preloaded) await su.query("create table public.s_tracked2 (id int primary key)");
    for (const [what, statement] of steps) await su.query(statement).catch((e: Error) => assert.fail(`${what}: ${e.message}`));
    if (preloaded) await su.query("drop table public.s_tracked2");
  });

  test("a row of kyber.expirations or kyber.loss_windows goes with its table, though the drop's snapshot predates the row: one kyber.expiry or kyber.loss_window writes, and one a restore inserts", async () => {
    const owner = client(OWNER);
    const dropper = client(OWNER);
    const declarations: [string, string][] = [
      ["r_restored_expiry", "insert into kyber.expirations values ('r_restored_expiry', 'ends')"],
      ["r_restored_window", "insert into kyber.loss_windows values ('r_restored_window', '1 second')"],
    ];
    // Both need the server's background workers.
    if (preloaded)
      declarations.push(["r_expiring", "select kyber.expiry('r_expiring', 'ends')"], ["r_windowed", "select kyber.loss_window('r_windowed', '1 second')"]);
    for (const [table, declare] of declarations) {
      await owner.query(`create table ${table} (id int primary key, ends timestamptz)`);
      if (table === "r_expiring") await owner.query("create index on r_expiring (ends)");
      const [{ oid }] = (await owner.query<{ oid: number }>(`select '${table}'::regclass::oid as oid`)) as [{ oid: number }];
      // The declaration holds the table, so the drop waits for it; the drop's REPEATABLE READ snapshot was taken before the declaration committed.
      let dropping: Promise<void> = Promise.resolve();
      await owner.transaction(async (tx) => {
        await tx.query(declare);
        let snapshot!: () => void;
        const taken = new Promise<void>((r) => (snapshot = r));
        dropping = dropper.transaction(
          async (rr) => {
            await rr.query("select 1");
            snapshot();
            await rr.query(`drop table ${table}`);
          },
          { isolationLevel: "RepeatableRead" },
        );
        await taken;
        await sleep(200);
      });
      await dropping;
      assert.deepEqual(
        await sql.query("select (select count(*)::int from kyber.expirations where relid::oid = $1) + (select count(*)::int from kyber.loss_windows where relid::oid = $1) as n", [oid]),
        [{ n: 0 }],
        `${table}: no row names its OID, which a table made later could take`,
      );
    }
  });

  test("a row a restore inserts into kyber.expirations or kyber.loss_windows passes the checks kyber.expiry and kyber.loss_window make: no temporary table, which its session drops with no event trigger, and an expiry's column a timestamptz", async () => {
    const owner = client(OWNER);
    const mallory = client(MALLORY);
    const refusal = async (db: Postgres, statement: string) => {
      try {
        await db.query(statement);
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    };
    await owner.query("create table k_rows (id int primary key, ends timestamptz, note text)");
    await owner.query("create temp table k_temp (id int primary key, ends timestamptz)");
    assert.match(await refusal(owner, "insert into kyber.expirations values ('k_temp', 'ends')"), /"k_temp" is temporary/);
    assert.match(await refusal(owner, "insert into kyber.loss_windows values ('k_temp', '1 second')"), /"k_temp" is temporary/);
    assert.match(await refusal(owner, "insert into kyber.expirations values ('k_rows', 'note')"), /column "note" is text, and a row's time to expire is a timestamptz/);
    assert.match(await refusal(owner, "insert into kyber.expirations values ('k_rows', 'xmin')"), /"xmin" is a system column/);
    assert.match(await refusal(owner, "insert into kyber.expirations values ('k_rows', 'gone')"), /column "gone" of relation "k_rows" does not exist/);
    assert.match(await refusal(owner, "insert into kyber.expirations values (4000000000, 'ends')"), /must be owner of table 4000000000/);
    assert.match(await refusal(mallory, "insert into kyber.expirations values ('public.k_rows', 'ends')"), /must be owner of table k_rows/);
    assert.match(await refusal(mallory, "insert into kyber.loss_windows values ('public.k_rows', '1 second')"), /must be owner of table k_rows/);
    await owner.query("insert into kyber.expirations values ('k_rows', 'ends')");
    await owner.query("insert into kyber.loss_windows values ('k_rows', '1 second')");
    const [{ oid }] = (await owner.query<{ oid: number }>("select 'k_rows'::regclass::oid as oid")) as [{ oid: number }];
    await owner.query("drop table k_rows");
    assert.deepEqual(
      await sql.query("select (select count(*)::int from kyber.expirations where relid::oid = $1) + (select count(*)::int from kyber.loss_windows where relid::oid = $1) as n", [oid]),
      [{ n: 0 }],
    );
  });

  test("a read set's term whose function takes polymorphic arguments the change's types do not fit counts as a hit, and crashes nothing", async () => {
    // As a role with REPLICATION and EXECUTE on the logical bridge: a term on a numrange column, range_contains_elem(anyrange, anyelement), with a bigint value, which the function would read as the range's numeric.
    const bridge = client();
    await bridge.query("create table m_ranges (id int primary key, r numrange)");
    await bridge.query("select kyber.logical_init()");
    try {
      const [o] = (await bridge.query<Record<"relid" | "range" | "fn" | "x", string>>(
        "select 'm_ranges'::regclass::oid::text as relid, 'numrange'::regtype::oid::text as range, 'range_contains_elem(anyrange, anyelement)'::regprocedure::oid::text as fn, pg_snapshot_xmax(pg_current_snapshot())::text as x",
      )) as [Record<"relid" | "range" | "fn" | "x", string>];
      // Read key column 1 (int4), and a term on column 2: the range's type, the function, no collation, then an int8 value, by value.
      await bridge.query("select kyber.logical_set(1, $1)", [`S ${o.x} ${o.x} \nD ${o.relid}\nR ${o.relid} K 1:23\nG\nT 2 ${o.range} ${o.fn} 0 20 v 16\n0000000000001234\n`]);
      await bridge.query("insert into m_ranges values (1, numrange(1, 10))");
      const hits = await bridge.query<{ hit_ids: string[] }>("select hit_ids from kyber.logical_poll(1000)");
      assert.deepEqual(
        hits.flatMap((h) => h.hit_ids.map(String)),
        ["1"],
      );
    } finally {
      await bridge.query("select kyber.logical_drop(1)").catch(() => {});
    }
  });

  test("a table that references kyber.connections or kyber.proxies needs REFERENCES, which the database's owner has and may grant: its foreign key and triggers run inside whoever closes the connection", async () => {
    const owner = client(OWNER);
    const mallory = client(MALLORY);
    for (const target of ["kyber.connections", "kyber.proxies"])
      await assert.rejects(mallory.query(`create table m_pin (c uuid references ${target} (id))`), /permission denied for table (connections|proxies)/, target);
    // The database's owner makes one, and grants REFERENCES on.
    await owner.query("create table o_presence (c uuid references kyber.connections (id) on delete cascade, v int)");
    await owner.query(`grant references (id) on kyber.connections to ${MALLORY}`);
    await mallory.query("create table m_presence (c uuid references kyber.connections (id) on delete cascade, v int)");
    try {
      // A connection, as a restore makes one, whose token is known, then closed: both tables' rows go with it.
      const [{ proxy }] = (await sql.query<{ proxy: string }>("insert into kyber.proxies (token_hash, lapse, expires_at) values (sha256('p-token'), '1 hour', now() + interval '1 hour') returning id::text as proxy")) as [{ proxy: string }];
      const [{ id }] = (await sql.query<{ id: string }>("insert into kyber.connections (proxy_id, token_hash) values ($1, sha256('c-token')) returning id::text", [proxy])) as [{ id: string }];
      await owner.query("insert into o_presence values ($1, 1)", [id]);
      await mallory.query("insert into m_presence values ($1, 2)", [id]);
      assert.deepEqual(await owner.query("select kyber.close_connection('c-token') as closed"), [{ closed: true }]);
      assert.deepEqual(await sql.query("select (select count(*)::int from o_presence) + (select count(*)::int from m_presence) as n"), [{ n: 0 }]);
    } finally {
      await sql.query("delete from kyber.proxies where token_hash = sha256('p-token')");
      await mallory.query("drop table m_presence");
      await owner.query("drop table o_presence");
      await owner.query(`revoke references (id) on kyber.connections from ${MALLORY}`);
    }
  });

  test("whoever owns a database holds REFERENCES on its kyber tables: one made from a template with kyber in it, and one given a new owner", async () => {
    // As a host gives an app its database: kyber is in a superuser's template, and CREATE DATABASE names the app's role.
    const [template, copy] = [`${name}_template`, `${name}_copy`];
    const open: Postgres[] = [];
    const session = (database: string, user?: string) => {
      const c = new Postgres(Object.assign(new URL(at(user)), { pathname: `/${database}` }).href, { max: 1 });
      open.push(c);
      return c;
    };
    const dropBoth = async () => {
      for (const database of [copy, template]) await admin.query(`drop database if exists ${database} with (force)`);
    };
    const denied = /permission denied for table connections/;
    await dropBoth();
    try {
      await admin.query(`create database ${template} template template0`);
      const maker = session(template);
      await maker.query("create extension kyber");
      await maker.query(`grant create on schema public to ${OWNER}, ${MALLORY}`);
      await maker.end();
      await admin.query(`create database ${copy} template ${template} owner ${OWNER}`);
      const owner = session(copy, OWNER);
      const mallory = session(copy, MALLORY);
      await owner.query("create table c_owner (c uuid references kyber.connections (id), p uuid references kyber.proxies (id))");
      await assert.rejects(mallory.query("create table c_one (c uuid references kyber.connections (id))"), denied);
      // The owner grants it on, and takes it back.
      await owner.query(`grant references (id) on kyber.connections to ${MALLORY}`);
      await mallory.query("create table c_one (c uuid references kyber.connections (id))");
      await owner.query(`revoke references (id) on kyber.connections from ${MALLORY}`);
      await assert.rejects(mallory.query("create table c_two (c uuid references kyber.connections (id))"), denied);
      await admin.query(`alter database ${copy} owner to ${MALLORY}`);
      await mallory.query("create table c_two (c uuid references kyber.connections (id))");
      await assert.rejects(owner.query("create table c_three (c uuid references kyber.connections (id))"), denied);
    } finally {
      for (const c of open) await c.end();
      await dropBoth();
    }
  });

  // A role's own type, an implicit cast from it to uuid, and a check that refuses to run as a superuser: Postgres checks each row written to a table that references kyber.proxies by reading kyber.proxies as its owner, a superuser, with the row's value cast to uuid.
  const castable = async (owner: Postgres) => {
    await sql.query(`create schema r authorization ${OWNER}`);
    await owner.query("create function r.guard() returns boolean language plpgsql as $$ begin if (select rolsuper from pg_roles where rolname = current_user) then raise exception 'ran as %, a superuser', current_user; end if; return true; end $$");
    await owner.query("create type r.e as enum ('a')");
    await owner.query("create function r.cast(r.e) returns uuid language plpgsql as $$ begin perform r.guard(); return gen_random_uuid(); end $$");
    await owner.query("create cast (r.e as uuid) with function r.cast(r.e) as implicit");
  };
  const refused = (target: string) => (e: unknown) =>
    (e as { code?: string }).code === "42804" && new RegExp(`a foreign key onto kyber\\.${target} needs a column of type uuid`).test((e as Error).message);

  test("a foreign key onto kyber.proxies or kyber.connections takes a column of type uuid, or of a domain over uuid: a cast from another type would run as their owner in every row's check", async () => {
    const owner = client(OWNER);
    const [{ proxy }] = (await sql.query<{ proxy: string }>("insert into kyber.proxies (token_hash, lapse, expires_at) values (sha256('r-p'), '1 hour', now() + interval '1 hour') returning id::text as proxy")) as [{ proxy: string }];
    try {
      await castable(owner);
      for (const target of ["proxies", "connections"])
        await assert.rejects(owner.query(`create table r.made (c r.e references kyber.${target} (id))`), refused(target), target);
      // A domain over the role's type reads as that type.
      await owner.query("create domain r.over_e as r.e");
      await assert.rejects(owner.query("create table r.made (c r.over_e references kyber.proxies (id))"), refused("proxies"));
      // Added to a table with a row, which its owner may no longer read: Postgres would check that row as kyber.proxies's owner as the key is made.
      await owner.query("create table r.late (c r.e)");
      await owner.query("insert into r.late values ('a')");
      await owner.query(`revoke select on r.late from ${OWNER}`);
      await assert.rejects(owner.query("alter table r.late add foreign key (c) references kyber.proxies (id)"), refused("proxies"));
      // A key of type uuid whose column takes the role's type: Postgres makes the key again.
      await owner.query("create table r.retyped (c uuid references kyber.proxies (id))");
      await assert.rejects(owner.query("alter table r.retyped alter column c type r.e using 'a'"), refused("proxies"));
      // uuid, and a domain over it whose check is the role's own, which a row's check as the owner never runs: on insert, and as a key made NOT VALID is validated row by row.
      await owner.query("create domain r.over_uuid as uuid check (r.guard())");
      await owner.query("create table r.plain (c uuid references kyber.proxies (id))");
      await owner.query("create table r.domain (c r.over_uuid references kyber.proxies (id))");
      await owner.query("insert into r.plain values ($1)", [proxy]);
      await owner.query("insert into r.domain values ($1)", [proxy]);
      await owner.query("create table r.validated (c r.over_uuid)");
      await owner.query("insert into r.validated values ($1)", [proxy]);
      await owner.query("alter table r.validated add constraint validated_c foreign key (c) references kyber.proxies (id) not valid");
      await owner.query(`revoke select on r.validated from ${OWNER}`);
      await owner.query("alter table r.validated validate constraint validated_c");
      // A session that has not loaded kyber, without the preload: the event trigger loads it before the command makes the key.
      const fresh = client(OWNER);
      if (!preloaded) assert.deepEqual(await fresh.query("select current_setting('kyber.sweep_interval', true) as loaded"), [{ loaded: null }]);
      await assert.rejects(fresh.query("create table r.made (c r.e references kyber.connections (id))"), refused("connections"));
      assert.deepEqual(await sql.query("select count(*)::int as n from pg_constraint where confrelid in ('kyber.proxies'::regclass, 'kyber.connections'::regclass) and conrelid::regclass::text like 'r.%'"), [{ n: 4 }]);
    } finally {
      await sql.query("drop schema if exists r cascade");
      await sql.query("delete from kyber.proxies where token_hash = sha256('r-p')");
    }
  });

  test("ALTER EXTENSION kyber UPDATE from 0.2.0 takes REFERENCES from PUBLIC, gives it to the database's owner, and keeps a foreign key made before", async (t) => {
    const available = await sql.query("select 1 from pg_available_extension_versions where name = 'kyber' and version = '0.2.0'");
    if (available.length === 0) return t.skip("kyber 0.2.0's script is not installed");
    const mallory = client(MALLORY);
    // What the extension holds: each function and trigger as SQL would make it, and who may use each function, table and column.
    const holds = () =>
      sql.query(`with held as (select classid, objid from pg_depend where refclassid = 'pg_extension'::regclass and refobjid = (select oid from pg_extension where extname = 'kyber') and deptype = 'e')
        select pg_get_functiondef(p.oid) as def, p.proacl::text as acl, obj_description(p.oid, 'pg_proc') as said from held join pg_proc p on classid = 'pg_proc'::regclass and p.oid = objid
        union all select pg_get_triggerdef(t.oid), t.tgenabled::text, null from held join pg_trigger t on classid = 'pg_class'::regclass and t.tgrelid = objid and not t.tgisinternal
        union all select e.evtname || ' on ' || e.evtevent || coalesce(' ' || e.evttags::text, '') || ' ' || e.evtfoid::regproc::text, e.evtenabled::text, null from held join pg_event_trigger e on classid = 'pg_event_trigger'::regclass and e.oid = objid
        union all select objid::regclass::text || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod), a.attacl::text, c.relacl::text
          from held join pg_class c on classid = 'pg_class'::regclass and c.oid = objid join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        order by 1`);
    const installed = await holds();
    await sql.query("drop extension kyber cascade");
    await sql.query("create extension kyber version '0.2.0'");
    try {
      await mallory.query("create table u_presence (c uuid references kyber.connections (id) on delete cascade)");
      // 0.2.0 let a role's restore INSERT name its temporary table, which its session drops with no event trigger.
      await mallory.query("create temp table u_temp (id int primary key, ends timestamptz)");
      await mallory.query("insert into kyber.expirations values ('u_temp', 'ends')");
      await mallory.query("insert into kyber.loss_windows values ('u_temp', '1 second')");
      const notices: Record<string, string>[] = [];
      const updater = new Postgres(at(), { max: 1, onnotice: (n) => notices.push(n) });
      clients.push(updater);
      await updater.query("alter extension kyber update");
      assert.deepEqual(await holds(), installed, "an update leaves what an install makes");
      // The foreign key that stays is named, for the database's owner to drop or keep.
      assert.ok(
        notices.some((n) => n.V === "WARNING" && /foreign key u_presence_c_fkey on table public\.u_presence references kyber\.connections, and its owner kybersurface_mallory/.test(n.M ?? "")),
        JSON.stringify(notices),
      );
      assert.deepEqual(
        await mallory.query("select (select count(*)::int from kyber.expirations where relid = 'u_temp'::regclass) + (select count(*)::int from kyber.loss_windows where relid = 'u_temp'::regclass) as n"),
        [{ n: 0 }],
        "the update takes a temporary table's rows",
      );
      const can = async (role: string, privilege: string) =>
        (await sql.query<{ ok: boolean }>(`select has_column_privilege('${role}', 'kyber.connections', 'id', '${privilege}') as ok`))[0]!.ok;
      assert.equal(await can(MALLORY, "REFERENCES"), false);
      assert.equal(await can(OWNER, "REFERENCES WITH GRANT OPTION"), true);
      await assert.rejects(mallory.query("create table u_more (c uuid references kyber.connections (id))"), /permission denied for table connections/);
      const [{ proxy }] = (await sql.query<{ proxy: string }>("insert into kyber.proxies (token_hash, lapse, expires_at) values (sha256('u-p'), '1 hour', now() + interval '1 hour') returning id::text as proxy")) as [{ proxy: string }];
      const [{ id }] = (await sql.query<{ id: string }>("insert into kyber.connections (proxy_id, token_hash) values ($1, sha256('u-c')) returning id::text", [proxy])) as [{ id: string }];
      await mallory.query("insert into u_presence values ($1)", [id]);
      await sql.query("select kyber.close_proxy('u-p')");
      assert.deepEqual(await mallory.query("select count(*)::int as n from u_presence"), [{ n: 0 }], "the cascade still runs");
    } finally {
      await mallory.query("drop table if exists u_presence");
      await sql.query("alter extension kyber update");
    }
  });

  test("ALTER EXTENSION kyber UPDATE from 0.2.0 refuses while a foreign key onto kyber's tables has a column of another type than uuid, and names it", async (t) => {
    const available = await sql.query("select 1 from pg_available_extension_versions where name = 'kyber' and version = '0.2.0'");
    if (available.length === 0) return t.skip("kyber 0.2.0's script is not installed");
    await sql.query("drop extension kyber cascade");
    await sql.query("create extension kyber version '0.2.0'");
    try {
      await castable(client(OWNER));
      // 0.2.0 has no event trigger to load kyber, so a session that has not loaded it makes the key unchecked; preloaded, kyber's check is in every session, and refuses it.
      const fresh = client(OWNER);
      if (preloaded) {
        await assert.rejects(fresh.query("create table r.made (c r.e references kyber.connections (id))"), refused("connections"));
        return;
      }
      await fresh.query("create table r.made (c r.e references kyber.connections (id))");
      const notices: Record<string, string>[] = [];
      const updater = new Postgres(at(), { max: 1, onnotice: (n) => notices.push(n) });
      clients.push(updater);
      await assert.rejects(updater.query("alter extension kyber update"), (e: unknown) => (e as { code?: string }).code === "42804" && /1 foreign key onto kyber's tables needs a column of the type it references/.test((e as Error).message));
      assert.ok(
        notices.some((n) => n.V === "WARNING" && /a foreign key onto kyber\.connections needs a column of type uuid/.test(n.M ?? "") && /"made_c_fkey" on r\.made has column "c" of type r\.e/.test(n.D ?? "")),
        JSON.stringify(notices),
      );
      assert.deepEqual(await sql.query("select extversion from pg_extension where extname = 'kyber'"), [{ extversion: "0.2.0" }]);
      await sql.query("drop table r.made");
      await updater.query("alter extension kyber update");
    } finally {
      await sql.query("drop schema if exists r cascade");
      await sql.query("alter extension kyber update");
    }
  });
});
