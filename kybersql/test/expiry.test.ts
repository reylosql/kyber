// Expiry and connections as rows (extension/src/sweep.c): the column a table's rows expire by, the sweeper that deletes them, proxies that lapse and the connections and rows that end with them. A server of its own: it sweeps every 20 ms, restarts, and makes, copies, renames and drops databases.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { postgres } from "../src/index.ts";
import { Postgres } from "./reference/index.ts";
import { bindir, faultsTest, type OwnServer, ownServer, ownServerSkip, Reader, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await ownServerSkip(url);
// Every database with work holds a sweeper, beside its live queries' worker.
const quick = { "kyber.sweep_interval": "20", max_worker_processes: "24" };
/** A row that refused is tried again after a wait that doubles from a second up to a minute, so once freed it goes within that. */
const heldWait = 65_000;

const until = async (what: string, ms: number, check: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`Not within ${ms} ms: ${what}`);
    await sleep(20);
  }
};

describe("expiry and connections", { skip, concurrency: false }, () => {
  let server: OwnServer;
  let admin: Postgres;
  let bin = "";
  const clients: Postgres[] = [];
  const at = (db: string) => server.url.replace(/\/postgres$/, `/${db}`);
  const client = (...args: ConstructorParameters<typeof Postgres>): Postgres => {
    const c = new Postgres(...args);
    clients.push(c);
    return c;
  };
  before(async () => {
    bin = await bindir(url!);
    server = await ownServer(url!);
    server.restart(quick);
    admin = client(server.url, { max: 2 });
  });
  after(async () => {
    for (const c of clients) await c.end().catch(() => {});
    server?.stop();
  });

  const failure = async (db: Postgres, statement: string): Promise<{ message: string; code?: string; detail?: string; hint?: string }> => {
    try {
      await db.query(statement);
    } catch (e) {
      return e as { message: string; code?: string; detail?: string; hint?: string };
    }
    return { message: "" };
  };
  const refusal = async (db: Postgres, statement: string) => (await failure(db, statement)).message;
  const expiry = async (db: Postgres, table: string) => (await db.query<{ c: string | null }>("select kyber.expiry($1::regclass)::text as c", [table]))[0]!.c;
  const count = async (db: Postgres, table: string) => Number((await db.query<{ n: string }>(`select count(*)::text as n from ${table}`))[0]!.n);
  const sweeper = async (db: Postgres) => (JSON.parse((await db.query<{ s: string }>("select kyber.server() as s"))[0]!.s) as { expiry: { sweeper: number | null; swept: number } }).expiry;
  /** The databases whose sweeper has connected. */
  const sweepers = async () => (await admin.query<{ datname: string }>("select datname from pg_stat_activity where backend_type = 'kyber sweeper' and datname is not null order by datname")).map((r) => r.datname);
  /** A database of the test's own, with kyber. */
  const database = async (name: string) => {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.query(`create database ${name}`);
    const db = client(at(name), { max: 2 });
    await db.query("create extension kyber");
    return db;
  };

  test("a table's owner names a timestamptz column an index leads with; null ends it", async () => {
    await admin.query("create table ex_rules (id int primary key, ends timestamptz, at_local timestamp, n int)");
    assert.match(await refusal(admin, "select kyber.expiry('ex_rules', 'ends')"), /no index of "ex_rules" leads with "ends", so each sweep would read the whole table/);
    await admin.query("create index on ex_rules (n, ends)");
    assert.match(await refusal(admin, "select kyber.expiry('ex_rules', 'ends')"), /no index of "ex_rules" leads with "ends"/, "an index that does not lead with it");
    await admin.query("create index on ex_rules (ends) where n > 0");
    assert.match(await refusal(admin, "select kyber.expiry('ex_rules', 'ends')"), /no index of "ex_rules" leads with "ends"/, "a partial index");
    await admin.query("create index on ex_rules (ends)");
    assert.deepEqual(await admin.query("select kyber.expiry('ex_rules', 'ends')::text as c"), [{ c: "ends" }]);
    assert.equal(await expiry(admin, "ex_rules"), "ends");
    await admin.query("create index on ex_rules (at_local)");
    assert.match(await refusal(admin, "select kyber.expiry('ex_rules', 'at_local')"), /column "at_local" is timestamp without time zone, and a row's time to expire is a timestamptz/);
    assert.match(await refusal(admin, "select kyber.expiry('ex_rules', 'n')"), /column "n" is integer/);
    assert.match(await refusal(admin, "select kyber.expiry('ex_rules', 'nope')"), /column "nope" of relation "ex_rules" does not exist/);
    assert.match(await refusal(admin, "select kyber.expiry('ex_rules', 'xmin')"), /is a system column/);
    assert.equal(await expiry(admin, "ex_rules"), "ends", "a refusal changes nothing");
    await admin.query("select kyber.expiry('ex_rules', null)");
    assert.equal(await expiry(admin, "ex_rules"), null);

    // A domain over timestamptz is one; a partitioned table sweeps its partitions.
    await admin.query("create domain ex_moment as timestamptz");
    await admin.query("create table ex_domain (ends ex_moment)");
    await admin.query("create index on ex_domain (ends)");
    await admin.query("select kyber.expiry('ex_domain', 'ends')");
    await admin.query("create table ex_parted (id int, ends timestamptz) partition by range (id)");
    await admin.query("create table ex_part partition of ex_parted for values from (0) to (100)");
    await admin.query("create index on ex_parted (ends)");
    await admin.query("select kyber.expiry('ex_parted', 'ends')");

    await admin.query("create view ex_view as select * from ex_rules");
    assert.match(await refusal(admin, "select kyber.expiry('ex_view', 'ends')"), /"ex_view" is not a table/);
    assert.match(await refusal(admin, "select kyber.expiry('pg_class', 'relname')"), /is a system catalog/);
    assert.match(await refusal(admin, "select kyber.expiry('kyber.proxies', 'expires_at')"), /"proxies" is kyber's own/);
    assert.match(await refusal(admin, "select kyber.expiry(null, 'ends')"), /needs a table/);
    await admin.query("create table ex_forced (ends timestamptz)");
    await admin.query("create index on ex_forced (ends)");
    await admin.query("alter table ex_forced enable row level security, force row level security");
    assert.match(await refusal(admin, "select kyber.expiry('ex_forced', 'ends')"), /forces row-level security, so its owner's deletes would go through its policies/);
    const one = client(server.url, { max: 1 });
    await one.query("create temp table ex_temp (ends timestamptz)");
    await one.query("create index on ex_temp (ends)");
    assert.match(await refusal(one, "select kyber.expiry('ex_temp', 'ends')"), /is temporary, which the sweeper, a session of its own, cannot see/);

    await admin.query("create role ex_other login");
    await admin.query("create role ex_owners");
    await admin.query("create table ex_owned (ends timestamptz)");
    await admin.query("create index on ex_owned (ends)");
    await admin.query("alter table ex_owned owner to ex_owners");
    const other = client(server.url.replace("postgres@", "ex_other@"), { max: 1 });
    assert.match(await refusal(other, "select kyber.expiry('ex_rules', 'ends')"), /must be owner of table ex_rules/);
    assert.match(await refusal(other, "select kyber.expiry('ex_owned', 'ends')"), /must be owner of table ex_owned/);
    await admin.query("grant ex_owners to ex_other");
    await other.query("select kyber.expiry('ex_owned', 'ends')");
    assert.equal(await expiry(admin, "ex_owned"), "ends");
    // The table itself is the extension owner's to write, through kyber.expiry; every role may read it.
    assert.match(await refusal(other, "delete from kyber.expirations"), /permission denied/);
    assert.deepEqual(await other.query("select attname::text from kyber.expirations where relid = 'ex_owned'::regclass"), [{ attname: "ends" }]);
    for (const t of ["ex_domain", "ex_parted", "ex_owned"]) await admin.query(`select kyber.expiry('${t}', null)`);
  });

  test("a table with rows past their time already is refused, its rows left, unless told to delete them", async () => {
    const table = async (name: string, ends = "now() + case when g <= 3 then -interval '1 day' else interval '1 day' end", n = 5) => {
      await admin.query(`create table ${name} (id int primary key, ends timestamptz, made timestamptz default now())`);
      await admin.query(`create index on ${name} (ends)`);
      await admin.query(`create index on ${name} (made)`);
      await admin.query(`insert into ${name} (id, ends) select g, ${ends} from generate_series(1, ${n}) g`);
    };
    const ids = async (name: string) => (await admin.query<{ id: number }>(`select id from ${name} order by id`)).map((r) => r.id);

    await table("ex_past");
    const refused = await failure(admin, "select kyber.expiry('ex_past', 'ends')");
    assert.deepEqual(
      [refused.code, refused.message, refused.detail, refused.hint],
      [
        "23514",
        '3 rows of "ex_past" are already past "ends" and would be deleted at once',
        'Kyber deletes each row once the time in its "ends" has passed.',
        "To delete them: SELECT kyber.expiry('public.ex_past', 'ends', delete_expired => true);",
      ],
    );
    // The column a mistake names: every row is past the time it was made.
    assert.match(await refusal(admin, "select kyber.expiry('ex_past', 'made')"), /^5 rows of "ex_past" are already past "made"/);
    for (const no of ["false", "null"]) assert.match(await refusal(admin, `select kyber.expiry('ex_past', 'ends', delete_expired => ${no})`), /^3 rows of "ex_past"/);
    assert.equal(await expiry(admin, "ex_past"), null, "a refusal declares nothing");
    await sleep(200);
    assert.deepEqual(await ids("ex_past"), [1, 2, 3, 4, 5], "nor does it delete");
    await admin.query(refused.hint!.replace("To delete them: ", ""));
    await until("the expired rows swept", 5000, async () => (await count(admin, "ex_past")) === 2);
    assert.deepEqual(await ids("ex_past"), [4, 5]);

    // Again, as a migration is: the rows expire by the column already, so a sweep deletes what is past whatever this says. Not by another column.
    await admin.query("create table ex_past_holder (held int references ex_past (id))");
    await admin.query("insert into ex_past_holder values (4)");
    await admin.query("update ex_past set ends = now() where id = 4");
    await admin.query("select kyber.expiry('ex_past', 'ends')");
    assert.deepEqual(await ids("ex_past"), [4, 5]);
    assert.match(await refusal(admin, "select kyber.expiry('ex_past', 'made')"), /^2 rows of "ex_past" are already past "made"/);
    assert.equal(await expiry(admin, "ex_past"), "ends");
    await admin.query("select kyber.expiry('ex_past', null)");
    assert.match(await refusal(admin, "select kyber.expiry('ex_past', 'ends')"), /^1 row of "ex_past" is already past "ends" and would be deleted at once$/, "once ended, it is asked anew");
    const nothing = await failure(admin, "select kyber.expiry('ex_past', null, delete_expired => true)");
    assert.deepEqual([nothing.code, nothing.message], ["22023", "delete_expired needs a column"]);

    // A transaction that deletes them by its own now() first leaves none, however long it then takes.
    const one = client(server.url, { max: 1 });
    await table("ex_past_moving", "now() + case when g <= 3 then interval '100 ms' else interval '1 day' end");
    await sleep(120);
    await one.transaction(async (tx) => {
      await tx.query("update ex_past_moving set ends = now() + interval '20 ms' where id = 4");
      await tx.query("delete from ex_past_moving where ends <= now()");
      await tx.query("select pg_sleep(0.05)");
      await tx.query("select kyber.expiry('ex_past_moving', 'ends')");
    });
    await until("the row that expired meanwhile", 5000, async () => (await count(admin, "ex_past_moving")) === 1);
    // And one whose snapshot predates a row that is past its time still finds it.
    await table("ex_past_later", "now() + interval '1 day'");
    await assert.rejects(
      one.transaction(async (tx) => {
        await tx.query("set transaction isolation level repeatable read");
        await tx.query("select 1 from ex_past_later");
        await admin.query("insert into ex_past_later values (6, now() - interval '1 day')");
        await tx.query("select kyber.expiry('ex_past_later', 'ends')");
      }),
      /1 row of "ex_past_later" is already past "ends"/,
    );

    // A row of a partition counts. A name that needs quoting comes back in the hint as it must be written.
    await admin.query(`create schema "ex S"`);
    await admin.query(`create table "ex S"."it's" (id int, "Ends at" timestamptz) partition by range (id)`);
    await admin.query(`create table ex_past_part partition of "ex S"."it's" for values from (0) to (100)`);
    await admin.query(`create index on "ex S"."it's" ("Ends at")`);
    await admin.query(`insert into "ex S"."it's" values (1, now() - interval '1 day'), (2, null)`);
    const quoted = await failure(admin, `select kyber.expiry('"ex S"."it''s"', 'Ends at')`);
    assert.equal(quoted.hint, `To delete them: SELECT kyber.expiry('"ex S"."it''s"', 'Ends at', delete_expired => true);`);
    await admin.query(quoted.hint!.replace("To delete them: ", ""));
    await until("the partition's row", 5000, async () => (await count(admin, "ex_past_part")) === 1);

    // Past 100,000 it stops counting.
    await table("ex_past_many", "now() - interval '1 day'", 100_001);
    assert.match(await refusal(admin, "select kyber.expiry('ex_past_many', 'ends')"), /^more than 100000 rows of "ex_past_many" are already past "ends" and would be deleted at once$/);

    // The rows are read as the table's owner: what planning that read runs, a CHECK constraint's function here, is not run as the superuser who calls.
    await admin.query("create role ex_past_owner");
    await admin.query("create function ex_past_who(int) returns boolean immutable language plpgsql as $$ begin raise notice 'run by %', current_user; return true; end $$");
    await table("ex_past_owned", "now() + interval '1 day'");
    await admin.query("alter table ex_past_owned add check (ex_past_who(1))");
    await admin.query("alter table ex_past_owned owner to ex_past_owner");
    const said: string[] = [];
    const caller = client(server.url, { max: 1, onnotice: (n) => said.push(n.M ?? "") });
    await caller.query("set constraint_exclusion = on");
    await caller.query("select kyber.expiry('ex_past_owned', 'ends')");
    assert.deepEqual([...new Set(said)], ["run by ex_past_owner"]);
    for (const t of ["ex_past_moving", "ex_past_owned", `"ex S"."it''s"`]) await admin.query(`select kyber.expiry('${t}', null)`);
  });

  test("a database whose SQL is 0.3.0's goes on as it was until ALTER EXTENSION kyber UPDATE", async (t) => {
    const available = await admin.query("select 1 from pg_available_extension_versions where name = 'kyber' and version = '0.3.0'");
    if (available.length === 0) return t.skip("kyber 0.3.0's script is not installed");
    await admin.query("drop database if exists ex_older with (force)");
    await admin.query("create database ex_older");
    const db = client(at("ex_older"), { max: 1 });
    await db.query("create extension kyber version '0.3.0'");
    for (const name of ["before", "after"]) {
      await db.query(`create table ${name} (ends timestamptz)`);
      await db.query(`create index on ${name} (ends)`);
      await db.query(`insert into ${name} values (now() - interval '1 day'), (now() + interval '1 day')`);
    }
    await db.query("select kyber.expiry('before', 'ends')");
    await until("the expired row swept", 5000, async () => (await count(db, "before")) === 1);
    await db.query("alter extension kyber update");
    assert.equal(await expiry(db, "before"), "ends", "its rows go on expiring");
    await db.query("insert into before values (now())");
    await until("the next one", 5000, async () => (await count(db, "before")) === 1);
    assert.match(await refusal(db, "select kyber.expiry('after', 'ends')"), /^1 row of "after" is already past "ends"/);
    await db.end();
    await admin.query("drop database ex_older with (force)");
  });

  test("rows go once their time has passed, as the table's owner, and a live query sees them go", async () => {
    await admin.query("create role ex_app");
    await admin.query("create table ex_sessions (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_sessions (ends)");
    await admin.query("create table ex_deleted_by (who text)");
    await admin.query("alter table ex_sessions owner to ex_app");
    await admin.query("grant insert on ex_deleted_by to ex_app");
    await admin.query("create function ex_note() returns trigger language plpgsql as $$ begin insert into public.ex_deleted_by values (current_user); return old; end $$");
    await admin.query("create trigger ex_note after delete on ex_sessions for each row execute function ex_note()");
    await admin.query("insert into ex_sessions select g, now() + interval '1 hour' from generate_series(1, 5) g");
    await admin.query("select kyber.expiry('ex_sessions', 'ends')");
    await until("a sweeper for the database", 5000, async () => (await sweeper(admin)).sweeper !== null);

    const live = await admin.watch<{ id: number; ends: string }>("select id, ends::text from ex_sessions order by id");
    const reader = new Reader(live);
    assert.deepEqual((await reader.next()).value.map((r) => r.id), [1, 2, 3, 4, 5]);
    await admin.query("update ex_sessions set ends = now() + interval '300 ms' where id in (2, 4)");
    assert.deepEqual((await reader.next()).value.map((r) => r.id), [1, 2, 3, 4, 5], "the update's own delivery");
    const started = Date.now();
    const gone = await reader.next(5000);
    assert.deepEqual(gone.value.map((r) => r.id), [1, 3, 5]);
    assert.deepEqual(gone.events.map((e) => e.kind), ["removed", "removed"]);
    assert.ok(Date.now() - started >= 200, "not before their time");
    assert.deepEqual(await admin.query("select distinct who from ex_deleted_by"), [{ who: "ex_app" }], "deleted as the table's owner");
    await reader.none(300);
    assert.ok((await sweeper(admin)).swept >= 2);
    await live.close();

    // A row inserted already expired goes at the next sweep.
    await admin.query("insert into ex_sessions values (6, now() - interval '1 second')");
    await until("the expired row swept", 2000, async () => (await count(admin, "ex_sessions where id = 6")) === 0);
    await admin.query("select kyber.expiry('ex_sessions', null)");
  });

  test("ALTER TABLE follows the column's rename, in inheritors too, and refuses a change that ends it or forces row-level security; a drop forgets it", async () => {
    await admin.query("create table ex_alter (id int, ends timestamptz)");
    await admin.query("create index on ex_alter (ends)");
    await admin.query("select kyber.expiry('ex_alter', 'ends')");
    await admin.query("alter table ex_alter rename column ends to expires");
    assert.equal(await expiry(admin, "ex_alter"), "expires");
    await admin.query("insert into ex_alter values (1, now() - interval '1 second')");
    await until("swept by its new name", 2000, async () => (await count(admin, "ex_alter")) === 0);
    const retyped = await failure(admin, "alter table ex_alter alter column expires type timestamp");
    assert.equal(retyped.message, 'the rows of "ex_alter" could no longer expire by its column "expires"');
    assert.equal(retyped.detail, 'After the command, column "expires" is timestamp without time zone, and a row\'s time to expire is a timestamptz.');
    assert.equal(retyped.hint, "End that first: SELECT kyber.expiry('public.ex_alter', null).");
    // Forced row-level security would put the owner's deletes through its policies, as kyber.expiry says.
    assert.equal((await failure(admin, "alter table ex_alter force row level security")).detail, 'After the command, "ex_alter" forces row-level security, so its owner\'s deletes would go through its policies.');
    // Other changes pass, row-level security its owner bypasses among them.
    await admin.query("alter table ex_alter enable row level security");
    await admin.query("alter table ex_alter add column note text");
    await admin.query("alter table ex_alter rename column note to remark");
    assert.equal(await expiry(admin, "ex_alter"), "expires");
    await admin.query("alter table ex_alter drop column expires");
    assert.equal(await expiry(admin, "ex_alter"), null, "a dropped column's expiry goes with it");

    await admin.query("create table ex_parent (id int, ends timestamptz)");
    await admin.query("create table ex_child () inherits (ex_parent)");
    await admin.query("create index on ex_parent (ends)");
    await admin.query("create index on ex_child (ends)");
    await admin.query("select kyber.expiry('ex_parent', 'ends')");
    await admin.query("select kyber.expiry('ex_child', 'ends')");
    await admin.query("alter table ex_parent rename column ends to stops");
    assert.equal(await expiry(admin, "ex_parent"), "stops");
    assert.equal(await expiry(admin, "ex_child"), "stops");

    await admin.query("create table ex_dropped (ends timestamptz)");
    await admin.query("create index on ex_dropped (ends)");
    await admin.query("select kyber.expiry('ex_dropped', 'ends')");
    const [{ oid }] = (await admin.query<{ oid: string }>("select 'ex_dropped'::regclass::oid::text as oid")) as [{ oid: string }];
    await admin.query("drop table ex_dropped");
    assert.deepEqual(await admin.query("select 1 from kyber.expirations where relid::oid = $1::oid", [oid]), []);
    for (const t of ["ex_parent", "ex_child"]) await admin.query(`select kyber.expiry('${t}', null)`);
  });

  test("DROP INDEX refuses the last index that leads with the column, concurrently too; another made first lets it go", async () => {
    await admin.query("create table ex_indexed (id int primary key, ends timestamptz, n int)");
    await admin.query("create index ex_indexed_ends on ex_indexed (ends)");
    await admin.query("create index ex_indexed_n on ex_indexed (n)");
    await admin.query("select kyber.expiry('ex_indexed', 'ends')");
    const refused = await failure(admin, "drop index ex_indexed_ends");
    assert.equal(refused.message, 'the rows of "ex_indexed" expire by its column "ends", which no index would lead with');
    assert.equal(refused.hint, `Create another index on ("ends") first, or end its expiry: SELECT kyber.expiry('public.ex_indexed', null).`);
    assert.match(await refusal(admin, "drop index concurrently ex_indexed_ends"), /no index would lead with/);
    assert.match(await refusal(admin, "drop index ex_indexed_n, ex_indexed_ends"), /no index would lead with/, "with another index");
    // An index that does not lead with it goes; one made first takes its place.
    await admin.query("drop index ex_indexed_n");
    await admin.query("create index ex_indexed_ends_id on ex_indexed (ends, id)");
    await admin.query("drop index concurrently ex_indexed_ends");
    assert.match(await refusal(admin, "drop index ex_indexed_ends_id"), /no index would lead with/);
    await admin.query("select kyber.expiry('ex_indexed', null)");
    await admin.query("drop index ex_indexed_ends_id");

    // A partitioned table's own index.
    await admin.query("create table ex_indexed_parted (id int, ends timestamptz) partition by range (id)");
    await admin.query("create table ex_indexed_part partition of ex_indexed_parted for values from (0) to (100)");
    await admin.query("create index ex_indexed_parted_ends on ex_indexed_parted (ends)");
    await admin.query("select kyber.expiry('ex_indexed_parted', 'ends')");
    assert.match(await refusal(admin, "drop index ex_indexed_parted_ends"), /the rows of "ex_indexed_parted" expire by its column "ends", which no index would lead with/);
    await admin.query("select kyber.expiry('ex_indexed_parted', null)");
  });

  test("pg_dump keeps each table's column by name, which a restore can number differently", async () => {
    const source = await database("ex_dump");
    await source.query("create table t (id int, gone int, ends timestamptz)");
    await source.query("alter table t drop column gone");
    await source.query("create index on t (ends)");
    await source.query("select kyber.expiry('t', 'ends')");
    await source.query("insert into t values (1, now() + interval '1 hour'), (2, now() + interval '1 hour')");
    const dump = execFileSync(`${bin}/pg_dump`, ["-d", at("ex_dump")]).toString();
    await admin.query("drop database if exists ex_restored with (force)");
    await admin.query("create database ex_restored");
    execFileSync(`${bin}/psql`, ["-X", "-q", "-v", "ON_ERROR_STOP=1", at("ex_restored")], { input: dump, stdio: ["pipe", "ignore", "pipe"] });
    const restored = client(at("ex_restored"), { max: 1 });
    assert.deepEqual(await restored.query("select attnum from pg_attribute where attrelid = 't'::regclass and attname = 'ends'"), [{ attnum: 2 }], "renumbered");
    assert.equal(await expiry(restored, "t"), "ends");
    assert.deepEqual(await restored.query("select relid::text, attname::text from kyber.expirations order by 1"), [
      { relid: "kyber.proxies", attname: "expires_at" },
      { relid: "t", attname: "ends" },
    ]);
    // Its sweeper came with the commit that restored it.
    await restored.query("update t set ends = now() - interval '1 second' where id = 1");
    await until("swept in the restored database", 3000, async () => (await count(restored, "t")) === 1);
    await restored.end();
    await source.end();
    for (const d of ["ex_dump", "ex_restored"]) await admin.query(`drop database ${d} with (force)`);
  });

  test("the role that owns a database dumps it and restores it into another, with its expiry, loss windows, proxies and connections", async () => {
    const as = (role: string, db: string) => server.url.replace("postgres@", `${role}@`).replace(/\/postgres$/, `/${db}`);
    for (const d of ["ex_own_a", "ex_own_b"]) await admin.query(`drop database if exists ${d} with (force)`);
    for (const r of ["kyber_restorer", "kyber_stranger"]) await admin.query(`drop role if exists ${r}`);
    await admin.query("create role kyber_restorer login");
    await admin.query("create role kyber_stranger login");
    // As on a managed Postgres: a superuser makes the database and the extension, and the app's role owns both databases and everything in them.
    for (const d of ["ex_own_a", "ex_own_b"]) {
      await admin.query(`create database ${d} owner kyber_restorer`);
      const su = client(at(d), { max: 1 });
      await su.query("create extension kyber");
      await su.end();
    }
    const a = client(as("kyber_restorer", "ex_own_a"), { max: 1 });
    await a.query("create table t (id int primary key, ends timestamptz)");
    await a.query("create index on t (ends)");
    await a.query("select kyber.expiry('t', 'ends')");
    await a.query("insert into t values (1, now() + interval '1 hour'), (2, now() + interval '1 hour')");
    await a.query("create table w (id int primary key, v int)");
    await a.query("select kyber.loss_window('w', '1 second')");
    const [{ token }] = (await a.query<{ token: string }>("select kyber.open_proxy('1 hour') as token")) as [{ token: string }];
    const [{ id }] = (await a.query<{ id: string }>("select id::text from kyber.open_connection($1)", [token])) as [{ id: string }];
    await a.query("create table r (connection_id uuid references kyber.connections (id) on delete cascade)");
    await a.query("insert into r values ($1)", [id]);
    await a.end();

    const dump = execFileSync(`${bin}/pg_dump`, ["-Fc", "-d", as("kyber_restorer", "ex_own_a")]);
    // `--no-comments` leaves out COMMENT ON EXTENSION, which only an extension's owner may run, as for any extension.
    const restore = spawnSync(`${bin}/pg_restore`, ["--no-owner", "--no-comments", "-d", as("kyber_restorer", "ex_own_b")], { input: dump });
    assert.equal(restore.status, 0, restore.stderr.toString());
    const b = client(as("kyber_restorer", "ex_own_b"), { max: 1 });
    assert.equal(await expiry(b, "t"), "ends");
    assert.deepEqual(await b.query("select kyber.loss_window('w')::text as w"), [{ w: "00:00:01" }]);
    assert.deepEqual(await b.query("select r.connection_id::text as id from r join kyber.connections c on c.id = r.connection_id"), [{ id }]);
    assert.deepEqual(await b.query("select kyber.renew_proxy($1) as renewed", [token]), [{ renewed: true }], "its proxy, by the token it had");
    // Its sweeper came with the commit that restored it.
    await b.query("update t set ends = now() - interval '1 second' where id = 1");
    await until("swept in the restored database", 3000, async () => (await count(b, "t")) === 1);

    // A restore's INSERT and no more: a table's row is its owner's to write, and a proxy's or a connection's the database owner's.
    await b.query("create table u (ends timestamptz)");
    await b.query("grant all on u to kyber_stranger");
    assert.match(await refusal(b, "insert into kyber.loss_windows values ('u', '1 hour')"), /loss_windows_loss_window_check/, "a window kyber.loss_window would refuse");
    await b.end();
    // From Postgres 15 a host can let a role set session_replication_role, under which only triggers enabled ALWAYS fire.
    const replica = Number((await admin.query<{ v: string }>("select current_setting('server_version_num') as v"))[0]!.v) >= 150000;
    if (replica) await admin.query("grant set on parameter session_replication_role to kyber_stranger");
    const stranger = client(as("kyber_stranger", "ex_own_b"), { max: 1 });
    if (replica) await stranger.query("set session_replication_role = replica");
    assert.match(await refusal(stranger, "insert into kyber.expirations values ('u', 'ends')"), /must be owner of table u/);
    assert.match(await refusal(stranger, "insert into kyber.expirations values ('4000000000', 'ends')"), /must be owner of table 4000000000/, "an OID a table made later could take");
    assert.match(await refusal(stranger, "insert into kyber.loss_windows values ('u', '1 second')"), /must be owner of table u/);
    assert.match(await refusal(stranger, "insert into kyber.proxies (token_hash, lapse, expires_at) values ('\\x00', '1 hour', now() + interval '1 hour')"), /must be owner of database ex_own_b/);
    await stranger.end();
    if (replica) await admin.query("revoke set on parameter session_replication_role from kyber_stranger");
    for (const d of ["ex_own_a", "ex_own_b"]) await admin.query(`drop database ${d} with (force)`);
    for (const r of ["kyber_restorer", "kyber_stranger"]) await admin.query(`drop role ${r}`);
  });

  test("a proxy lapses unless renewed, and takes its connections and every row that references them", async () => {
    await admin.query("create table ex_presence (connection_id uuid not null default kyber.connection_id() references kyber.connections (id) on delete cascade, who text)");
    const [{ token: proxy }] = (await admin.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
    assert.match(proxy, /^[0-9a-f]{64}$/);
    assert.deepEqual(await admin.query("select count(*)::int as n from kyber.proxies where token_hash = sha256(convert_to($1, 'UTF8'))", [proxy]), [{ n: 1 }], "only its hash is kept");
    const [alice] = (await admin.query<{ id: string; token: string }>("select id::text, token from kyber.open_connection($1)", [proxy])) as [{ id: string; token: string }];
    const [bob] = (await admin.query<{ id: string; token: string }>("select id::text, token from kyber.open_connection($1)", [proxy])) as [{ id: string; token: string }];
    const as = (who: { token: string }) => client(server.url, { max: 1, connection: { "kyber.connection": who.token } });
    await as(alice).query("insert into ex_presence (who) values ('alice')");
    await as(bob).query("insert into ex_presence (who) values ('bob')");
    assert.deepEqual(await admin.query("select who from ex_presence where connection_id = $1::uuid", [alice.id]), [{ who: "alice" }]);

    const live = await admin.watch<{ who: string }>("select who from ex_presence order by who");
    const reader = new Reader(live);
    assert.deepEqual((await reader.next()).value, [{ who: "alice" }, { who: "bob" }]);
    // A closed connection takes its rows; the proxy's other connections stay.
    assert.deepEqual(await admin.query("select kyber.close_connection($1) as closed", [bob.token]), [{ closed: true }]);
    assert.deepEqual((await reader.next()).value, [{ who: "alice" }]);
    assert.deepEqual(await admin.query("select kyber.close_connection($1) as closed", [bob.token]), [{ closed: false }]);
    // Renewed within its lapse, it stays.
    let renewing = 0;
    for (let i = 0; i < 4; i++) {
      await sleep(400);
      renewing = Date.now();
      assert.deepEqual(await admin.query("select kyber.renew_proxy($1) as renewed", [proxy]), [{ renewed: true }]);
    }
    assert.equal(await count(admin, "ex_presence"), 1);
    // Left alone, it lapses within its lapse and a sweep, counted from before the last renewal's transaction began.
    assert.deepEqual((await reader.next(3000)).value, []);
    const lapsed = Date.now() - renewing;
    assert.ok(lapsed >= 1000, `lapsed ${lapsed} ms after its last renewal`);
    assert.equal(await count(admin, "kyber.connections"), 0);
    assert.equal(await count(admin, "kyber.proxies"), 0);
    // A lapse is final.
    assert.deepEqual(await admin.query("select kyber.renew_proxy($1) as renewed", [proxy]), [{ renewed: false }]);
    assert.match(await refusal(admin, `select * from kyber.open_connection('${proxy}')`), /the proxy token names no open proxy/);
    await live.close();

    // A closed proxy takes its connections and their rows at once.
    const [{ token: second }] = (await admin.query<{ token: string }>("select kyber.open_proxy() as token")) as [{ token: string }];
    const [carol] = (await admin.query<{ id: string; token: string }>("select id::text, token from kyber.open_connection($1)", [second])) as [{ id: string; token: string }];
    await as(carol).query("insert into ex_presence (who) values ('carol')");
    assert.deepEqual(await admin.query("select lapse::text from kyber.proxies"), [{ lapse: "00:00:30" }]);
    assert.deepEqual(await admin.query("select kyber.close_proxy($1) as closed", [second]), [{ closed: true }]);
    assert.equal(await count(admin, "ex_presence"), 0);
    assert.equal(await count(admin, "kyber.connections"), 0);

    for (const lapse of ["0.5 seconds", "2 days", "null"]) assert.match(await refusal(admin, `select kyber.open_proxy(${lapse === "null" ? "null" : `'${lapse}'`})`), /a proxy's lapse is from 1 second to 1 day/, lapse);
  });

  test("a proxy's lapse ends its connections at once, whatever holds their rows, and nothing that began before a close renews the proxy or keeps a connection under it", async () => {
    const proxyOf = async (lapse: string) => ((await admin.query<{ token: string }>("select kyber.open_proxy($1::interval) as token", [lapse])) as [{ token: string }])[0].token;
    const open = async (proxy: string, db: Pick<Postgres, "query"> = admin) =>
      ((await db.query<{ id: string; token: string }>("select id::text, token from kyber.open_connection($1)", [proxy])) as [{ id: string; token: string }])[0];
    const as = (token: string) => client(server.url, { max: 1, connection: { "kyber.connection": token } });
    const ended = async (token: string) => assert.match(await refusal(as(token), "select kyber.connection_id()"), /kyber.connection names no open connection/);

    // A key with no action keeps a lapsed proxy's rows from the sweeper: what ends its connections is its lapse, not their delete.
    const early = client(server.url, { max: 1 });
    await admin.query("create table ex_pinned (c uuid references kyber.connections (id))");
    const pinned = await proxyOf("1 second");
    try {
      const c = await open(pinned);
      await admin.query("insert into ex_pinned values ($1::uuid)", [c.id]);
      assert.deepEqual(await as(c.token).query("select kyber.connection_id()::text as id"), [{ id: c.id }]);
      await early.transaction(async (tx) => {
        await tx.query("select now(), set_config('kyber.connection', $1, true)", [c.token]);
        assert.deepEqual(await tx.query("select kyber.connection_id()::text as id"), [{ id: c.id }]);
        await sleep(1500);
        assert.deepEqual(await admin.query("select id::text from kyber.connections"), [{ id: c.id }], "its row stays");
        await ended(c.token);
        // It has lapsed for a transaction that began before it did too, and a proxy one opens late lapses no sooner for that.
        assert.deepEqual(await tx.query("select kyber.renew_proxy($1) as renewed", [pinned]), [{ renewed: false }]);
        await tx.query("savepoint refused");
        await assert.rejects(tx.query("select * from kyber.open_connection($1)", [pinned]), /the proxy token names no open proxy/);
        await tx.query("rollback to savepoint refused");
        await assert.rejects(tx.query("select kyber.connection_id()"), /kyber.connection names no open connection/);
        await tx.query("rollback to savepoint refused");
        const [{ token }] = (await tx.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
        assert.deepEqual(await tx.query("select kyber.renew_proxy($1) as renewed, kyber.close_proxy($1) as closed", [token]), [{ renewed: true, closed: true }]);
      });
    } finally {
      await admin.query("drop table ex_pinned");
      await admin.query("select kyber.close_proxy($1)", [pinned]);
    }

    // A transaction that began before a close neither renews the proxy nor opens a connection under it.
    const closing = await proxyOf("1 hour");
    await early.transaction(async (tx) => {
      await tx.query("select now()");
      assert.deepEqual(await admin.query("select kyber.close_proxy($1) as closed", [closing]), [{ closed: true }]);
      assert.deepEqual(await tx.query("select kyber.renew_proxy($1) as renewed", [closing]), [{ renewed: false }]);
      await tx.query("savepoint refused");
      await assert.rejects(tx.query("select * from kyber.open_connection($1)", [closing]), /the proxy token names no open proxy/);
      await tx.query("rollback to savepoint refused");
    });

    // A connection opened while a close waits for its proxy, which the close's own snapshot does not show, goes with it.
    const raced = await proxyOf("1 hour");
    let late = { id: "", token: "" };
    let closed: Promise<unknown> = Promise.resolve();
    await early.transaction(async (tx) => {
      late = await open(raced, tx);
      closed = admin.query("select kyber.close_proxy($1) as closed", [raced]);
      await sleep(300);
    });
    assert.deepEqual(await closed, [{ closed: true }]);
    assert.deepEqual(await admin.query("select 1 from kyber.connections where id = $1::uuid", [late.id]), []);
    await ended(late.token);
  });

  test("kyber.connection_id(): null with no token, the connection's id, an error once it has ended, and a policy that holds a session to its own", async () => {
    await admin.query("create table ex_cursors (connection_id uuid default kyber.connection_id() references kyber.connections (id) on delete cascade, x int)");
    await admin.query("create role ex_writer login");
    await admin.query("grant select, insert on ex_cursors to ex_writer");
    await admin.query("alter table ex_cursors enable row level security");
    await admin.query("create policy ex_read on ex_cursors for select using (true)");
    await admin.query("create policy ex_own on ex_cursors for insert with check (connection_id = kyber.connection_id())");
    const [{ token: proxy }] = (await admin.query<{ token: string }>("select kyber.open_proxy() as token")) as [{ token: string }];
    const [mine] = (await admin.query<{ id: string; token: string }>("select id::text, token from kyber.open_connection($1)", [proxy])) as [{ id: string; token: string }];
    const [theirs] = (await admin.query<{ id: string; token: string }>("select id::text, token from kyber.open_connection($1)", [proxy])) as [{ id: string; token: string }];
    const writer = client(server.url.replace("postgres@", "ex_writer@"), { max: 1, connection: { "kyber.connection": mine.token } });

    assert.deepEqual(await admin.query("select kyber.connection_id() as id"), [{ id: null }]);
    assert.deepEqual(await writer.query("select kyber.connection_id()::text as id"), [{ id: mine.id }]);
    await writer.query("insert into ex_cursors (x) values (1)");
    assert.match(await refusal(writer, `insert into ex_cursors values ('${theirs.id}', 2)`), /new row violates row-level security policy/);
    assert.deepEqual(await admin.query("select connection_id::text as id, x from ex_cursors"), [{ id: mine.id, x: 1 }]);
    // Its token, not its id, names a connection, and the token is not stored.
    await writer.query(`set kyber.connection = '${mine.id}'`);
    assert.match(await refusal(writer, "select kyber.connection_id()"), /kyber.connection names no open connection/);
    await writer.query(`set kyber.connection = '${mine.token}'`);
    await admin.query("select kyber.close_connection($1)", [mine.token]);
    assert.equal(await count(admin, "ex_cursors"), 0);
    const message = await refusal(writer, "insert into ex_cursors (x) values (3)");
    assert.match(message, /kyber.connection names no open connection/);
    // Not RESET, which goes back to the token the session started with.
    await writer.query("set kyber.connection = ''");
    assert.match(await refusal(writer, "insert into ex_cursors (x) values (4)"), /new row violates row-level security policy/, "a session with no connection writes none under the policy");
    // A live query cannot read it: the worker reruns it in a session of its own, which would not learn of the connection's end.
    await assert.rejects(writer.watch("select kyber.connection_id() as id"), /a live query cannot call kyber's own functions/);
    await admin.query("select kyber.close_proxy($1)", [proxy]);
  });

  test("sql.openConnection(): one proxy for the client, renewed, closed by its end; rows written as a connection's settings end with it", async () => {
    await admin.query("create table ex_cursor (connection_id uuid not null default kyber.connection_id() references kyber.connections (id) on delete cascade, x int)");
    const sql = postgres(server.url, { max: 2, proxyLapse: 1 });
    const a = await sql.openConnection();
    const b = await sql.openConnection();
    assert.equal(await count(admin, "kyber.proxies"), 1, "one proxy for the client's connections");
    assert.deepEqual(a.settings, { "kyber.connection": a.token });
    await sql.as({ settings: a.settings })`insert into ex_cursor (x) values (1)`;
    await sql.as({ settings: b.settings })`insert into ex_cursor (x) values (2)`;
    const cursors = async () => (await admin.query<{ id: string; x: number }>("select connection_id::text as id, x from ex_cursor order by x")).map((r) => [r.id, r.x]);
    assert.deepEqual(await cursors(), [[a.id, 1], [b.id, 2]]);
    await sleep(2500);
    assert.deepEqual(await cursors(), [[a.id, 1], [b.id, 2]], "renewed past its lapse");
    await a.close();
    assert.equal(await a.ended, "closed");
    assert.deepEqual(await cursors(), [[b.id, 2]]);
    await sql.end();
    assert.equal(await b.ended, "closed");
    assert.equal(await count(admin, "kyber.proxies"), 0);
    assert.deepEqual(await cursors(), []);
    await assert.rejects(sql.openConnection(), /The client has ended/);

    // A proxy that lapsed, as one whose process paused past its lapse would: its connections end, and the next opens under another.
    const paused = postgres(server.url, { max: 1, proxyLapse: 1 });
    const c = await paused.openConnection();
    await admin.query("update kyber.proxies set expires_at = now()");
    assert.equal(await c.ended, "lapsed");
    const d = await paused.openConnection();
    assert.notEqual(d.id, c.id);
    assert.equal(await count(admin, "kyber.proxies"), 1);
    // And one that lapsed between renewals: the connection opens under a new proxy at once.
    const e = await paused.openConnection();
    await admin.query("delete from kyber.proxies");
    const f = await paused.openConnection();
    assert.equal(await d.ended, "lapsed");
    assert.equal(await e.ended, "lapsed");
    await paused.as({ settings: f.settings })`insert into ex_cursor (x) values (3)`;
    assert.deepEqual(await cursors(), [[f.id, 3]]);
    await paused.end();
    assert.throws(() => postgres(server.url, { proxyLapse: 0 }), /proxyLapse is a number of seconds, from 1 to 86,400/);
  });

  test("a sweeper for each database with work, which ends once there is none", async () => {
    const one = await database("ex_db_one");
    const two = await database("ex_db_two");
    assert.deepEqual((await sweepers()).filter((d) => d.startsWith("ex_db")), [], "an install alone asks for none");
    await one.query("create table t (ends timestamptz)");
    await one.query("create index on t (ends)");
    await one.query("select kyber.expiry('t', 'ends')");
    const [{ token }] = (await two.query<{ token: string }>("select kyber.open_proxy() as token")) as [{ token: string }];
    await until("a sweeper in each", 5000, async () => (await sweepers()).filter((d) => d.startsWith("ex_db")).join() === "ex_db_one,ex_db_two");
    await one.query("select kyber.expiry('t', null)");
    await two.query("select kyber.close_proxy($1)", [token]);
    await until("both ended", 5000, async () => (await sweepers()).filter((d) => d.startsWith("ex_db")).length === 0);
    assert.deepEqual(await sweeper(one), { sweeper: null, swept: 0 });
  });

  test("DROP DATABASE, CREATE DATABASE … TEMPLATE and ALTER DATABASE … RENAME with a sweeper running: it steps aside, and comes back", async () => {
    const tpl = await database("ex_tpl");
    await tpl.query("create table t (id int, ends timestamptz)");
    await tpl.query("create index on t (ends)");
    await tpl.query("select kyber.expiry('t', 'ends')");
    await tpl.query("insert into t values (1, now() + interval '1 hour'), (2, now() + interval '1 hour'), (3, now() + interval '1 hour')");
    await until("its sweeper", 5000, async () => (await sweepers()).includes("ex_tpl"));
    await tpl.end();
    await admin.query("drop database if exists ex_copy with (force)");
    await admin.query("create database ex_copy template ex_tpl");
    await until("its sweeper back", 5000, async () => (await sweepers()).includes("ex_tpl"));
    // The copy's sweeper came with the statement that made it: no commit of the copy's asked for one.
    await until("the copy's sweeper", 5000, async () => (await sweepers()).includes("ex_copy"));
    const copy = client(at("ex_copy"), { max: 1 });
    await copy.query("update t set ends = now() - interval '1 second' where id = 2");
    await until("swept in the copy", 5000, async () => (await count(copy, "t")) === 2);
    await copy.end();

    await admin.query("alter database ex_tpl rename to ex_renamed");
    await until("its sweeper back under the new name", 5000, async () => (await sweepers()).includes("ex_renamed"));
    const renamed = client(at("ex_renamed"), { max: 1 });
    await renamed.query("update t set ends = now() - interval '1 second' where id = 3");
    await until("swept after the rename", 5000, async () => (await count(renamed, "t")) === 2);
    await renamed.end();

    await admin.query("drop database ex_renamed");
    await admin.query("drop database ex_copy");
    await until("no sweeper left for them", 5000, async () => (await sweepers()).filter((d) => d.startsWith("ex_")).length === 0);
    await sleep(1500);
    assert.doesNotMatch(readFileSync(server.log, "utf8"), /database \d+ does not exist/, "no sweeper started for a database that was dropped");
  });

  test("ALTER DATABASE … RENAME in a transaction block: its sweeper comes back under the new name once the block commits, and under the old one if it rolls back", async () => {
    const db = await database("ex_block");
    await db.query("create table t (id int, ends timestamptz)");
    await db.query("create index on t (ends)");
    await db.query("select kyber.expiry('t', 'ends')");
    await db.query("insert into t values (1, now() + interval '1 hour'), (2, now() + interval '1 hour')");
    await until("its sweeper", 5000, async () => (await sweepers()).includes("ex_block"));
    await db.end();
    const one = client(server.url, { max: 1 });
    // A sweeper asked for before the commit reads the old name: Postgres 14 then finds no database by that name once it has the lock, and ends.
    await one.transaction(async (tx) => {
      await tx.query("alter database ex_block rename to ex_block_renamed");
      await tx.query("select pg_sleep(2)");
    });
    await until("its sweeper back under the new name", 5000, async () => (await sweepers()).includes("ex_block_renamed"));
    const renamed = client(at("ex_block_renamed"), { max: 1 });
    await renamed.query("update t set ends = now() - interval '1 second' where id = 1");
    await until("swept after the rename", 5000, async () => (await count(renamed, "t")) === 1);
    await renamed.end();

    await one
      .transaction(async (tx) => {
        await tx.query("alter database ex_block_renamed rename to ex_block_undone");
        await tx.query("select pg_sleep(1)");
        throw new Error("rolled back");
      })
      .catch(() => {});
    await until("its sweeper back under the name it kept", 5000, async () => (await sweepers()).includes("ex_block_renamed"));
    await one.end();
    await admin.query("drop database ex_block_renamed");
    await until("no sweeper left for it", 5000, async () => !(await sweepers()).includes("ex_block_renamed"));
  });

  test("a table another session locks is passed over at each sweep, not waited on, and goes once free; the others are swept meanwhile", async () => {
    await admin.query("create table ex_locked (ends timestamptz)");
    await admin.query("create table ex_free (ends timestamptz)");
    for (const t of ["ex_locked", "ex_free"]) {
      await admin.query(`create index on ${t} (ends)`);
      await admin.query(`select kyber.expiry('${t}', 'ends')`);
    }
    await admin.query("insert into ex_locked values (now() + interval '300 ms')");
    const holder = client(server.url, { max: 1 });
    await holder.transaction(async (tx) => {
      await tx.query("lock table ex_locked in access exclusive mode");
      await sleep(400);
      // Waited on for the lock timeout, as before, the locked table held each sweep up by a second.
      for (let i = 0; i < 10; i++) {
        await admin.query("insert into ex_free values (now() - interval '1 second')");
        await until("the free table swept", 800, async () => (await count(admin, "ex_free")) === 0);
      }
      assert.deepEqual(await admin.query("select 1 from pg_locks l join pg_stat_activity a using (pid) where a.backend_type = 'kyber sweeper' and not l.granted"), [], "the sweeper waits for no lock");
    });
    await until("the locked table swept once free", 5000, async () => (await count(admin, "ex_locked")) === 0);
    assert.match(readFileSync(server.log, "utf8"), /kyber's sweeper could not delete the expired rows of public.ex_locked: another session holds or waits for a lock on it/);
    for (const t of ["ex_locked", "ex_free"]) await admin.query(`select kyber.expiry('${t}', null)`);
  });

  test("a row another session holds locked stays until it is free, its own or one its delete cascades to, and the rest go", async () => {
    await admin.query("create table ex_row_locked (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_row_locked (ends)");
    await admin.query("select kyber.expiry('ex_row_locked', 'ends')");
    await admin.query("insert into ex_row_locked select g, now() + interval '1500 ms' from generate_series(1, 10) g");
    const holder = client(server.url, { max: 1 });
    await holder.transaction(async (tx) => {
      await tx.query("select id from ex_row_locked where id = 3 for update");
      await until("every row but the locked one", 5000, async () => (await count(admin, "ex_row_locked")) === 1);
      assert.deepEqual(await admin.query("select id from ex_row_locked"), [{ id: 3 }]);
    });
    await until("the locked row once free", 5000, async () => (await count(admin, "ex_row_locked")) === 0);
    await admin.query("select kyber.expiry('ex_row_locked', null)");

    // A proxy whose connection a locked row references, with a cascade: it stays, and every other lapses.
    await admin.query("create table ex_row_locked_conn (connection_id uuid references kyber.connections (id) on delete cascade)");
    const [{ token: kept }] = (await admin.query<{ token: string }>("select kyber.open_proxy('2 seconds') as token")) as [{ token: string }];
    const [{ token: lapsing }] = (await admin.query<{ token: string }>("select kyber.open_proxy('2 seconds') as token")) as [{ token: string }];
    await admin.query("insert into ex_row_locked_conn select id from kyber.open_connection($1)", [kept]);
    await admin.query("select * from kyber.open_connection($1)", [lapsing]);
    await holder.transaction(async (tx) => {
      await tx.query("select * from ex_row_locked_conn for update");
      await until("the other proxy lapsed", 8000, async () => (await count(admin, "kyber.proxies")) === 1);
    });
    await until("the kept proxy once free", 5000, async () => (await count(admin, "kyber.proxies")) === 0);
    assert.equal(await count(admin, "ex_row_locked_conn"), 0, "its row went with it");
    await admin.query("drop table ex_row_locked_conn");
  });

  /** The bytes the sweeper's TopMemoryContext holds itself, from its memory contexts written to the server's log: the least of eight readings, since one taken within a sweep counts what its transaction holds until it ends. */
  const sweeperTopMemory = async () => {
    const [{ pid }] = (await admin.query<{ pid: number }>("select pid from pg_stat_activity where backend_type = 'kyber sweeper' and datname = current_database()")) as [{ pid: number }];
    const start = readFileSync(server.log, "utf8").length;
    let used: number[] = [];
    await until("the sweeper's memory contexts logged eight times", 20_000, async () => {
      // Postgres passes over a request that comes while it answers one.
      await admin.query("select pg_log_backend_memory_contexts($1)", [pid]);
      // Its level is 0 before Postgres 18, and 1 from it.
      const top = new RegExp(`\\[${pid}\\][^\\n]*level: [01]; TopMemoryContext: [^\\n]*?(\\d+) used`, "g");
      used = [...readFileSync(server.log, "utf8").slice(start).matchAll(top)].map((m) => Number(m[1]));
      return used.length >= 8;
    });
    return Math.min(...used);
  };

  test("a table that stays locked, and a row that does, cost the sweeper no memory, sweep after sweep", async () => {
    for (const t of ["ex_long_locked", "ex_long_row"]) {
      await admin.query(`create table ${t} (ends timestamptz)`);
      await admin.query(`create index on ${t} (ends)`);
      await admin.query(`select kyber.expiry('${t}', 'ends')`);
    }
    // Ended whatever happens: a table left expiring keeps this database's sweeper, which the test of one slot needs free.
    try {
      const holder = client(server.url, { max: 1 });
      const locked = async (ms: number) => {
        // Due once it is locked.
        await admin.query("insert into ex_long_row values (now() + interval '300 ms')");
        await holder.transaction(async (tx) => {
          await tx.query("lock table ex_long_locked in access exclusive mode");
          await tx.query("select * from ex_long_row for update");
          await sleep(ms);
        });
      };
      // The first sweeps' allocations are kept for the next ones.
      await locked(2500);
      const before = await sweeperTopMemory();
      // Some hundred sweeps, each passing the table over, and a delete of the row that meets its lock.
      await locked(5000);
      assert.equal(await sweeperTopMemory(), before, "the sweeper's TopMemoryContext held more after the table and the row were passed over again and again");
    } finally {
      for (const t of ["ex_long_locked", "ex_long_row"]) await admin.query(`select kyber.expiry('${t}', null)`);
    }
  });

  test("a row a foreign key holds stays, and the rest go: a connection referenced without a cascade holds its proxy alone", async () => {
    await admin.query("create table ex_held (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_held (ends)");
    await admin.query("create table ex_holder (held int references ex_held (id))");
    await admin.query("insert into ex_held select g, now() + interval '1 hour' from generate_series(1, 20) g");
    await admin.query("insert into ex_holder values (3), (7)");
    await admin.query("select kyber.expiry('ex_held', 'ends')");
    await admin.query("update ex_held set ends = now() - interval '1 second'");
    await until("every row but the two held", 5000, async () => (await count(admin, "ex_held")) === 2);
    assert.deepEqual(await admin.query("select id from ex_held order by id"), [{ id: 3 }, { id: 7 }]);
    await until("the refusal logged", 5000, async () => /kyber's sweeper could not delete the expired rows of public.ex_held: update or delete on table "ex_held" violates foreign key constraint/.test(readFileSync(server.log, "utf8")));
    await admin.query("delete from ex_holder");
    await until("the held rows once free", heldWait, async () => (await count(admin, "ex_held")) === 0);
    await admin.query("select kyber.expiry('ex_held', null)");

    // A table that references kyber.connections with no ON DELETE: the one proxy above its row stays, every other lapses.
    await admin.query("create table ex_stuck (connection_id uuid references kyber.connections (id))");
    const [{ token: stuck }] = (await admin.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
    const [{ token: free }] = (await admin.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
    await admin.query("insert into ex_stuck select id from kyber.open_connection($1)", [stuck]);
    await admin.query("select * from kyber.open_connection($1)", [free]);
    await until("the free proxy lapsed", 5000, async () => (await count(admin, "kyber.proxies")) === 1);
    assert.deepEqual(await admin.query("select kyber.renew_proxy($1) as renewed", [stuck]), [{ renewed: false }], "lapsed, though its row stays");
    await admin.query("drop table ex_stuck");
    await until("the stuck proxy once free", heldWait, async () => (await count(admin, "kyber.proxies")) === 0);
  });

  test("rows that refused wait out of the delete until each is due, so they cost a few transaction IDs, and the rest go together", async () => {
    await admin.query("create table ex_waiting (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_waiting (ends)");
    await admin.query("create table ex_waiting_holder (held int references ex_waiting (id))");
    await admin.query("create index on ex_waiting_holder (held)");
    await admin.query("insert into ex_waiting select g, now() + interval '1 hour' from generate_series(1, 20000) g");
    await admin.query("insert into ex_waiting_holder select g from generate_series(20, 20000, 20) g");
    await admin.query("select kyber.expiry('ex_waiting', 'ends')");
    try {
      await admin.query("update ex_waiting set ends = now() - interval '1 second'");
      await until("every row but the thousand held", 60000, async () => (await count(admin, "ex_waiting")) === 1000);
      // An xid for each held row each time it is tried again; tried at each sweep, as before, they took about 100,000 in 5 s here.
      const xids = async () => Number((await admin.query<{ x: string }>("select pg_snapshot_xmax(pg_current_snapshot())::text as x"))[0]!.x);
      const before = await xids();
      await sleep(5000);
      const spent = (await xids()) - before;
      assert.ok(spent < 5000, `the held rows took ${spent} transaction IDs in 5 s`);
      assert.equal(await count(admin, "ex_waiting"), 1000, "every held row stays");
      await admin.query("delete from ex_waiting_holder");
      await until("the held rows once free", heldWait, async () => (await count(admin, "ex_waiting")) === 0);
    } finally {
      await admin.query("select kyber.expiry('ex_waiting', null)");
    }
  });

  /**
   * A table whose rows the sweeper deletes one at a time: `free` rows nothing holds, and 1,000 newer
   * ones, a full sweep's worth, each held by a foreign key with no ON DELETE. `ends` gives each
   * group's time, or one time for both. `parted` puts the groups in partitions of their own, the free
   * rows behind 3,000 that do not expire, at places past every held row's; `deferred` makes the
   * foreign key DEFERRABLE INITIALLY DEFERRED.
   */
  const heldPage = async (table: string, ends: { free: string; held: string }, { parted = false, deferred = false } = {}) => {
    if (parted) {
      await admin.query(`create table ${table} (id int primary key, ends timestamptz not null) partition by range (id)`);
      await admin.query(`create table ${table}_free partition of ${table} for values from (minvalue) to (100)`);
      await admin.query(`create table ${table}_held partition of ${table} for values from (100) to (10000)`);
      await admin.query(`insert into ${table} select g, now() + interval '1 hour' from generate_series(-3000, -1) g`);
    } else await admin.query(`create table ${table} (id int primary key, ends timestamptz not null)`);
    await admin.query(`create index on ${table} (ends)`);
    await admin.query(`create table ${table}_holder (held int references ${table} (id)${deferred ? " deferrable initially deferred" : ""})`);
    await admin.query(`insert into ${table} select g, now() + interval '1 hour' from generate_series(1, 10) g`);
    await admin.query(`insert into ${table} select g, now() + interval '1 hour' from generate_series(101, 1100) g`);
    await admin.query(`insert into ${table}_holder select g from generate_series(101, 1100) g`);
    await admin.query(`select kyber.expiry('${table}', 'ends')`);
    await admin.query(`update ${table} set ends = case when id < 100 then ${ends.free} else ${ends.held} end where id > 0`);
  };
  const rows = async (table: string, where: string) => Number((await admin.query<{ n: string }>(`select count(*)::text as n from ${table} where ${where}`))[0]!.n);
  const free = (table: string) => rows(table, "id between 1 and 99");
  const held = (table: string) => rows(table, "id >= 100");

  test("a full sweep's worth of held rows does not hide the older rows behind it, nor the ones that expire after", async () => {
    await admin.query("create table ex_progress (ends timestamptz)");
    await admin.query("create index on ex_progress (ends)");
    await admin.query("select kyber.expiry('ex_progress', 'ends')");
    await heldPage("ex_page", { free: "now() - interval '2 hours'", held: "now() - interval '1 hour'" });
    // Another table is swept meanwhile.
    await admin.query("insert into ex_progress select now() - interval '1 second' from generate_series(1, 5)");
    await until("the other table swept", 5000, async () => (await count(admin, "ex_progress")) === 0);
    await until("the ten older rows nothing holds", 5000, async () => (await free("ex_page")) === 0);
    assert.equal(await held("ex_page"), 1000, "every held row stays");

    // Rows that expire after the pass began, older and newer than the held ones, go too.
    await admin.query("insert into ex_page select g, now() - interval '3 hours' from generate_series(11, 15) g");
    await admin.query("insert into ex_page select g, now() - interval '1 second' from generate_series(16, 20) g");
    await until("the rows that expired since", 5000, async () => (await free("ex_page")) === 0);
    assert.equal(await held("ex_page"), 1000);

    await admin.query("delete from ex_page_holder");
    await until("the held rows once free", heldWait, async () => (await count(admin, "ex_page")) === 0);
    for (const t of ["ex_page", "ex_progress"]) await admin.query(`select kyber.expiry('${t}', null)`);
  });

  test("rows that expire at the same time as a full sweep's worth of held rows go, in one table and across partitions", async () => {
    await heldPage("ex_tied", { free: "timestamptz '2000-01-01'", held: "timestamptz '2000-01-01'" });
    await until("the rows nothing holds, at the held rows' time", 5000, async () => (await free("ex_tied")) === 0);
    assert.equal(await held("ex_tied"), 1000);

    // Partitions number their rows' places alike, so a place is told apart by its partition.
    await heldPage("ex_tied_parted", { free: "timestamptz '2000-01-01'", held: "timestamptz '2000-01-01'" }, { parted: true });
    await until("the partition's rows nothing holds", 5000, async () => (await free("ex_tied_parted")) === 0);
    assert.equal(await held("ex_tied_parted"), 1000);
    for (const t of ["ex_tied", "ex_tied_parted"]) await admin.query(`select kyber.expiry('${t}', null)`);
  });

  test("a deferred foreign key, or a deferred constraint trigger that raises, holds its own rows alone", async () => {
    // Postgres queues no deferred trigger in the owner's security-restricted operation: the sweeper checks each delete's at once.
    await heldPage("ex_deferred", { free: "now() - interval '2 hours'", held: "now() - interval '1 hour'" }, { deferred: true });
    await until("the ten older rows nothing holds", 5000, async () => (await free("ex_deferred")) === 0);
    assert.equal(await held("ex_deferred"), 1000, "every held row stays");
    await until("the refusal logged", 5000, async () => /kyber's sweeper could not delete the expired rows of public.ex_deferred: update or delete on table "ex_deferred" violates foreign key constraint/.test(readFileSync(server.log, "utf8")));
    await admin.query("delete from ex_deferred_holder");
    await until("the held rows once free", heldWait, async () => (await count(admin, "ex_deferred")) === 0);
    await admin.query("select kyber.expiry('ex_deferred', null)");

    await admin.query("create table ex_vetoed (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_vetoed (ends)");
    await admin.query("create function ex_veto() returns trigger language plpgsql as $$ begin if old.id = 3 then raise exception 'row 3 stays'; end if; return null; end $$");
    await admin.query("create constraint trigger ex_veto after delete on ex_vetoed deferrable initially deferred for each row execute function ex_veto()");
    await admin.query("insert into ex_vetoed select g, now() + interval '1 hour' from generate_series(1, 10) g");
    await admin.query("select kyber.expiry('ex_vetoed', 'ends')");
    await admin.query("update ex_vetoed set ends = now() - interval '1 second'");
    await until("every row but the one the trigger holds", 5000, async () => (await count(admin, "ex_vetoed")) === 1);
    assert.deepEqual(await admin.query("select id from ex_vetoed"), [{ id: 3 }]);
    await admin.query("drop trigger ex_veto on ex_vetoed");
    await until("the held row once free", heldWait, async () => (await count(admin, "ex_vetoed")) === 0);
    await admin.query("select kyber.expiry('ex_vetoed', null)");
  });

  test("a trigger that fails an assertion, raises a code of its own or divides by zero holds its own row alone, a proxy's too", async () => {
    await admin.query("create table ex_failing (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_failing (ends)");
    await admin.query(`create function ex_fail() returns trigger language plpgsql as $$ begin
      assert old.id <> 3, 'row 3 stays';
      if old.id = 5 then raise sqlstate 'KB001' using message = 'row 5 stays'; end if;
      perform 1 / (old.id - 7);
      return old;
    end $$`);
    await admin.query("create trigger ex_fail before delete on ex_failing for each row execute function ex_fail()");
    await admin.query("insert into ex_failing select g, now() + interval '1 hour' from generate_series(1, 10) g");
    await admin.query("select kyber.expiry('ex_failing', 'ends')");
    await admin.query("update ex_failing set ends = now() - interval '1 second'");
    await until("every row but the three the trigger holds", 5000, async () => (await count(admin, "ex_failing")) === 3);
    assert.deepEqual(await admin.query("select id from ex_failing order by id"), [{ id: 3 }, { id: 5 }, { id: 7 }]);
    await admin.query("drop trigger ex_fail on ex_failing");
    await until("the held rows once free", heldWait, async () => (await count(admin, "ex_failing")) === 0);
    await admin.query("select kyber.expiry('ex_failing', null)");

    // A row that cascades from a connection, whose trigger fails: its proxy stays, and every other lapses.
    await admin.query("create table ex_audited (connection_id uuid references kyber.connections (id) on delete cascade, kept bool)");
    await admin.query("create function ex_audit() returns trigger language plpgsql as $$ begin assert not old.kept; return old; end $$");
    await admin.query("create trigger ex_audit before delete on ex_audited for each row execute function ex_audit()");
    const [{ token: kept }] = (await admin.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
    const [{ token: lapsing }] = (await admin.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
    await admin.query("insert into ex_audited select id, true from kyber.open_connection($1)", [kept]);
    await admin.query("insert into ex_audited select id, false from kyber.open_connection($1)", [lapsing]);
    await until("the other proxy lapsed", 5000, async () => (await count(admin, "kyber.proxies")) === 1);
    assert.deepEqual(await admin.query("select kept from ex_audited"), [{ kept: true }]);
    await admin.query("drop table ex_audited");
    await until("the kept proxy once free", heldWait, async () => (await count(admin, "kyber.proxies")) === 0);
  });

  // A role that can declare expiry on a table of its own, and one whose rows share the database's one sweeper with it.
  const roles = async (db: Postgres = admin, dbname = "postgres") => {
    for (const r of ["ex_attacker", "ex_victim"]) await admin.query(`do $$ begin create role ${r} login; exception when duplicate_object then null; end $$`);
    await db.query("grant create on schema public to ex_attacker, ex_victim");
    const as = (role: string) => client(at(dbname).replace("postgres@", `${role}@`), { max: 1 });
    return { attacker: as("ex_attacker"), victim: as("ex_victim") };
  };
  /** A role's table that expires: its BEFORE DELETE trigger sleeps for `seconds` on each row `slow` names, while its switch is on. */
  const sleepy = async (as: Postgres, table: string, slow = "true", seconds = 20) => {
    await as.query(`create table ${table} (id int, ends timestamptz)`);
    await as.query(`create index on ${table} (ends)`);
    await as.query(`create table ${table}_on (on_ boolean)`);
    await as.query(`insert into ${table}_on values (true)`);
    // Its names qualified: the sweeper runs it under pg_catalog's search_path.
    await as.query(`create function ${table}_sleep() returns trigger language plpgsql as $$ begin if ${slow} and exists (select from public.${table}_on) then perform pg_sleep(${seconds}); end if; return old; end $$`);
    await as.query(`create trigger ${table}_sleep before delete on ${table} for each row execute function ${table}_sleep()`);
    await as.query(`select kyber.expiry('${table}', 'ends')`);
  };
  /** A role's table that expires, whose trigger never returns and catches every cancel, as plpgsql can by name. */
  const stubborn = async (as: Postgres, table: string) => {
    await as.query(`create table ${table} (id int, ends timestamptz)`);
    await as.query(`create index on ${table} (ends)`);
    await as.query(`create function ${table}_hold() returns trigger language plpgsql as $$ begin loop begin perform pg_sleep(1000); exception when query_canceled then null; end; end loop; end $$`);
    await as.query(`create trigger ${table}_hold before delete on ${table} for each row execute function ${table}_hold()`);
    await as.query(`select kyber.expiry('${table}', 'ends')`);
  };
  /** The process of `type` in a database while it runs a role's code that sleeps: its pid, or 0. */
  const asleep = async (dbname: string, type: "kyber sweeper" | "kyber delete") =>
    (await admin.query<{ pid: number }>("select pid from pg_stat_activity where backend_type = $2 and datname = $1 and wait_event = 'PgSleep'", [dbname, type]))[0]?.pid ?? 0;
  const sleeping = async (dbname: string, type: "kyber sweeper" | "kyber delete" = "kyber sweeper") => {
    let pid = 0;
    await until(`${dbname}'s ${type} in a role's sleep`, 12_000, async () => (pid = await asleep(dbname, type)) !== 0);
    return pid;
  };
  const gone = async (pid: number) => (await admin.query("select 1 from pg_stat_activity where pid = $1", [pid])).length === 0;
  /** Ends a table's expiry, and the process that deletes a slow row of it, whose lock its DROP would wait for. */
  const endExpiry = async (as: Postgres, dbname: string, ...tables: string[]) => {
    for (const t of tables) await as.query(`select kyber.expiry('${t}', null)`);
    await sleep(100);
    await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where backend_type = 'kyber delete' and datname = $1", [dbname]);
  };
  const loggedSince = (since: number, pattern: RegExp) => pattern.test(readFileSync(server.log, "utf8").slice(since));
  /** Opens a proxy that lapses in a second, with a connection a row of the table references: the proxy's token. */
  const lapsingWith = async (db: Postgres, table: string) => {
    const [{ token }] = (await db.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
    await db.query(`insert into ${table} select id from kyber.open_connection($1)`, [token]);
    return token;
  };
  const lapsed = async (db: Postgres, token: string) => (await db.query("select 1 from kyber.proxies where token_hash = sha256(convert_to($1, 'UTF8'))", [token])).length === 0;

  test("a role's trigger that sleeps holds up no other table's rows or lapsed proxy past its own turn", async () => {
    const { attacker, victim } = await roles();
    await sleepy(attacker, "ex_sleepy");
    await victim.query("create table ex_victims (id int, ends timestamptz)");
    await victim.query("create index on ex_victims (ends)");
    await victim.query("select kyber.expiry('ex_victims', 'ends')");
    await admin.query("create table ex_victim_presence (c uuid references kyber.connections (id) on delete cascade)");
    try {
      await attacker.query("insert into ex_sleepy values (1, now())");
      await sleeping("postgres");
      // Each due now, or in a second, behind a delete that would sleep for 20 s.
      await victim.query("insert into ex_victims values (1, now())");
      const lapsing = await lapsingWith(admin, "ex_victim_presence");
      await until("the other role's row", 2500, async () => (await count(admin, "ex_victims")) === 0);
      await until("the lapsed proxy, and its connection's row", 4000, async () => (await lapsed(admin, lapsing)) && (await count(admin, "ex_victim_presence")) === 0);
      assert.equal(await count(admin, "ex_sleepy"), 1, "the row that sleeps stays");
      await until("the slow delete logged", 5000, async () =>
        /kyber's sweeper could not delete the expired rows of public\.ex_sleepy: a statement on it took longer than the sweeper gives one, 1000 ms at most/.test(readFileSync(server.log, "utf8")));
    } finally {
      await endExpiry(attacker, "postgres", "ex_sleepy");
      await attacker.query("drop table ex_sleepy, ex_sleepy_on");
      await victim.query("drop table ex_victims");
      await admin.query("drop table ex_victim_presence");
    }
  });

  test("a row whose delete takes seconds goes in a process of its own: its table's other rows go at once, and other owners' slow rows in turn", async () => {
    const { attacker, victim } = await roles();
    await sleepy(attacker, "ex_sleepy_one", "old.id = 3", 4);
    await sleepy(victim, "ex_sleepy_two", "true", 2);
    try {
      await attacker.query("insert into ex_sleepy_one select g, now() + interval '200 ms' from generate_series(1, 10) g");
      await until("every row but the one that sleeps", 5000, async () => (await count(admin, "ex_sleepy_one")) === 1);
      assert.deepEqual(await admin.query("select id from ex_sleepy_one"), [{ id: 3 }]);
      await sleeping("postgres", "kyber delete");
      // Behind the other owner's, in the one process a database has for them.
      await victim.query("insert into ex_sleepy_two values (1, now())");
      await attacker.query("insert into ex_sleepy_one values (11, now())");
      await until("a row that expired meanwhile", 2500, async () => (await rows("ex_sleepy_one", "id = 11")) === 0);
      assert.equal(await count(admin, "ex_sleepy_one"), 1, "the slow one is still being deleted");
      await until("the row that takes four seconds", 12_000, async () => (await count(admin, "ex_sleepy_one")) === 0);
      await until("the other owner's, which takes two", 15_000, async () => (await count(admin, "ex_sleepy_two")) === 0);
      await until("no process left for either", 3000, async () => (await admin.query("select 1 from pg_stat_activity where backend_type = 'kyber delete'")).length === 0);
    } finally {
      await endExpiry(attacker, "postgres", "ex_sleepy_one");
      await endExpiry(victim, "postgres", "ex_sleepy_two");
      await attacker.query("drop table ex_sleepy_one, ex_sleepy_one_on");
      await victim.query("drop table ex_sleepy_two, ex_sleepy_two_on");
    }
  });

  test("a backlog of a million rows that expired at one instant goes in seconds, past one that is locked and one that is slow, and another role's rows go meanwhile", { timeout: 120_000 }, async (t) => {
    const { attacker, victim } = await roles();
    await attacker.query("create table ex_backlog (id int, ends timestamptz)");
    await attacker.query("insert into ex_backlog select g, now() from generate_series(1, 1000000) g");
    await attacker.query("create index on ex_backlog (ends)");
    await attacker.query("create function ex_backlog_sleep() returns trigger language plpgsql as $$ begin perform pg_sleep(1.5); return old; end $$");
    await attacker.query("create trigger ex_backlog_sleep before delete on ex_backlog for each row when (old.id = 500000) execute function ex_backlog_sleep()");
    await victim.query("create table ex_backlog_other (id int, ends timestamptz)");
    await victim.query("create index on ex_backlog_other (ends)");
    await victim.query("select kyber.expiry('ex_backlog_other', 'ends')");
    const holder = client(server.url, { max: 1 });
    try {
      const began = Date.now();
      await holder.transaction(async (tx) => {
        await tx.query("select from ex_backlog where id = 1 for update");
        await attacker.query("select kyber.expiry('ex_backlog', 'ends', delete_expired => true)");
        for (let i = 0; i < 3; i++) {
          await victim.query("insert into ex_backlog_other values (1, now())");
          await until("the other role's row", 3000, async () => (await count(victim, "ex_backlog_other")) === 0);
        }
        // Read and sorted a thousand at a time, as many took a minute; by one delete that had to end within its turn, they never went.
        await until("every row but the locked one", 40_000, async () => (await count(admin, "ex_backlog")) === 1);
        t.diagnostic(`the backlog went in ${Date.now() - began} ms`);
        assert.deepEqual(await admin.query("select id from ex_backlog"), [{ id: 1 }]);
      });
      await until("the locked row once free", heldWait, async () => (await count(admin, "ex_backlog")) === 0);
    } finally {
      await endExpiry(attacker, "postgres", "ex_backlog");
      await attacker.query("drop table ex_backlog");
      await victim.query("drop table ex_backlog_other");
    }
  });

  test("a slow row whose delete fails waits ten times as long as it took before the next, so that its transactions are open for little of the time", async () => {
    const { attacker } = await roles();
    await attacker.query("create sequence ex_tries");
    await attacker.query("create table ex_never (id int, ends timestamptz)");
    await attacker.query("create index on ex_never (ends)");
    // A sequence keeps its advance through the rollback, so it counts the tries.
    await attacker.query("create function ex_never() returns trigger language plpgsql as $$ begin perform nextval('public.ex_tries'); perform pg_sleep(1.3); raise exception 'never'; end $$");
    await attacker.query("create trigger ex_never before delete on ex_never for each row execute function ex_never()");
    await attacker.query("select kyber.expiry('ex_never', 'ends')");
    const since = readFileSync(server.log, "utf8").length;
    const tries = async () => Number((await admin.query<{ n: string }>("select last_value::text as n from ex_tries"))[0]!.n);
    try {
      await attacker.query("insert into ex_never values (1, now())");
      await until("its process's failure logged", 10_000, async () => loggedSince(since, /kyber could not delete an expired row of public\.ex_never: never/));
      const after = await tries();
      await sleep(8000);
      assert.equal(await tries(), after, "none within 13 s of one that took 1.3 s");
      assert.equal(await count(admin, "ex_never"), 1);
    } finally {
      await endExpiry(attacker, "postgres", "ex_never");
      await attacker.query("drop table ex_never");
      await attacker.query("drop sequence ex_tries");
    }
  });

  test("a lapsed proxy whose cascade takes seconds goes whole, as a crashed app server's would, and other tables' rows go meanwhile; a SIGTERM ends the sweeper, or the process, in one that catches every cancel", async () => {
    const db = await database("ex_crashed");
    /** A lapsed proxy whose cascade takes no notice of a cancel: the pid of the sweeper in it. */
    const deafened = async () => {
      await db.query("create table ex_deaf (c uuid references kyber.connections (id) on delete cascade)");
      await db.query("create function ex_deaf() returns trigger language plpgsql as $$ begin loop begin perform pg_sleep(1000); exception when query_canceled then null; end; end loop; end $$");
      await db.query("create trigger ex_deaf before delete on ex_deaf for each row execute function ex_deaf()");
      const [{ token }] = (await db.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
      await db.query("insert into ex_deaf select id from kyber.open_connection($1)", [token]);
      return await sleeping("ex_crashed");
    };
    try {
      await db.query("create table ex_crowd (c uuid references kyber.connections (id) on delete cascade)");
      await db.query("create function ex_crowd() returns trigger language plpgsql as $$ begin perform pg_sleep(0.1); return old; end $$");
      await db.query("create trigger ex_crowd before delete on ex_crowd for each row execute function ex_crowd()");
      await db.query("create table ex_after (id int, ends timestamptz)");
      await db.query("create index on ex_after (ends)");
      await db.query("select kyber.expiry('ex_after', 'ends')");
      const [{ token }] = (await db.query<{ token: string }>("select kyber.open_proxy('2 seconds') as token")) as [{ token: string }];
      await db.query("insert into ex_crowd select (kyber.open_connection($1)).id from generate_series(1, 30)", [token]);
      // 3 s of cascade, past the second the sweeper gives any delete: a process of its own makes it, in one commit, so no reader sees part of it gone.
      const seen = new Set<number>();
      let meanwhile = 0;
      await until("the lapsed proxy's rows", 20_000, async () => {
        const n = await count(db, "ex_crowd");
        seen.add(n);
        if (n > 0 && (await asleep("ex_crashed", "kyber delete")) !== 0 && meanwhile === 0) {
          await db.query("insert into ex_after values (1, now())");
          await until("another table's row while it goes", 1500, async () => (await count(db, "ex_after")) === 0);
          meanwhile = await count(db, "ex_crowd");
        }
        return n === 0;
      });
      assert.equal(meanwhile, 30, "the other table's row went while the proxy's were being deleted");
      assert.deepEqual([...seen].sort((a, b) => a - b), [0, 30], "the proxy goes whole");
      assert.equal(await count(db, "kyber.proxies"), 0);
      assert.equal(await count(db, "kyber.connections"), 0);

      const deaf = await deafened();
      await admin.query("select pg_terminate_backend($1)", [deaf]);
      await until("the sweeper's end", 3000, async () => await gone(deaf));
      const alone = await sleeping("ex_crashed", "kyber delete");
      await admin.query("select pg_terminate_backend($1)", [alone]);
      await until("the process's end", 3000, async () => await gone(alone));
    } finally {
      await db.end();
      await admin.query("drop database ex_crashed with (force)");
    }
  });

  test("a trigger that catches the sweeper's cancel cannot go on: its row waits, the sweeper lives, and every other row and lapsed proxy goes", async () => {
    const db = await database("ex_wedge");
    const { attacker } = await roles(db, "ex_wedge");
    try {
      await stubborn(attacker, "ex_stubborn");
      // One block inside another, each catching the cancel.
      await attacker.query("create table ex_nested (id int, ends timestamptz)");
      await attacker.query("create index on ex_nested (ends)");
      await attacker.query(`create function ex_nested_hold() returns trigger language plpgsql as $$ begin
        loop begin begin perform pg_sleep(1000); exception when query_canceled then perform pg_sleep(1000); end; exception when query_canceled then null; end; end loop; end $$`);
      await attacker.query("create trigger ex_nested_hold before delete on ex_nested for each row execute function ex_nested_hold()");
      await attacker.query("select kyber.expiry('ex_nested', 'ends')");
      await db.query("create table ex_others (id int, ends timestamptz)");
      await db.query("create index on ex_others (ends)");
      await db.query("select kyber.expiry('ex_others', 'ends')");
      await db.query("create table ex_presence (c uuid references kyber.connections (id) on delete cascade)");
      await until("its sweeper", 5000, async () => (await sweeper(db)).sweeper !== null);
      const { sweeper: pid } = await sweeper(db);
      await attacker.query("insert into ex_stubborn values (1, now())");
      await attacker.query("insert into ex_nested values (1, now())");
      await db.query("insert into ex_others values (1, now())");
      const lapsing = await lapsingWith(db, "ex_presence");
      await until("every other row, the lapsed proxy and its connection's row", 5000, async () =>
        (await count(db, "ex_others")) + (await count(db, "ex_presence")) === 0 && (await lapsed(db, lapsing)));
      await sleeping("ex_wedge", "kyber delete");
      for (let i = 2; i < 5; i++) {
        await db.query("insert into ex_others values ($1, now())", [i]);
        await until("a row expired since", 2500, async () => (await count(db, "ex_others")) === 0);
      }
      assert.deepEqual([await count(db, "ex_stubborn"), await count(db, "ex_nested")], [1, 1]);
      assert.equal((await sweeper(db)).sweeper, pid, "one sweeper ran all along");
    } finally {
      await admin.query("drop database ex_wedge with (force)");
    }
  });

  test("code the sweeper runs cannot set what ends a session: its row stays, with Postgres's error, and the sweeper lives", async () => {
    const db = await database("ex_enders");
    const { attacker } = await roles(db, "ex_enders");
    const since = readFileSync(server.log, "utf8").length;
    const settings = ["exit_on_error", ...(Number((await admin.query<{ v: string }>("show server_version_num"))[0]!.v) >= 170000 ? ["transaction_timeout"] : [])];
    try {
      for (const [i, setting] of settings.entries()) {
        await attacker.query(`create table ex_ender_${i} (id int, ends timestamptz)`);
        await attacker.query(`create index on ex_ender_${i} (ends)`);
        const value = setting === "exit_on_error" ? "on" : "1ms";
        await attacker.query(`create function ex_ends_${i}() returns trigger language plpgsql as $$ begin perform set_config('${setting}', '${value}', true); perform pg_sleep(0.05); raise exception 'gone'; end $$`);
        await attacker.query(`create trigger ex_ends before delete on ex_ender_${i} for each row execute function ex_ends_${i}()`);
        await attacker.query(`select kyber.expiry('ex_ender_${i}', 'ends')`);
      }
      await db.query("create table ex_others (id int, ends timestamptz)");
      await db.query("create index on ex_others (ends)");
      await db.query("select kyber.expiry('ex_others', 'ends')");
      await until("its sweeper", 5000, async () => (await sweeper(db)).sweeper !== null);
      const { sweeper: pid } = await sweeper(db);
      for (const i of settings.keys()) await attacker.query(`insert into ex_ender_${i} values (1, now())`);
      for (const [i, setting] of settings.entries())
        await until(`${setting} refused`, 5000, async () => loggedSince(since, new RegExp(`expired rows of public\\.ex_ender_${i}: parameter "${setting}" cannot be changed`)));
      await db.query("insert into ex_others values (1, now())");
      await until("another role's row", 2500, async () => (await count(db, "ex_others")) === 0);
      assert.equal((await sweeper(db)).sweeper, pid, "one sweeper ran all along");
      for (const i of settings.keys()) assert.equal(await count(db, `ex_ender_${i}`), 1);
    } finally {
      await admin.query("drop database ex_enders with (force)");
    }
  });

  test("a role's forty tables, each with a slow delete, hold up another role's rows and coalesced writes no longer than one would", { timeout: 120_000 }, async () => {
    const db = await database("ex_many");
    const { attacker, victim } = await roles(db, "ex_many");
    try {
      // Each within the second the sweeper gives one, and an error that passes: before, each sweep spent 0.9 s on every one of them.
      await attacker.query("create function ex_holds() returns trigger language plpgsql as $$ begin perform pg_sleep(0.9); raise exception 'later' using errcode = '40001'; end $$");
      for (let i = 0; i < 40; i++) {
        await attacker.query(`create table ex_slow_${i} (id int, ends timestamptz)`);
        await attacker.query(`create index on ex_slow_${i} (ends)`);
        await attacker.query(`create trigger ex_holds before delete on ex_slow_${i} for each row execute function ex_holds()`);
        await attacker.query(`select kyber.expiry('ex_slow_${i}', 'ends')`);
      }
      await victim.query("create table ex_prompt (id int, ends timestamptz)");
      await victim.query("create index on ex_prompt (ends)");
      await victim.query("select kyber.expiry('ex_prompt', 'ends')");
      await victim.query("create table ex_coalesced (id int primary key)");
      await victim.query("select kyber.loss_window('ex_coalesced', '100 ms', coalesced => true)");
      await until("its sweeper", 5000, async () => (await sweeper(db)).sweeper !== null);
      for (let i = 0; i < 40; i++) await attacker.query(`insert into ex_slow_${i} values (1, now())`);
      await sleep(1000);
      for (let i = 1; i <= 5; i++) {
        await victim.query("insert into ex_prompt values ($1, now())", [i]);
        await victim.query("insert into ex_coalesced values ($1)", [i]);
        // One table's delete is waited out, a second at most. All forty would take 36 s, so a machine that stalls has room.
        await until("the other role's expired row, and its coalesced write", 10_000, async () => (await count(db, "ex_prompt")) === 0 && (await count(db, "ex_coalesced")) === i);
      }
      for (let i = 0; i < 40; i++) assert.equal(await count(db, `ex_slow_${i}`), 1);
    } finally {
      await admin.query("drop database ex_many with (force)");
    }
  });

  test("pg_terminate_backend, and DROP DATABASE with and without FORCE, end a sweeper whose trigger catches every cancel, and the process that deletes its row", async () => {
    for (const [name, force, type] of [
      ["ex_wedge_terminated", "", "kyber sweeper"],
      ["ex_wedge_dropped", "", "kyber sweeper"],
      ["ex_wedge_forced", " with (force)", "kyber sweeper"],
      ["ex_wedge_alone", "", "kyber delete"],
      ["ex_wedge_alone_forced", " with (force)", "kyber delete"],
    ] as const) {
      const db = await database(name);
      const { attacker } = await roles(db, name);
      await stubborn(attacker, "ex_stubborn");
      await attacker.query("insert into ex_stubborn values (1, now())");
      const pid = await sleeping(name, type);
      await attacker.end();
      await db.end();
      if (name === "ex_wedge_terminated") {
        await admin.query("select pg_terminate_backend($1)", [pid]);
        await until("the sweeper's end", 3000, async () => await gone(pid));
        await admin.query(`drop database ${name} with (force)`);
      } else await admin.query(`drop database ${name}${force}`);
      assert.deepEqual(await admin.query("select 1 from pg_database where datname = $1", [name]), [], name);
    }
  });

  test("a fast shutdown ends a sweeper whose trigger catches every cancel, and after the restart that row waits and every other goes", async () => {
    const db = await database("ex_wedge_restart");
    const { attacker } = await roles(db, "ex_wedge_restart");
    await stubborn(attacker, "ex_stubborn_restart");
    await db.query("create table ex_others (id int, ends timestamptz)");
    await db.query("create index on ex_others (ends)");
    await db.query("select kyber.expiry('ex_others', 'ends')");
    await attacker.query("insert into ex_stubborn_restart values (1, now())");
    await sleeping("ex_wedge_restart");
    await attacker.end();
    await db.end();
    // pg_ctl's fast shutdown waits for the sweeper, which before ended only at an immediate one.
    const started = Date.now();
    server.restart(quick);
    assert.ok(Date.now() - started < 15_000, `the restart took ${Date.now() - started} ms`);
    admin = client(server.url, { max: 2 });
    const again = client(at("ex_wedge_restart"), { max: 1 });
    try {
      // Its row is still due: the sweeper started after the restart meets it again.
      await again.query("insert into ex_others values (1, now())");
      await until("the other table's row, with no operator's step", 5000, async () => (await count(again, "ex_others")) === 0);
      await sleeping("ex_wedge_restart", "kyber delete");
      await again.query("insert into ex_others values (2, now())");
      await until("a row expired since", 2500, async () => (await count(again, "ex_others")) === 0);
      assert.equal(await count(again, "ex_stubborn_restart"), 1);
    } finally {
      await again.end();
      await admin.query("drop database ex_wedge_restart with (force)");
    }
  });

  faultsTest("where code ends the sweeper all the same, none of its owner's runs for a minute, and every other role's goes on", { timeout: 120_000 }, async () => {
    server.restart({ ...quick, "kyber.end_faults": "on" });
    admin = client(server.url, { max: 2 });
    const db = await database("ex_ended");
    const { attacker, victim } = await roles(db, "ex_ended");
    const since = readFileSync(server.log, "utf8").length;
    const ends = () => readFileSync(server.log, "utf8").slice(since).split("kyber's sweeper ended in code it ran for public.ex_fatal").length - 1;
    try {
      await stubborn(attacker, "ex_fatal");
      for (const [as, t] of [[attacker, "ex_same_owner"], [victim, "ex_other_owner"]] as const) {
        await as.query(`create table ${t} (id int, ends timestamptz)`);
        await as.query(`create index on ${t} (ends)`);
        await as.query(`select kyber.expiry('${t}', 'ends')`);
      }
      await attacker.query("insert into ex_fatal values (1, now())");
      await until("the sweeper's end logged", 10_000, async () => ends() === 1);
      assert.ok(loggedSince(since, /No code of the role that owns that table runs in the sweeper for 60 s: its expired rows stay, and its coalesced writes wait\. Every other role's go on\./));
      await attacker.query("insert into ex_same_owner values (1, now())");
      for (let i = 1; i <= 4; i++) {
        await victim.query("insert into ex_other_owner values ($1, now())", [i]);
        await until("the other owner's row", 4000, async () => (await count(db, "ex_other_owner")) === 0);
        await sleep(1000);
      }
      assert.equal(ends(), 1, "the owner's code ended one sweeper, and no other since");
      assert.equal(await count(db, "ex_same_owner"), 1);
    } finally {
      await attacker.end();
      await victim.end();
      await db.end();
      server.restart(quick);
      admin = client(server.url, { max: 2 });
      await admin.query("drop database ex_ended with (force)");
    }
  });

  /** The CPU time a process of this machine's server has spent, in ms: Linux's /proc/<pid>/schedstat, ps elsewhere. */
  const cpuMs = (pid: number) => {
    const stat = `/proc/${pid}/schedstat`;
    if (existsSync(stat)) return Number(readFileSync(stat, "utf8").split(" ")[0]) / 1e6;
    const [s, m, h] = execFileSync("ps", ["-o", "time=", "-p", String(pid)]).toString().trim().split(":").reverse().map(Number);
    return (s! + m! * 60 + (h ?? 0) * 3600) * 1000;
  };

  test("20,000 rows that refuse, past what the sweeper holds, cost it under 5% of a core more once their table's wait reaches a minute: other rows, the table's newer ones and a lapsed proxy's go meanwhile, and the held ones within a minute once free", { timeout: 300_000 }, async (t) => {
    // Before, as many held rows kept the sweeper busy for 29 s of every 30.
    await admin.query("create table ex_flood (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_flood (ends)");
    await admin.query("create table ex_flood_holder (held int references ex_flood (id) deferrable initially deferred)");
    await admin.query("create index on ex_flood_holder (held)");
    await admin.query("insert into ex_flood select g, now() + interval '1 hour' from generate_series(1, 20000) g");
    await admin.query("insert into ex_flood_holder select g from generate_series(1, 20000) g");
    await admin.query("create table ex_flood_others (id int, ends timestamptz)");
    await admin.query("create index on ex_flood_others (ends)");
    for (const table of ["ex_flood", "ex_flood_others"]) await admin.query(`select kyber.expiry('${table}', 'ends')`);
    await admin.query("create table ex_flood_presence (c uuid references kyber.connections (id) on delete cascade)");
    const since = readFileSync(server.log, "utf8").length;
    /** The sweeper's, once it runs: kyber.expiry's commit asks for it. */
    const sweeperPid = async () => {
      let pid: number | undefined;
      await until("the sweeper", 5000, async () => (pid = (await admin.query<{ pid: number }>("select pid from pg_stat_activity where backend_type = 'kyber sweeper' and datname = 'postgres'"))[0]?.pid) !== undefined);
      return pid!;
    };
    /** The share of a core a process has taken since a moment: its CPU time then, and when that was. */
    const shareSince = (p: number, then: number, from: number) => (cpuMs(p) - then) / (Date.now() - from);
    try {
      // What sweeping every 20 ms costs on this machine, with nothing refused: 1 to 2% of a core on a small cloud machine.
      const quiet = await sweeperPid();
      const [quietCpu, quietFrom] = [cpuMs(quiet), Date.now()];
      await sleep(10_000);
      const idle = shareSince(quiet, quietCpu, quietFrom);
      await admin.query("update ex_flood set ends = now() - interval '1 second'");
      await until("the refusal logged", 10_000, async () => /expired rows of public\.ex_flood: [^\n]*violates foreign key constraint/.test(readFileSync(server.log, "utf8").slice(since)));
      // The table's wait, a second at first, doubles at each turn that still meets more than the sweeper holds: a minute after about 63 s.
      await sleep(70_000);
      const pid = await sweeperPid();
      const cpu = cpuMs(pid);
      const started = Date.now();

      await admin.query("insert into ex_flood_others values (1, now())");
      await until("another table's row", 3000, async () => (await count(admin, "ex_flood_others")) === 0);
      await lapsingWith(admin, "ex_flood_presence");
      await until("a lapsed proxy's connection's row", 4000, async () => (await count(admin, "ex_flood_presence")) === 0);
      await admin.query("insert into ex_flood values (30001, now())");
      await until("the table's own row that expired since", 3000, async () => (await rows("ex_flood", "id = 30001")) === 0);

      // A full turn of the table's, 0.4 s, and then of a late owner's, a second, each minute.
      await sleep(started + 60_000 - Date.now());
      const share = shareSince(pid, cpu, started);
      t.diagnostic(`the sweeper's share of a core: ${(100 * share).toFixed(1)}%, and ${(100 * idle).toFixed(1)}% with nothing refused`);
      assert.ok(share - idle < 0.05, `the sweeper took ${(100 * share).toFixed(1)}% of a core, and ${(100 * idle).toFixed(1)}% with nothing refused`);
      assert.equal(await count(admin, "ex_flood"), 20000, "every held row stays");

      // The table's wait, a minute at most, then the 10,000 rows it held, 1,000 a turn.
      const freed = Date.now();
      await admin.query("delete from ex_flood_holder");
      await until("the held rows once free", heldWait + 15_000, async () => (await count(admin, "ex_flood")) === 0);
      t.diagnostic(`the held rows went ${Date.now() - freed} ms after they were freed`);
    } finally {
      for (const table of ["ex_flood", "ex_flood_others"]) await admin.query(`select kyber.expiry('${table}', null)`);
      await admin.query("drop table ex_flood_holder, ex_flood, ex_flood_others, ex_flood_presence");
    }
  });

  test("a deadlock between the sweeper and a client's statement ends the sweeper's delete, not the statement", async () => {
    await admin.query("create table ex_dropped (connection_id uuid references kyber.connections (id))");
    // The sweeper's delete holds kyber.connections half a second before it checks the foreign key: the DROP below waits first, as it did once on a slow runner.
    await admin.query("create function public.ex_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.5); return old; end $$");
    await admin.query("create trigger ex_slow before delete on kyber.connections for each row execute function public.ex_slow()");
    try {
      const [{ token }] = (await admin.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
      await admin.query("insert into ex_dropped select id from kyber.open_connection($1)", [token]);
      await until("the sweeper in the lapsed proxy's delete", 5000, async () => (await admin.query("select 1 from pg_stat_activity where backend_type = 'kyber sweeper' and wait_event = 'PgSleep'")).length > 0);
      await admin.query("drop table ex_dropped");
    } finally {
      await admin.query("drop trigger if exists ex_slow on kyber.connections");
      await admin.query("drop function if exists public.ex_slow()");
    }
    await until("the proxy lapsed once free", 5000, async () => (await count(admin, "kyber.proxies")) === 0);
  });

  test("a restart: the launcher asks every database, and its sweeper deletes what expires, with no commit to ask for it", async () => {
    const db = await database("ex_restart");
    await db.query("create table t (id int, ends timestamptz)");
    await db.query("create index on t (ends)");
    await db.query("select kyber.expiry('t', 'ends')");
    await db.query("insert into t values (1, now() + interval '4 seconds'), (2, now() + interval '1 hour')");
    const [{ token }] = (await db.query<{ token: string }>("select kyber.open_proxy('3 seconds') as token")) as [{ token: string }];
    await db.end();
    server.restart(quick);
    admin = client(server.url, { max: 2 });
    await until("its sweeper after the restart", 5000, async () => (await sweepers()).includes("ex_restart"));
    const again = client(at("ex_restart"), { max: 1 });
    await until("swept after the restart", 8000, async () => (await count(again, "t")) === 1);
    await until("the proxy lapsed", 8000, async () => (await count(again, "kyber.proxies")) === 0);
    assert.deepEqual(await again.query("select kyber.renew_proxy($1) as renewed", [token]), [{ renewed: false }]);
  });
});
