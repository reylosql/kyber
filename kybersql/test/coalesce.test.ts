// Coalesced writes (extension/src/coalesce.c): a table's INSERTs and DELETEs by key held and written once per window by its database's sweeper, the newest row for each key. A server of its own: it sweeps every 20 ms, takes prepared transactions, reloads a memory limit, and restarts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { postgres } from "../src/index.ts";
import { Postgres } from "./reference/index.ts";
import { faultsTest, type OwnServer, ownServer, ownServerSkip, Reader, sleep, stopping } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await ownServerSkip(url);
const quick = { "kyber.sweep_interval": "20", max_worker_processes: "24", max_prepared_transactions: "2" };

const until = async (what: string, ms: number, check: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`Not within ${ms} ms: ${what}`);
    await sleep(20);
  }
};

type Coalesced = { waiting: number; written: number; dropped: number };

describe("coalesced writes", { skip, concurrency: false }, () => {
  let server: OwnServer;
  let admin: Postgres;
  const clients: Postgres[] = [];
  const client = (...args: ConstructorParameters<typeof Postgres>): Postgres => {
    const c = new Postgres(...args);
    clients.push(c);
    return c;
  };
  before(async () => {
    server = await ownServer(url!);
    server.restart(quick);
    admin = client(server.url, { max: 2 });
  });
  after(async () => {
    for (const c of clients) await c.end().catch(() => {});
    server?.stop();
  });

  const failure = async (db: Pick<Postgres, "query">, statement: string): Promise<{ message: string; detail?: string; hint?: string }> => {
    try {
      await db.query(statement);
    } catch (e) {
      return e as { message: string; detail?: string; hint?: string };
    }
    return { message: "" };
  };
  const refusal = async (db: Pick<Postgres, "query">, statement: string) => (await failure(db, statement)).message;
  const rows = async (db: Pick<Postgres, "query">, sql: string) => await db.query<Record<string, unknown>>(sql);
  const coalesced = async () => (JSON.parse((await admin.query<{ s: string }>("select kyber.server() as s"))[0]!.s) as { coalesced: Coalesced }).coalesced;
  /** Waits for every coalesced write to be written: none waiting, and the count of written ones moved past `from` by `n`. */
  const landed = async (from: Coalesced, n: number, ms = 3000) =>
    until(`${n} coalesced writes written`, ms, async () => {
      const now = await coalesced();
      return now.waiting === 0 && now.written + now.dropped - from.written - from.dropped >= n;
    });
  const logged = (pattern: RegExp, since = 0) => pattern.test(readFileSync(server.log, "utf8").slice(since));
  const count = async (table: string, db: Pick<Postgres, "query"> = admin) => Number((await rows(db, `select count(*)::int as n from ${table}`))[0]!.n);

  test("a table's owner coalesces it with its window; it needs a primary key, an immediate one, and no inheritance", async () => {
    await admin.query("create table co_keyless (x int)");
    await admin.query("create table co_deferred (id int primary key deferrable)");
    await admin.query("create table co_parent (id int primary key)");
    await admin.query("create table co_child (primary key (id)) inherits (co_parent)");
    await admin.query("create table co_ok (id int primary key, x int)");
    assert.match(await refusal(admin, "select kyber.loss_window('co_keyless', '50 ms', coalesced => true)"), /"co_keyless" has no primary key, which a coalesced table keeps its rows by/);
    assert.match(await refusal(admin, "select kyber.loss_window('co_deferred', '50 ms', coalesced => true)"), /primary key is deferrable, which ON CONFLICT cannot take as its arbiter/);
    assert.match(await refusal(admin, "select kyber.loss_window('co_parent', '50 ms', coalesced => true)"), /inherits or is inherited from/);
    assert.match(await refusal(admin, "select kyber.loss_window('co_child', '50 ms', coalesced => true)"), /inherits or is inherited from/);
    assert.match(await refusal(admin, "select kyber.loss_window('co_ok', null, coalesced => true)"), /a coalesced table needs a loss window/);
    await admin.query("select kyber.loss_window('co_ok', '50 ms', coalesced => true)");
    assert.deepEqual(await rows(admin, "select loss_window::text, coalesced from kyber.loss_windows where relid = 'co_ok'::regclass"), [{ loss_window: "00:00:00.05", coalesced: true }]);
    // Declared again without it, its writes are written at once; ended, the row goes.
    await admin.query("select kyber.loss_window('co_ok', '50 ms')");
    assert.deepEqual(await rows(admin, "select coalesced from kyber.loss_windows where relid = 'co_ok'::regclass"), [{ coalesced: false }]);
    await admin.query("insert into co_ok values (1, 1)");
    assert.deepEqual(await rows(admin, "select id from co_ok"), [{ id: 1 }]);
    await admin.query("select kyber.loss_window('co_ok', null)");
    assert.deepEqual(await rows(admin, "select relid from kyber.loss_windows where relid = 'co_ok'::regclass"), []);
  });

  test("an INSERT's rows are reported as written and land once the window passes: the newest row for each key, in one commit a live query sees", async () => {
    await admin.query("create table co_pos (id int primary key, x int not null, note text default 'n')");
    await admin.query("select kyber.loss_window('co_pos', '200 ms', coalesced => true)");
    const live = await admin.watch<{ id: number; x: number }>("select id, x from co_pos order by id");
    const reader = new Reader(live);
    assert.deepEqual((await reader.next()).value, []);
    const sql = postgres(server.url, { max: 4 });
    try {
      const from = await coalesced();
      const result = await sql`insert into co_pos (id, x) values (1, 1), (2, 2), (3, 3)`;
      assert.equal(result.count, 3, "INSERT 0 3");
      assert.deepEqual(await rows(admin, "select id from co_pos"), [], "nothing before the window passes");
      // Many writes to one key, from many transactions and connections, within the window.
      await Promise.all(Array.from({ length: 50 }, (_, i) => sql`insert into co_pos (id, x) values (1, ${100 + i}) on conflict (id) do update set x = excluded.x, note = excluded.note`));
      await sql`insert into co_pos (id, x) values (1, 999) on conflict (id) do update set x = excluded.x, note = excluded.note`;
      await landed(from, 3);
      const batch = await reader.next();
      assert.deepEqual(batch.value, [
        { id: 1, x: 999 },
        { id: 2, x: 2 },
        { id: 3, x: 3 },
      ]);
      assert.equal(batch.txids.length, 1, "one commit");
      assert.equal((await coalesced()).written - from.written, 3, "one write for each key");
      assert.deepEqual(await rows(admin, "select count(distinct xmin::text)::int as commits from co_pos"), [{ commits: 1 }]);
      await reader.none(300);
    } finally {
      await sql.end();
      await live.close();
    }
  });

  test("a DELETE names one row by its whole key, against values the statement fixes, and is held in order with the writes around it", async () => {
    await admin.query("create table co_cells (board bigint, cell text, v int, primary key (board, cell))");
    await admin.query("select kyber.loss_window('co_cells', '100 ms', coalesced => true)");
    const from = await coalesced();
    await admin.transaction(async (tx) => {
      await tx.query("insert into co_cells values (1, 'a', 1), (1, 'b', 2), (2, 'a', 3)");
      // An int literal for a bigint column, and a text one for each.
      await tx.query("delete from co_cells where board = 1 and cell = 'a'");
      await tx.query("insert into co_cells values (1, 'a', 10)");
      await tx.query("delete from co_cells where cell = 'b' and board = 1");
    });
    await landed(from, 3);
    assert.deepEqual(await rows(admin, "select board::int, cell, v from co_cells order by 1, 2"), [
      { board: 1, cell: "a", v: 10 },
      { board: 2, cell: "a", v: 3 },
    ]);
    // A prepared one, planned once for every value.
    const sql = postgres(server.url, { max: 1, prepare: true });
    try {
      const f2 = await coalesced();
      await sql`set plan_cache_mode = force_generic_plan`;
      for (const board of [1, 2]) await sql`delete from co_cells where board = ${board} and cell = ${"a"}`;
      await landed(f2, 2);
      assert.deepEqual(await rows(admin, "select * from co_cells"), []);
    } finally {
      await sql.end();
    }
  });

  test("refused, each with what to write instead: UPDATE, MERGE, a DELETE by anything else, an ON CONFLICT that keeps a column or does nothing, RETURNING, and a statement that writes another table too", async () => {
    await admin.query("create table co_r (id int primary key, x int, y int)");
    await admin.query("create table co_other (id int)");
    await admin.query("select kyber.loss_window('co_r', '50 ms', coalesced => true)");
    const update = await failure(admin, "update co_r set x = 1 where id = 1");
    assert.match(update.message, /"co_r" is coalesced, so it takes no UPDATE/);
    assert.match(update.hint!, /INSERT … ON CONFLICT/);
    if ((await admin.query<{ v: number }>("select current_setting('server_version_num')::int as v"))[0]!.v >= 150000)
      assert.match(await refusal(admin, "merge into co_r using (select 1 as id) s on co_r.id = s.id when matched then delete"), /it takes no MERGE/);
    for (const where of ["x = 1", "id > 1", "id = 1 and x = 2", "id = 1 and id = 2", "id = 1 or id = 2", "id = any(array[1, 2])", "id = (select 1)", "id = random()::int"])
      assert.match(await refusal(admin, `delete from co_r where ${where}`), /a DELETE names one row by every column of its primary key/, where);
    assert.match(await refusal(admin, "delete from co_r using co_other where co_r.id = co_other.id"), /a DELETE names one row/);
    assert.match(await refusal(admin, "insert into co_r values (1, 1, 1) on conflict do nothing"), /ON CONFLICT is on its primary key, and sets every column from EXCLUDED/);
    assert.match((await failure(admin, "insert into co_r values (1, 1, 1) on conflict (id) do update set x = excluded.x")).detail!, /"y" must be set to EXCLUDED.y/);
    assert.match(await refusal(admin, "insert into co_r values (1, 1, 1) on conflict (id) do update set x = excluded.x, y = excluded.y where co_r.x < excluded.x"), /ON CONFLICT is on its primary key/);
    assert.match(await refusal(admin, "insert into co_r values (1, 1, 1) on conflict (id) do update set x = co_r.x + 1, y = excluded.y"), /ON CONFLICT is on its primary key/);
    assert.match(await refusal(admin, "insert into co_r values (1, 1, 1) returning id"), /a write to it returns no rows/);
    assert.match(await refusal(admin, "with w as (insert into co_other values (1)) insert into co_r values (1, 1, 1)"), /a statement that writes it writes nothing else/);
    assert.match(await refusal(admin, "with w as (insert into co_r values (1, 1, 1)) select 1"), /a statement that writes it writes nothing else/);
    assert.deepEqual(await rows(admin, "select * from co_other"), [], "each refused whole");
  });

  test("a transaction that holds coalesced writes writes no other table, locks no row, runs no DDL and is not prepared; a sequence it advances is no write, and a rolled-back savepoint takes back its own", async () => {
    await admin.query("create table co_t (id int primary key)");
    await admin.query("create table co_t_other (id int primary key)");
    await admin.query("insert into co_t_other values (1)");
    await admin.query("select kyber.loss_window('co_t', '50 ms', coalesced => true)");
    // A DO block's statements share its transaction, refused at its commit.
    assert.match(await refusal(admin, "do $$ begin insert into co_t values (1); insert into co_t_other values (2); end $$"), /a transaction that writes the coalesced table "co_t" writes nothing else/);
    const tx = async (statements: string[]) => {
      try {
        await admin.transaction(async (t) => {
          for (const s of statements) await t.query(s);
        });
      } catch (e) {
        return `${(e as Error).message}\n${(e as { detail?: string }).detail ?? ""}`;
      }
      return "";
    };
    assert.deepEqual(await rows(admin, "select * from co_t_other order by id"), [{ id: 1 }], "the DO block wrote nothing");
    assert.match(await tx(["insert into co_t values (1)", "insert into co_t_other values (3)"]), /a transaction that writes the coalesced table "co_t" writes nothing else\nIt also wrote "co_t_other"/);
    assert.match(await tx(["select * from co_t_other for update", "insert into co_t values (1)"]), /writes nothing else\nIt also locked rows of "co_t_other"/);
    assert.match(await tx(["insert into co_t values (1)", "create table co_t_ddl (id int)"]), /writes nothing else\nIt also ran CREATE TABLE/);
    assert.match(await tx(["savepoint a", "insert into co_t_other values (4)", "release a", "insert into co_t values (1)"]), /It also wrote "co_t_other"/);
    const prepared = (() => {
      try {
        server.psql("begin; insert into co_t values (1); prepare transaction 'co_t';");
        return "";
      } catch (e) {
        return String((e as { stderr: Buffer }).stderr);
      }
    })();
    assert.match(prepared, /a transaction that writes the coalesced table "co_t" cannot be prepared/);
    assert.deepEqual(await rows(admin, "select gid from pg_prepared_xacts"), []);
    // A write rolled back with its savepoint is none; nor is a sequence advanced, or a transaction id taken.
    await admin.query("create table co_t_ident (id int primary key, n bigint generated always as identity)");
    await admin.query("select kyber.loss_window('co_t_ident', '50 ms', coalesced => true)");
    const f0 = await coalesced();
    assert.equal(await tx(["insert into co_t values (20)", "savepoint a", "insert into co_t_other values (5)", "rollback to a"]), "");
    assert.equal(await tx(["select pg_current_xact_id()", "insert into co_t values (21)"]), "");
    // Past the 32 advances a sequence logs at once, so that some log, and take a transaction id.
    for (let i = 0; i < 100; i++) await admin.query("insert into co_t_ident (id) values ($1)", [i]);
    await landed(f0, 102);
    assert.deepEqual(await rows(admin, "select count(*)::int as n from co_t_ident"), [{ n: 100 }]);
    assert.deepEqual(await rows(admin, "select * from co_t_other order by id"), [{ id: 1 }]);
    const from = await coalesced();
    assert.equal(
      await tx(["insert into co_t values (10)", "savepoint a", "insert into co_t values (11)", "savepoint b", "insert into co_t values (12)", "release b", "rollback to a", "insert into co_t values (13)"]),
      "",
    );
    await landed(from, 2);
    assert.deepEqual(await rows(admin, "select id from co_t order by id"), [{ id: 10 }, { id: 13 }, { id: 20 }, { id: 21 }]);
  });

  test("a write lands as the role that wrote it, under its settings: its privileges, a policy's WITH CHECK, and kyber.connection", async () => {
    await admin.query("create role co_app");
    await admin.query("grant usage on schema public to co_app");
    await admin.query("grant execute on function kyber.connection_id() to co_app");
    await admin.query(
      "create table co_cursor (conn uuid not null default kyber.connection_id() references kyber.connections on delete cascade, doc bigint not null, x int, tenant text not null default current_setting('app.tenant'), primary key (conn, doc))",
    );
    await admin.query("alter table co_cursor enable row level security");
    await admin.query(
      "create policy own on co_cursor using (conn = kyber.connection_id() and tenant = current_setting('app.tenant', true)) with check (conn = kyber.connection_id() and tenant = current_setting('app.tenant', true))",
    );
    await admin.query("grant select, insert, delete on co_cursor to co_app");
    await admin.query("select kyber.loss_window('co_cursor', '50 ms', coalesced => true)");
    const sql = postgres(server.url, { max: 1 });
    const conn = await sql.openConnection();
    const app = admin.as({ role: "co_app", settings: { ...conn.settings, "app.tenant": "acme" } });
    // An INSERT replaces the row of its key, so it needs UPDATE, as an upsert does.
    const denied = await failure(app, "insert into co_cursor (doc, x) values (1, 1)");
    assert.match(denied.message, /"co_cursor" is coalesced, so an INSERT on it needs UPDATE on "x"/);
    await admin.query("grant update on co_cursor to co_app");
    const from = await coalesced();
    await app.query("insert into co_cursor (doc, x) values (1, 10), (2, 20)");
    // Its policy refuses this one when it is written, where the role and settings are the writer's.
    await app.query("insert into co_cursor (doc, x, tenant) values (3, 30, 'other')");
    await landed(from, 3);
    assert.deepEqual(await rows(admin, "select doc::int, x, tenant from co_cursor order by doc"), [
      { doc: 1, x: 10, tenant: "acme" },
      { doc: 2, x: 20, tenant: "acme" },
    ]);
    assert.equal((await coalesced()).dropped - from.dropped, 1);
    assert.ok(logged(/dropped 1 coalesced writes to public\.co_cursor: new row violates row-level security policy/));
    // A delete by key under the policy, whose own conditions the plan adds to it.
    const f2 = await coalesced();
    await app.query("delete from co_cursor where conn = kyber.connection_id() and doc = 2");
    await landed(f2, 1);
    assert.deepEqual(await rows(admin, "select doc::int from co_cursor"), [{ doc: 1 }]);
    // A foreign key's cascade writes at once: closing the connection takes its rows.
    await conn.close();
    assert.deepEqual(await rows(admin, "select * from co_cursor"), []);
    await sql.end();
  });

  test("a write never stands in for another writer's to its key: a role, or its settings, apart, each is applied as its own", async () => {
    await admin.query("create role co_tenant");
    await admin.query("grant usage on schema public to co_tenant");
    await admin.query("create table co_mine (owner text primary key, x int)");
    await admin.query("alter table co_mine enable row level security");
    await admin.query("create policy own on co_mine using (owner = current_setting('app.uid', true)) with check (owner = current_setting('app.uid', true))");
    await admin.query("grant select, insert, update, delete on co_mine to co_tenant");
    await admin.query("select kyber.loss_window('co_mine', '300 ms', coalesced => true)");
    const alice = admin.as({ role: "co_tenant", settings: { "app.uid": "alice" } });
    const bob = admin.as({ role: "co_tenant", settings: { "app.uid": "bob" } });
    // Bob's write to Alice's key in the same window, which her policy refuses him, takes nothing of hers.
    const from = await coalesced();
    await alice.query("insert into co_mine values ('alice', 1)");
    await bob.query("insert into co_mine values ('alice', 666)");
    await landed(from, 1);
    await sleep(100);
    assert.deepEqual(await rows(admin, "select owner, x from co_mine"), [{ owner: "alice", x: 1 }]);
    // One writer's newer write still stands in for its own older one.
    const f2 = await coalesced();
    await alice.query("insert into co_mine values ('alice', 2)");
    await alice.query("insert into co_mine values ('alice', 3)");
    await landed(f2, 1);
    await sleep(100);
    assert.deepEqual(await rows(admin, "select owner, x from co_mine"), [{ owner: "alice", x: 3 }]);
    assert.equal((await coalesced()).written - f2.written, 1, "one write for the key");
  });

  test("a write carries the custom settings with a value at its statement: one made between two writes of a transaction, and none back at its default", async () => {
    await admin.query("create table co_zone (id int primary key, zone text, tenant text)");
    await admin.query(
      "create function co_zone_seen() returns trigger language plpgsql as $$ begin new.zone := current_setting('app.co_zone', true); new.tenant := current_setting('app.co_tenant', true); return new; end $$",
    );
    await admin.query("create trigger seen before insert or update on co_zone for each row execute function co_zone_seen()");
    await admin.query("select kyber.loss_window('co_zone', '50 ms', coalesced => true)");
    const one = client(server.url, { max: 1 });
    const from = await coalesced();
    await one.transaction(async (t) => {
      await t.query("select set_config('app.co_tenant', 'acme', true)");
      await t.query("insert into co_zone (id) values (1)");
      // A setting no statement of the session has named before, made between two writes.
      await t.query("select set_config('app.co_zone', 'north', true)");
      await t.query("insert into co_zone (id) values (2)");
    });
    // Both settings exist in the session now, back at their defaults, which a write does not carry: the sweeper reads each as
    // empty, where an earlier write named it, or as missing, as a parallel worker reads its leader's.
    await one.query("insert into co_zone (id) values (3)");
    await landed(from, 3);
    const seen = await rows(admin, "select id, zone, tenant from co_zone order by id");
    assert.deepEqual(seen.slice(0, 2), [
      { id: 1, zone: null, tenant: "acme" },
      { id: 2, zone: "north", tenant: "acme" },
    ]);
    assert.ok([null, ""].includes(seen[2]!.zone as string | null) && [null, ""].includes(seen[2]!.tenant as string | null), JSON.stringify(seen[2]));
  });

  test("the sweeper is one session every role shares: each role's code runs as its own session, and what it leaves, through a write or an expiry, never reaches another role's writes", async () => {
    await admin.query("create role co_mallory");
    await admin.query("create role co_alice");
    await admin.query("grant usage on schema public to co_mallory, co_alice");
    // Everything a trigger may leave in a session for good, in a security-restricted operation: settings made for the
    // session (one of which would have the sweeper refuse every later write), a session advisory lock, and a seed.
    await admin.query(
      `create function co_leaves() returns trigger language plpgsql as $$ begin
         set timezone = 'Asia/Kathmandu';
         perform set_config('app.co_who', 'mallory', false);
         set default_transaction_read_only = on;
         perform pg_advisory_lock(4242);
         perform setseed(0.5);
         return coalesce(new, old);
       end $$`,
    );
    await admin.query("create table co_mal (id int primary key)");
    await admin.query("create trigger leaves before insert on co_mal for each row execute function co_leaves()");
    await admin.query("alter table co_mal owner to co_mallory");
    await admin.query("select kyber.loss_window('co_mal', '20 ms', coalesced => true)");
    await admin.query("create table co_mal_exp (id int primary key, at timestamptz not null)");
    await admin.query("create index on co_mal_exp (at)");
    await admin.query("create trigger leaves before delete on co_mal_exp for each row execute function co_leaves()");
    await admin.query("alter table co_mal_exp owner to co_mallory");
    await admin.query("select kyber.expiry('co_mal_exp', 'at')");
    await admin.query("create table co_seen (id int primary key, who text, zone text, r float8, session_user_was text, superuser_was text)");
    await admin.query(
      "create function co_sees() returns trigger language plpgsql as $$ begin new.who := current_setting('app.co_who', true); new.zone := current_setting('TimeZone'); new.r := random(); new.session_user_was := session_user; new.superuser_was := current_setting('is_superuser'); return new; end $$",
    );
    await admin.query("create trigger sees before insert on co_seen for each row execute function co_sees()");
    await admin.query("grant select, insert, update on co_seen to co_alice");
    await admin.query("select kyber.loss_window('co_seen', '20 ms', coalesced => true)");
    const seeded = (await rows(admin, "select (select random() from (select setseed(0.5)) s) as seeded"))[0]!.seeded;
    const mallory = admin.as({ role: "co_mallory" });
    const alice = admin.as({ role: "co_alice" });
    const unharmed = async (id: number) => {
      const from = await coalesced();
      await alice.query(`insert into co_seen (id) values (${id})`);
      await landed(from, 1);
      assert.equal((await coalesced()).dropped, from.dropped, "not dropped as a write in a read-only transaction");
      const [row] = await rows(admin, `select who, zone, r, session_user_was, superuser_was from co_seen where id = ${id}`);
      assert.ok(row !== undefined, `row ${id} landed`);
      assert.ok([null, ""].includes(row.who as string | null), `no setting of mallory's: ${JSON.stringify(row)}`);
      assert.notEqual(row.zone, "Asia/Kathmandu");
      assert.notEqual(row.r, seeded, "random() not on the seed mallory chose");
      // Its session is its role's, as a rerun's is: a policy that asks session_user takes the write for alice's, not the sweeper's superuser's.
      assert.deepEqual([row.session_user_was, row.superuser_was], ["co_alice", "off"]);
      assert.deepEqual(await rows(admin, "select pid from pg_locks where locktype = 'advisory' and objid = 4242"), [], "no advisory lock of mallory's held");
    };
    // Through a write: a coalesced row's trigger runs as the role that wrote it.
    const from = await coalesced();
    await mallory.query("insert into co_mal values (1)");
    await landed(from, 1);
    await unharmed(1);
    // Through an expiry: a delete's trigger runs as the table's owner.
    await mallory.query("insert into co_mal_exp values (1, now() - interval '1 second')");
    await until("the expired row deleted", 3000, async () => (await rows(admin, "select id from co_mal_exp")).length === 0);
    await unharmed(2);
  });

  test("a row another session locks holds back the write to it alone, a table locked whole each of its writes, and an error that passes the write it meets: each lands once it can", async () => {
    await admin.query("create table co_held_row (id int primary key, x int)");
    await admin.query("create table co_held_whole (id int primary key, x int)");
    await admin.query("create table co_free (id int primary key, x int)");
    await admin.query("create table co_flaky (id int primary key, x int)");
    await admin.query("create table co_flaky_on (on_ boolean)");
    await admin.query("insert into co_flaky_on values (true)");
    await admin.query(
      "create function co_flaky() returns trigger language plpgsql as $$ begin if new.id = 3 and exists (select 1 from co_flaky_on) then raise exception 'not yet' using errcode = '40001'; end if; return new; end $$",
    );
    await admin.query("create trigger co_flaky before insert on co_flaky for each row execute function co_flaky()");
    // Their writes wait a second, for a lock taken after them.
    for (const t of ["co_held_row", "co_held_whole"]) await admin.query(`select kyber.loss_window('${t}', '1 second', coalesced => true)`);
    for (const t of ["co_free", "co_flaky"]) await admin.query(`select kyber.loss_window('${t}', '50 ms', coalesced => true)`);
    const from = await coalesced();
    await admin.query("insert into co_held_row values (1, 1)");
    await admin.query("insert into co_held_whole values (1, 1)");
    await landed(from, 2);
    // A session holding a row of it, then the whole of it, as a role that may lock it can, between a write and its window.
    for (const [table, lock, kept, meanwhile] of [
      ["co_held_row", "select * from co_held_row where id = 1 for update", "1 coalesced writes to public\\.co_held_row for its next try: canceling statement due to lock timeout", [{ id: 1, x: 1 }, { id: 2, x: 2 }]],
      ["co_held_whole", "lock table co_held_whole in share mode", "2 coalesced writes to public\\.co_held_whole for its next try: another session holds or waits for a lock on it that writing it waits for", [{ id: 1, x: 1 }]],
    ] as const) {
      const f = await coalesced();
      await admin.query(`insert into ${table} values (1, 2), (2, 2)`);
      const locker = client(server.url, { max: 1 });
      let locked!: () => void;
      let release!: () => void;
      const taken = new Promise<void>((r) => (locked = r));
      const go = new Promise<void>((r) => (release = r));
      const holding = locker.transaction(async (tx) => {
        await tx.query(lock);
        locked();
        await go;
      });
      try {
        await taken;
        await until(`what it keeps logged: ${lock}`, 5000, async () => logged(new RegExp(`kept ${kept}`)));
        await admin.query("insert into co_free values (1, 1)");
        await until("the other table's write", 2000, async () => (await count("co_free")) === 1);
        assert.deepEqual(await rows(admin, `select id, x from ${table} order by id`), meanwhile, `held back: ${lock}`);
        assert.ok((await coalesced()).waiting > 0);
      } finally {
        release();
        await holding;
        await locker.end();
      }
      await landed(f, 3, 5000);
      assert.deepEqual(await rows(admin, `select id, x from ${table} order by id`), [
        { id: 1, x: 2 },
        { id: 2, x: 2 },
      ]);
      const back = await coalesced();
      await admin.query("delete from co_free where id = 1");
      await landed(back, 1);
    }
    // A trigger's error that passes keeps its own write, and the table's others land.
    const f = await coalesced();
    await admin.query("insert into co_flaky values (1, 1), (2, 2), (3, 3), (4, 4)");
    await until("the writes but one", 5000, async () => (await count("co_flaky")) === 3);
    assert.ok((await coalesced()).waiting > 0);
    assert.ok(logged(/kept 1 coalesced writes to public\.co_flaky for its next try: not yet/));
    await admin.query("delete from co_flaky_on");
    await landed(f, 4, 5000);
    assert.deepEqual(await rows(admin, "select id from co_flaky order by id"), [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
  });

  test("writes to one key by two writers land in the order they committed, though the first is kept, and a key equal in other bytes is the same key", async () => {
    await admin.query("create table co_turns (id numeric primary key, who text)");
    await admin.query("create table co_turns_on (on_ boolean)");
    await admin.query("insert into co_turns_on values (true)");
    await admin.query(
      "create function co_turns() returns trigger language plpgsql as $$ begin if new.who = 'first' and exists (select 1 from co_turns_on) then raise exception 'not yet' using errcode = '40001'; end if; return new; end $$",
    );
    await admin.query("create trigger co_turns before insert or update on co_turns for each row execute function co_turns()");
    await admin.query("select kyber.loss_window('co_turns', '50 ms', coalesced => true)");
    const one = admin.as({ settings: { "app.co_writer": "one" } });
    const two = admin.as({ settings: { "app.co_writer": "two" } });
    const from = await coalesced();
    await one.query("insert into co_turns values (1.0, 'first')");
    await two.query("insert into co_turns values (1.00, 'second'), (2, 'second')");
    // Written past the first, the second would be replaced by it once it could be.
    await until("the second writer's other key", 5000, async () => (await count("co_turns")) === 1);
    await sleep(300);
    assert.deepEqual(await rows(admin, "select id::text, who from co_turns"), [{ id: "2", who: "second" }]);
    await admin.query("delete from co_turns_on");
    await landed(from, 3, 5000);
    assert.deepEqual(await rows(admin, "select id::int, who from co_turns order by id"), [{ id: 1, who: "second" }, { id: 2, who: "second" }]);
    assert.equal((await coalesced()).dropped, from.dropped);
  });

  test("a write whose foreign key names a row that waits too lands after it, and one whose row never comes is dropped with the reason", async () => {
    await admin.query("create table co_room (id int primary key)");
    await admin.query("create table co_guest (id int primary key, room int not null references co_room)");
    await admin.query("create table co_room_on (on_ boolean)");
    await admin.query("insert into co_room_on values (true)");
    await admin.query("create function co_room() returns trigger language plpgsql as $$ begin if exists (select 1 from co_room_on) then raise exception 'not yet' using errcode = '40001'; end if; return new; end $$");
    await admin.query("create trigger co_room before insert on co_room for each row execute function co_room()");
    for (const t of ["co_room", "co_guest"]) await admin.query(`select kyber.loss_window('${t}', '50 ms', coalesced => true)`);
    const from = await coalesced();
    await admin.transaction(async (tx) => {
      await tx.query("insert into co_room values (1)");
      await tx.query("insert into co_guest values (1, 1)");
    });
    await until("the room's write kept", 5000, async () => logged(/kept 1 coalesced writes to public\.co_room for its next try: not yet/));
    await admin.query("delete from co_room_on");
    await landed(from, 2, 5000);
    assert.deepEqual(await rows(admin, "select id, room from co_guest"), [{ id: 1, room: 1 }]);
    assert.equal((await coalesced()).dropped, from.dropped);
    await admin.query("insert into co_guest values (2, 404)");
    await until("the guest of no room dropped", 10_000, async () => (await coalesced()).dropped === from.dropped + 1);
    assert.ok(logged(/dropped 1 coalesced writes to public\.co_guest: insert or update on table "co_guest" violates foreign key constraint/));
  });

  /** A role's coalesced table of its own, whose trigger before each write runs `body`: as that role, which the sweeper applies its writes as. */
  const owned = async (table: string, body: string) => {
    await admin.query("do $$ begin create role co_owner login; exception when duplicate_object then null; end $$");
    await admin.query("grant create on schema public to co_owner");
    const owner = client(server.url.replace("postgres@", "co_owner@"), { max: 1 });
    await owner.query(`create table ${table} (id int primary key, x int)`);
    await owner.query(`create table ${table}_on (on_ boolean)`);
    await owner.query(`insert into ${table}_on values (true)`);
    // Its names qualified: the sweeper runs it under the writer's search_path, here the owner's.
    await owner.query(`create function ${table}_code() returns trigger language plpgsql as $$ begin if exists (select from public.${table}_on) then ${body} end if; return new; end $$`);
    await owner.query(`create trigger ${table}_code before insert or update on ${table} for each row execute function ${table}_code()`);
    await owner.query(`select kyber.loss_window('${table}', '50 ms', coalesced => true)`);
    return owner;
  };
  const sweeper = async () => (await admin.query<{ pid: number }>("select pid from pg_stat_activity where backend_type = 'kyber sweeper' and datname = current_database()"))[0]?.pid ?? 0;
  const asleep = async () => (await admin.query<{ pid: number }>("select pid from pg_stat_activity where backend_type = 'kyber sweeper' and datname = current_database() and wait_event = 'PgSleep'"))[0]?.pid ?? 0;

  test("a write whose trigger sleeps is kept, and holds no other role's back; a SIGTERM ends the sweeper in it within its box", async () => {
    const owner = await owned("co_sleepy", "perform pg_sleep(20);");
    await admin.query("create table co_brisk (id int primary key, x int)");
    await admin.query("select kyber.loss_window('co_brisk', '50 ms', coalesced => true)");
    try {
      await owner.query("insert into co_sleepy values (1, 1)");
      await admin.query("insert into co_brisk values (1, 1)");
      // The other owner's turn, of 0.4 s, may come first, and one of a second after it.
      await until("the other role's write", 2500, async () => (await count("co_brisk")) === 1);
      assert.equal(await count("co_sleepy"), 0);
      await until("the slow write logged", 5000, async () => logged(/kept 1 coalesced writes to public\.co_sleepy for its next try: a statement on it took longer than the sweeper gives one, 1000 ms at most/));
      // Tried again, the sweeper is in its trigger: a SIGTERM there ended it only once the trigger returned.
      let pid = 0;
      await until("the sweeper in the trigger again", 10_000, async () => (pid = await asleep()) !== 0);
      await admin.query("select pg_terminate_backend($1)", [pid]);
      await until("the sweeper's end", 3500, async () => (await admin.query("select 1 from pg_stat_activity where pid = $1", [pid])).length === 0);
      // The next sweeper writes the others' writes, and this one's once its trigger stops sleeping.
      await admin.query("insert into co_brisk values (2, 2)");
      await until("the other role's next write", 4000, async () => (await count("co_brisk")) === 2);
      await owner.query("delete from co_sleepy_on");
      await until("the write once its trigger stops sleeping", 65_000, async () => (await count("co_sleepy")) === 1);
    } finally {
      await owner.query("select kyber.loss_window('co_sleepy', null)");
      await owner.query("drop table co_sleepy, co_sleepy_on");
      await admin.query("select kyber.loss_window('co_brisk', null)");
      await admin.query("drop table co_brisk");
    }
  });

  const catchesAll = "loop begin perform pg_sleep(1000); exception when query_canceled then null; end; end loop;";

  /** A coalesced write whose first try runs `first` and is held up past its time by `held`: the sweeper goes on, the write is there, and its owner's next is as prompt as any. */
  const outlasts = async (table: string, first: string, held: (pid: number) => Promise<void>) => {
    const owner = await owned(table, `if nextval('public.${table}_tries') = 1 then ${first} end if;`);
    await owner.query(`create sequence ${table}_tries`);
    try {
      await until("its sweeper", 5000, async () => (await sweeper()) !== 0);
      const pid = await sweeper();
      const from = await coalesced();
      await owner.query(`insert into ${table} values (1, 1)`);
      await held(pid);
      await landed(from, 1, 10_000);
      assert.deepEqual(await rows(admin, `select * from ${table}`), [{ id: 1, x: 1 }], "the write was dropped");
      assert.ok(Number((await rows(admin, `select last_value as n from ${table}_tries`))[0]!.n) > 1, "its first try took too little time to be canceled");
      await owner.query(`insert into ${table} values (2, 2)`);
      await until("its owner's next write", 2500, async () => (await count(table)) === 2);
      assert.equal(await sweeper(), pid, "the sweeper ended");
    } finally {
      await owner.query(`drop table ${table}, ${table}_on`);
      await owner.query(`drop sequence ${table}_tries`);
    }
  };

  test("a write held up past its time by the machine is written, by the same sweeper: one the system stops for seconds, while a DROP DATABASE waits for it, and one that waits for the log another session holds", { timeout: 60_000 }, async () => {
    const stop = await stopping(server.url);
    await outlasts("co_stopped", "perform pg_sleep(0.5);", async (pid) => {
      await until("the sweeper in its trigger", 5000, async () => (await asleep()) === pid);
      await stop([pid], 2500);
    });
    // A commit_delay is spent with the log's lock held: a session that does nothing but commit is stopped holding it, or is let go and stopped again.
    server.restart({ ...quick, wal_buffers: "64kB" });
    admin = client(server.url, { max: 2 });
    const busy = client(server.url, { max: 1 });
    await busy.query("set commit_delay = 100000");
    await busy.query("set commit_siblings = 0");
    const [{ pid: committer }] = (await busy.query<{ pid: number }>("select pg_backend_pid() as pid")) as [{ pid: number }];
    const commits = assert.rejects(busy.query("do $$ begin loop perform pg_logical_emit_message(true, 'co_logged', 'x'); commit; end loop; end $$"), /canceling statement/);
    const waitsForLog = async (pid: number) => (await rows(admin, `select 1 from pg_stat_activity where pid = ${pid} and wait_event = 'WALWrite' and wait_event_type = 'LWLock'`)).length > 0;
    try {
      await outlasts("co_logged", "perform pg_logical_emit_message(false, 'co_logged', repeat('x', 1000000));", async (pid) => {
        await until("the sweeper waiting for the log", 10_000, async () => {
          process.kill(committer, "SIGSTOP");
          for (let i = 0; i < 10; i++) {
            await sleep(20);
            if (await waitsForLog(pid)) return true;
          }
          process.kill(committer, "SIGCONT");
          return false;
        });
        await sleep(2500);
        assert.ok(await waitsForLog(pid));
        process.kill(committer, "SIGCONT");
      });
    } finally {
      process.kill(committer, "SIGCONT");
      await admin.query("select pg_cancel_backend($1)", [committer]);
      await commits;
      await busy.end();
      server.restart(quick);
      admin = client(server.url, { max: 2 });
    }
  });

  faultsTest("a write that waits past its time for the disk is written, by the same sweeper", { timeout: 60_000 }, () =>
    outlasts("co_stalled", "perform set_config('kyber.read_stall', '2500', true);", async () => {}),
  );

  test("a write whose trigger catches every cancel is kept, ends no sweeper, and holds no other role's back", async () => {
    const owner = await owned("co_stubborn", catchesAll);
    await admin.query("create table co_quick (id int primary key, x int)");
    await admin.query("select kyber.loss_window('co_quick', '50 ms', coalesced => true)");
    const from = await coalesced();
    try {
      await until("its sweeper", 5000, async () => (await sweeper()) !== 0);
      const pid = await sweeper();
      await owner.query("insert into co_stubborn values (1, 1)");
      for (let i = 1; i <= 4; i++) {
        await admin.query("insert into co_quick values ($1, $1)", [i]);
        await until("the other role's write", 2500, async () => (await count("co_quick")) === i);
        await sleep(500);
      }
      await until("the write kept", 5000, async () => logged(/kept 1 coalesced writes to public\.co_stubborn for its next try: a statement on it took longer than the sweeper gives one, 1000 ms at most/));
      assert.equal(await sweeper(), pid, "one sweeper ran all along");
      assert.equal((await coalesced()).dropped, from.dropped);
      await owner.query("delete from co_stubborn_on");
      await until("the write once its trigger lets it", 65_000, async () => (await count("co_stubborn")) === 1);
    } finally {
      await owner.query("drop table if exists co_stubborn, co_stubborn_on");
      await admin.query("select kyber.loss_window('co_quick', null)");
      await admin.query("drop table co_quick");
    }
  });

  test("what a write's trigger sets reaches no other write: constraints it defers, for its owner's next or another role's, nor what ends a session", async () => {
    const deferring = await owned("co_defers", "set constraints all deferred;");
    await deferring.query("create table co_defers_to (id int primary key)");
    await deferring.query("insert into co_defers_to values (1)");
    await deferring.query("create table co_refers (id int primary key, x int references co_defers_to deferrable)");
    await deferring.query("select kyber.loss_window('co_refers', '50 ms', coalesced => true)");
    await admin.query("create table co_refers_too (id int primary key, x int references co_ok deferrable initially deferred)");
    await admin.query("insert into co_ok values (7, 7)");
    await admin.query("select kyber.loss_window('co_refers_too', '50 ms', coalesced => true)");
    const settings = ["exit_on_error", ...(Number((await admin.query<{ v: string }>("show server_version_num"))[0]!.v) >= 170000 ? ["transaction_timeout"] : [])];
    try {
      await until("its sweeper", 5000, async () => (await sweeper()) !== 0);
      const pid = await sweeper();
      for (let i = 1; i <= 5; i++) {
        const from = await coalesced();
        await deferring.transaction(async (tx) => {
          await tx.query("insert into co_defers values ($1, 1)", [i]);
          await tx.query("insert into co_refers values ($1, 1)", [i]);
        });
        await admin.query("insert into co_refers_too values ($1, 7)", [i]);
        await landed(from, 3);
        assert.equal((await coalesced()).dropped, from.dropped, "Postgres refuses a deferred check in the sweeper, so a write that met one was dropped");
      }
      assert.deepEqual([await count("co_refers"), await count("co_refers_too")], [5, 5]);
      for (const setting of settings) {
        const ender = await owned(`co_${setting}`, `perform set_config('${setting}', '${setting === "exit_on_error" ? "on" : "1ms"}', true); perform pg_sleep(0.05); raise exception 'gone';`);
        const from = await coalesced();
        await ender.query(`insert into co_${setting} values (1, 1)`);
        await landed(from, 1);
        assert.ok(logged(new RegExp(`dropped 1 coalesced writes to public\\.co_${setting}: parameter "${setting}" cannot be changed`)));
      }
      assert.equal(await sweeper(), pid, "one sweeper ran all along");
    } finally {
      for (const setting of settings) await admin.query(`drop table if exists co_${setting}, co_${setting}_on`);
      await admin.query("drop table co_defers, co_defers_on, co_refers, co_defers_to, co_refers_too");
    }
  });

  test("one role's writes that keep failing, many at once or each slowly, hold another's back no longer than a turn, and DROP DATABASE ends their sweeper", { timeout: 120_000 }, async () => {
    await admin.query("do $$ begin create role co_failer login; exception when duplicate_object then null; end $$");
    await admin.query("create database co_failing");
    const at = (role: string) => server.url.replace("postgres@", `${role}@`).replace(/\/postgres$/, "/co_failing");
    const db = client(at("postgres"), { max: 1 });
    const failer = client(at("co_failer"), { max: 1 });
    await db.query("create extension kyber");
    await db.query("grant create on schema public to co_failer");
    await db.query("create table prompt (id int primary key)");
    await db.query("select kyber.loss_window('prompt', '50 ms', coalesced => true)");
    // An error that passes, after most of the second the sweeper gives a write, or at once for each of 100,000.
    for (const [table, work, n] of [["slow", "perform pg_sleep(0.9);", 3], ["many", "", 100_000]] as const) {
      await failer.query(`create function ${table}() returns trigger language plpgsql as $$ begin ${work} raise exception 'later' using errcode = '40001'; end $$`);
      await failer.query(`create table ${table} (id int primary key)`);
      await failer.query(`create trigger ${table} before insert on ${table} for each row execute function ${table}()`);
      await failer.query(`select kyber.loss_window('${table}', '50 ms', coalesced => true)`);
      await failer.query(`insert into ${table} select generate_series(1, ${n})`);
    }
    for (let i = 1; i <= 10; i++) {
      await db.query("insert into prompt values ($1)", [i]);
      await until("the other role's write", 2500, async () => (await count("prompt", db)) === i);
      await sleep(300);
    }
    assert.deepEqual([await count("slow", db), await count("many", db)], [0, 0]);
    await failer.end();
    await db.end();
    // It waits ten seconds at most for the sweeper, which tries what it holds once more first.
    await admin.query("drop database co_failing with (force)");
    assert.equal((await coalesced()).waiting, 0);
  });

  faultsTest("a write whose code ends the sweeper all the same is dropped, its owner's next writes wait a minute, and no other role's do", { timeout: 60_000 }, async () => {
    server.restart({ ...quick, "kyber.end_faults": "on" });
    admin = client(server.url, { max: 2 });
    const since = readFileSync(server.log, "utf8").length;
    const ended = () => readFileSync(server.log, "utf8").slice(since).split("kyber's sweeper ended in code it ran for public.co_fatal").length - 1;
    const owner = await owned("co_fatal", catchesAll);
    await admin.query("create table co_lively (id int primary key, x int)");
    await admin.query("select kyber.loss_window('co_lively', '50 ms', coalesced => true)");
    const from = await coalesced();
    try {
      await owner.query("insert into co_fatal values (1, 1)");
      await admin.query("insert into co_lively values (1, 1)");
      await until("the sweeper's end logged", 10_000, async () => ended() === 1);
      await until("the other role's write", 4000, async () => (await count("co_lively")) === 1);
      assert.equal((await coalesced()).dropped - from.dropped, 1, "the write that ended it is dropped");
      await owner.query("insert into co_fatal values (2, 2)");
      for (let i = 2; i <= 4; i++) {
        await admin.query("insert into co_lively values ($1, $1)", [i]);
        await until("the other role's next write", 2500, async () => (await count("co_lively")) === i);
        await sleep(1000);
      }
      assert.equal(ended(), 1, "its owner's code ended one sweeper, and no other since");
      assert.equal(await count("co_fatal"), 0);
      assert.ok((await coalesced()).waiting > 0, "its owner's next write rests");
      // A table dropped while its write rests takes the write with it, at the next apply of any other's.
      const held = await coalesced();
      await owner.query("drop table co_fatal");
      await admin.query("insert into co_lively values (5, 5)");
      await landed(held, 2, 5000);
    } finally {
      await owner.end();
      server.restart(quick);
      admin = client(server.url, { max: 2 });
      await admin.query("drop table if exists co_fatal, co_fatal_on, co_lively");
    }
  });

  test("a table with rules is not coalesced: refused at its declaration, as the rule is made, and at a write where an older kyber let one be made, and a held write that meets one is dropped with the reason", async () => {
    await admin.query("create table co_ruled (id int primary key, x int)");
    await admin.query("create rule co_ruled_r as on insert to co_ruled do also notify co_ruled");
    assert.match(await refusal(admin, "select kyber.loss_window('co_ruled', '50 ms', coalesced => true)"), /"co_ruled" has rules, which a coalesced table may not/);
    await admin.query("drop rule co_ruled_r on co_ruled");
    await admin.query("select kyber.loss_window('co_ruled', '300 ms', coalesced => true)");
    const from = await coalesced();
    await admin.query("insert into co_ruled values (1, 1)");
    assert.match(await refusal(admin, "create rule co_ruled_r as on insert to co_ruled do also notify co_ruled"), /"co_ruled" could no longer be coalesced/);
    // The row taken out, the rule made and the row put back, by hand: a restore's row is not asked for what a restore makes after it.
    await admin.transaction(async (tx) => {
      await tx.query("delete from kyber.loss_windows where relid = 'co_ruled'::regclass");
      await tx.query("create rule co_ruled_r as on insert to co_ruled do also notify co_ruled");
      await tx.query("insert into kyber.loss_windows values ('co_ruled', '300 ms', true)");
    });
    assert.match(await refusal(admin, "insert into co_ruled values (2, 2)"), /"co_ruled" is coalesced, so it takes no writes while it has rules/);
    await landed(from, 1);
    assert.equal((await coalesced()).dropped - from.dropped, 1);
    assert.ok(logged(/dropped 1 coalesced writes to public\.co_ruled: INSERT with ON CONFLICT clause cannot be used with table that has INSERT or UPDATE rules/));
    assert.deepEqual(await rows(admin, "select * from co_ruled"), []);
  });

  test("COPY and TRUNCATE write at once; a value stored out of line is copied in, and lands after its source is gone", async () => {
    await admin.query("create table co_doc (id int primary key, body text)");
    await admin.query("create table co_source (id int primary key, body text)");
    // A trigger's error that passes keeps the write until the source is gone and the table truncated, which a window alone can outlast.
    await admin.query("create table co_doc_held (on_ boolean)");
    await admin.query(
      "create function co_doc_held() returns trigger language plpgsql as $$ begin if exists (select 1 from co_doc_held) then raise exception 'held' using errcode = '40001'; end if; return new; end $$",
    );
    await admin.query("create trigger co_doc_held before insert on co_doc for each row execute function co_doc_held()");
    await admin.query("select kyber.loss_window('co_doc', '300 ms', coalesced => true)");
    server.psql("copy co_doc from stdin;\n1\tcopied\n\\.\n");
    assert.deepEqual(await rows(admin, "select id, body from co_doc"), [{ id: 1, body: "copied" }]);
    await admin.query("insert into co_source select 2, string_agg(md5(g::text), '') from generate_series(1, 20000) g");
    await admin.query("insert into co_doc_held values (true)");
    const from = await coalesced();
    await admin.query("insert into co_doc select id, body from co_source");
    await admin.query("delete from co_source");
    await admin.query("vacuum co_source");
    await admin.query("truncate co_doc");
    assert.deepEqual(await rows(admin, "select id from co_doc"), []);
    assert.ok((await coalesced()).waiting > 0);
    await admin.query("delete from co_doc_held");
    await landed(from, 1);
    assert.deepEqual(await rows(admin, "select id, length(body) as n, body = (select string_agg(md5(g::text), '') from generate_series(1, 20000) g) as same from co_doc"), [{ id: 2, n: 640000, same: true }]);
  });

  test("a write whose table changed before its window passed is dropped, and the log says why", async () => {
    await admin.query("create table co_shape (id int primary key, x int)");
    await admin.query("select kyber.loss_window('co_shape', '1 minute', coalesced => true)");
    await admin.query("insert into co_shape values (1, 1)");
    await admin.query("alter table co_shape add column y int");
    // A minute is long: a clean restart writes what is held, which shows the drop now.
    const from = await coalesced();
    server.restart(quick);
    admin = client(server.url, { max: 2 });
    await until("the log line", 5000, async () => logged(/dropped 1 coalesced writes to public\.co_shape: its columns or its primary key changed after the write/));
    assert.deepEqual(await rows(admin, "select * from co_shape"), []);
    assert.ok(from.waiting > 0);
  });

  test("a clean shutdown writes what is held; DROP DATABASE drops it", async () => {
    await admin.query("create table co_held (id int primary key)");
    await admin.query("select kyber.loss_window('co_held', '1 minute', coalesced => true)");
    await admin.query("insert into co_held values (1), (2)");
    // One kept for a later try as well, which its table can take by now.
    const owner = await owned("co_kept", "raise exception 'not yet' using errcode = '40001';");
    await owner.query("insert into co_kept values (1, 1)");
    await until("a write kept", 5000, async () => logged(/kept 1 coalesced writes to public\.co_kept for its next try: not yet/));
    await owner.query("delete from co_kept_on");
    await owner.end();
    assert.ok((await coalesced()).waiting > 0);
    server.restart(quick);
    admin = client(server.url, { max: 2 });
    assert.deepEqual(await rows(admin, "select id from co_held order by id"), [{ id: 1 }, { id: 2 }]);
    assert.deepEqual(await rows(admin, "select id from co_kept"), [{ id: 1 }]);
    assert.equal((await coalesced()).waiting, 0);

    await admin.query("create database co_dropped");
    const there = client(server.url.replace(/\/postgres$/, "/co_dropped"), { max: 1 });
    await there.query("create extension kyber");
    await there.query("create table held (id int primary key)");
    await there.query("select kyber.loss_window('held', '1 minute', coalesced => true)");
    await there.query("insert into held select generate_series(1, 100)");
    assert.ok((await coalesced()).waiting > 0);
    await there.end();
    await admin.query("drop database co_dropped");
    assert.equal((await coalesced()).waiting, 0);
  });

  // Each committed transaction's writes wait up to their window and cannot be written early or taken back: one role that committed a transaction for every unit the server has would fail every other's coalesced writes, in every database, until its windows passed.
  test("one database and role holds three quarters of the units at most, and half while another's wait: another role's writes find room", { timeout: 120_000 }, async () => {
    for (const r of ["co_hog", "co_other"]) {
      await admin.query(`drop role if exists ${r}`);
      await admin.query(`create role ${r} login`);
      await admin.query(`create table ${r}_t (id int primary key, x int)`);
      await admin.query(`alter table ${r}_t owner to ${r}`);
      await admin.query(`select kyber.loss_window('${r}_t', '10 s', coalesced => true)`);
    }
    await admin.query("create procedure co_fill(t regclass, n int) language plpgsql as $$ begin for i in 1..n loop execute format('insert into %s values (%s, 0)', t, i); commit; end loop; end $$");
    await admin.query("grant execute on procedure co_fill to co_hog, co_other");
    const as = (role: string) => client(Object.assign(new URL(server.url), { username: role }).href, { max: 1 });
    const hog = as("co_hog");
    const other = as("co_other");
    const from = await coalesced();
    // A transaction each, until one is refused: 6,144 of the 8,192, with nobody else's waiting.
    const alone = await failure(hog, "call co_fill('co_hog_t', 9000)");
    assert.match(alone.message, /no room for another transaction of this role's coalesced writes in this database/);
    assert.match(alone.detail ?? "", /hold 6144 of the server's 8192/);
    await other.query("insert into co_other_t values (1, 1)");
    // With another's waiting, half: the role that holds more takes no more until its windows pass.
    const crowded = await failure(hog, "insert into co_hog_t values (9001, 0)");
    assert.match(crowded.message, /no room for another transaction of this role's coalesced writes in this database/);
    for (let i = 2; i <= 100; i++) await other.query("insert into co_other_t values ($1, $1)", [i]);
    await landed(from, 6144 + 100, 30_000);
    assert.deepEqual(await rows(admin, "select (select count(*)::int from co_hog_t) as hog, (select count(*)::int from co_other_t) as other"), [{ hog: 6144, other: 100 }]);
    // All gone, the role writes again.
    const after = await coalesced();
    await hog.query("insert into co_hog_t values (9002, 0)");
    await landed(after, 1, 15_000);
  });

  test("kyber.coalesce_memory: one database and role holds three quarters of it at most, and half while another's wait", async () => {
    for (const r of ["co_big", "co_small"]) {
      await admin.query(`drop role if exists ${r}`);
      await admin.query(`create role ${r} login`);
      await admin.query(`create table ${r}_t (id int primary key, body text)`);
      await admin.query(`alter table ${r}_t owner to ${r}`);
      await admin.query(`select kyber.loss_window('${r}_t', '5 s', coalesced => true)`);
    }
    await admin.query("alter system set kyber.coalesce_memory = '1MB'");
    await admin.query("select pg_reload_conf()");
    try {
      await until("the reload", 2000, async () => (await rows(admin, "select current_setting('kyber.coalesce_memory') as v"))[0]!.v === "1MB");
      const as = (role: string) => client(Object.assign(new URL(server.url), { username: role }).href, { max: 1 });
      const big = as("co_big");
      const small = as("co_small");
      const from = await coalesced();
      // Transactions of about 100 kB, until one is refused: those taken hold no more than three quarters of 1 MB, and one more would pass it.
      let taken = 0;
      let held = 0;
      for (; taken < 20; taken++) {
        const e = await failure(big, `insert into co_big_t select ${taken} * 100 + g, repeat(md5(g::text), 100) from generate_series(1, 30) g`);
        if (e.message) {
          assert.match(e.message, /no room for another transaction of this role's coalesced writes in this database/);
          held = Number(/and (\d+) kB of kyber.coalesce_memory/.exec(e.detail ?? "")?.[1]);
          break;
        }
      }
      assert.ok(taken >= 3 && held <= 768 && held + held / taken > 768, `${taken} transactions, ${held} kB, in three quarters of 1 MB`);
      await small.query("insert into co_small_t select g, repeat(md5(g::text), 100) from generate_series(1, 30) g");
      // With another's waiting, half: a small transaction of the role that holds more is refused too.
      assert.match(await refusal(big, "insert into co_big_t values (5000, 'x')"), /no room for another transaction of this role's coalesced writes in this database/);
      await landed(from, 30 * (taken + 1), 15_000);

      // A role that holds none is held to the same memory: no one transaction of its takes the rest from every other role.
      const again = await coalesced();
      const rowsOf100kB = (n: number) => `select 10000 + g, repeat(md5(g::text), 3200) from generate_series(1, ${n}) g`;
      const whole = await failure(big, `insert into co_big_t ${rowsOf100kB(8)}`);
      assert.match(whole.message, /no room for this transaction's coalesced writes/);
      assert.match(whole.detail ?? "", /They take \d+ kB. One database and role may hold three quarters of kyber.coalesce_memory \(1 MB\), and half while another's wait too/);
      await small.query("insert into co_small_t values (5000, 'x')");
      assert.match(await refusal(big, `insert into co_big_t ${rowsOf100kB(6)}`), /no room for this transaction's coalesced writes/, "over half, with another's waiting");
      await big.query(`insert into co_big_t ${rowsOf100kB(4)}`);
      await landed(again, 5, 15_000);
    } finally {
      await admin.query("alter system reset kyber.coalesce_memory");
      await admin.query("select pg_reload_conf()");
    }
  });

  test("kyber.coalesce_memory: a transaction whose writes would pass it fails, and takes nothing", async () => {
    await admin.query("create table co_mem (id int primary key, body text)");
    await admin.query("select kyber.loss_window('co_mem', '50 ms', coalesced => true)");
    await admin.query("alter system set kyber.coalesce_memory = '1MB'");
    await admin.query("select pg_reload_conf()");
    try {
      await until("the reload", 2000, async () => (await rows(admin, "select current_setting('kyber.coalesce_memory') as v"))[0]!.v === "1MB");
      const message = await refusal(admin, "insert into co_mem select g, repeat(md5(g::text), 1000) from generate_series(1, 64) g");
      assert.match(message, /kyber has no room for this transaction's coalesced writes/);
      assert.equal((await coalesced()).waiting, 0);
      const from = await coalesced();
      await admin.query("insert into co_mem values (1, 'small')");
      await landed(from, 1);
    } finally {
      await admin.query("alter system reset kyber.coalesce_memory");
      await admin.query("select pg_reload_conf()");
    }
  });
});
