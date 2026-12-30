// What DDL may not undo: a table that kyber holds a loss window or an expiry for goes on qualifying for it whatever is done to the table, so the database dumps and restores. Every command below runs against every kind of row, five ways, and what they leave goes through the real pg_dump, psql and pg_restore. Needs kyber in the test database, preloaded or not; the dump needs the test server's pg_dump on this machine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Postgres } from "./reference/index.ts";
import { bindir, dropWithWorker, liveSkip, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);
const bin = skip ? "" : await bindir(url!);
const [name, restored, plain] = ["kyber_test_ddl", "kyber_test_ddl_restored", "kyber_test_ddl_plain"];
const OWNER = "kyberddl_owner";

/** What kyber can hold for a table: a loss window, one whose writes it coalesces, and a column its rows expire by. */
const KINDS = ["window", "coalesced", "expiry"] as const;
type Kind = (typeof KINDS)[number];

const declare: Record<Kind, (t: string) => string> = {
  window: (t) => `insert into kyber.loss_windows (relid, loss_window) values ('${t}', '50 ms')`,
  coalesced: (t) => `insert into kyber.loss_windows (relid, loss_window, coalesced) values ('${t}', '50 ms', true)`,
  expiry: (t) => `insert into kyber.expirations (relid, attname) values ('${t}', 'ends')`,
};

const columns = "id int, ends timestamptz, note text";
const table = (t: string, more = "primary key (id)", after = "") => [`create table ${t} (${columns}, ${more})${after}`, `create index ${t}_ends on ${t} (ends)`];
/** The tables the commands below are run on, but for the usual one. */
const shapes = {
  /** Whose only index leading with the column is a constraint's. */
  constrained: (t: string) => [`create table ${t} (${columns}, primary key (id), constraint ${t}_ends unique (ends, note))`],
  /** Of a composite type, whose changes cascade to it. */
  typed: (t: string) => [`create type ${t}_type as (${columns})`, `create table ${t} of ${t}_type (primary key (id))`, `create index ${t}_ends on ${t} (ends)`],
  /** Its column of a domain of its own. */
  domain: (t: string) => [`create domain ${t}_domain as timestamptz`, `create table ${t} (id int primary key, ends ${t}_domain, note text)`, `create index ${t}_ends on ${t} (ends)`],
  /** With a parent its columns come from. */
  child: (t: string) => [`create table ${t}_parent (${columns})`, ...table(t, "primary key (id)", ` inherits (${t}_parent)`)],
  partition: (t: string) => [...table(t), `create table ${t}_parent (${columns}) partition by range (id)`, `alter table ${t}_parent attach partition ${t} for values from (0) to (10)`],
  partitioned: (t: string) => table(t, "primary key (id)", " partition by range (id)"),
  bare: (t: string) => [`create table ${t} (${columns})`],
};

interface Ddl {
  /** The statements, the last of which is refused where it undoes a row. */
  run(t: string): string[];
  on?: (t: string) => string[];
  /** The kinds of row it is run against: all of them by default. */
  kinds?: readonly Kind[];
  /** The kinds it is refused for, until the row is ended. */
  undoes?: readonly Kind[];
  /** The kinds whose row goes with what it drops. */
  forgets?: readonly Kind[];
  /** The expiry's column after it. */
  column?: string;
  /** It runs outside a transaction only. */
  alone?: boolean;
  since?: number;
  before?: number;
}

const windows = ["window", "coalesced"] as const;
const commands: Record<string, Ddl> = {
  "SET UNLOGGED": { run: (t) => [`alter table ${t} set unlogged`], undoes: windows },
  "SET UNLOGGED in a DO block": { run: (t) => [`do $$ begin execute 'alter table ${t} set unlogged'; end $$`], undoes: windows },
  "SET UNLOGGED in a function": { run: (t) => [`create function ${t}_f() returns void language plpgsql as $$ begin alter table ${t} set unlogged; end $$`, `select ${t}_f()`], undoes: windows },
  "SET UNLOGGED and back": { kinds: ["expiry"], run: (t) => [`alter table ${t} set unlogged`, `alter table ${t} set logged`] },
  "ATTACH PARTITION": { run: (t) => [`create table ${t}_parent (${columns}) partition by range (id)`, `alter table ${t}_parent attach partition ${t} for values from (0) to (10)`], undoes: windows },
  "DETACH PARTITION": { on: shapes.partition, kinds: ["expiry"], run: (t) => [`alter table ${t}_parent detach partition ${t}`] },
  INHERIT: { run: (t) => [`create table ${t}_parent (${columns})`, `alter table ${t} inherit ${t}_parent`], undoes: ["coalesced"] },
  "CREATE TABLE … INHERITS": { run: (t) => [`create table ${t}_child () inherits (${t})`], undoes: ["coalesced"] },
  "a child table made and dropped before": { on: (t) => [...table(t), `create table ${t}_child () inherits (${t})`, `drop table ${t}_child`], run: (t) => [`alter table ${t} add column more int`] },
  "CREATE RULE": { run: (t) => [`create rule ${t}_r as on insert to ${t} do also notify ${t}`], undoes: ["coalesced"] },
  "CREATE RULE that makes the table a view": { on: shapes.bare, kinds: ["window"], before: 160000, run: (t) => [`create rule "_RETURN" as on select to ${t} do instead select 1 as id, now() as ends, ''::text as note`], undoes: ["window"] },
  "DROP CONSTRAINT of the primary key": { run: (t) => [`alter table ${t} drop constraint ${t}_pkey`], undoes: ["coalesced"] },
  "a primary key replaced in one command": { run: (t) => [`alter table ${t} drop constraint ${t}_pkey, add primary key (id, note)`] },
  "a primary key replaced by a deferrable one": { run: (t) => [`alter table ${t} drop constraint ${t}_pkey, add primary key (id) deferrable`], undoes: ["coalesced"] },
  "DROP COLUMN of the primary key": { run: (t) => [`alter table ${t} drop column id`], undoes: ["coalesced"] },
  "DROP COLUMN of the expiry's": { run: (t) => [`alter table ${t} drop column ends`], forgets: ["expiry"] },
  "a column replaced by another of its name": { run: (t) => [`alter table ${t} drop column ends, add column ends timestamptz`], forgets: ["expiry"] },
  "DROP DOMAIN … CASCADE": { on: shapes.domain, run: (t) => [`drop domain ${t}_domain cascade`], forgets: ["expiry"] },
  "RENAME COLUMN": { run: (t) => [`alter table ${t} rename column ends to until`], column: "until" },
  "RENAME COLUMN by ALTER VIEW": { run: (t) => [`alter view ${t} rename column ends to until`], column: "until" },
  "RENAME COLUMN of a parent": { on: shapes.child, kinds: ["window", "expiry"], run: (t) => [`alter table ${t}_parent rename column ends to until`], column: "until" },
  "RENAME ATTRIBUTE … CASCADE": { on: shapes.typed, run: (t) => [`alter type ${t}_type rename attribute ends to until cascade`], column: "until" },
  "ALTER COLUMN TYPE": { run: (t) => [`alter table ${t} alter column ends type timestamp`], undoes: ["expiry"] },
  "ALTER COLUMN TYPE to a domain over timestamptz": { run: (t) => [`create domain ${t}_domain as timestamptz`, `alter table ${t} alter column ends type ${t}_domain`] },
  "ALTER COLUMN TYPE of a parent": { on: shapes.child, kinds: ["window", "expiry"], run: (t) => [`alter table ${t}_parent alter column ends type timestamp`], undoes: ["expiry"] },
  "ALTER COLUMN TYPE of a partitioned table": { on: shapes.partitioned, kinds: ["expiry"], run: (t) => [`alter table ${t} alter column ends type timestamp`], undoes: ["expiry"] },
  "ALTER COLUMN TYPE by a function that runs DDL": {
    on: (t) => [
      ...table(t),
      `insert into ${t} values (1, 'infinity', 'x')`,
      `create function ${t}_f(text) returns text language plpgsql as $$ begin create temp table ${t}_temp (id int); drop table ${t}_temp; return $1; end $$`,
    ],
    run: (t) => [`alter table ${t} alter column note type varchar using ${t}_f(note)`],
  },
  "ALTER ATTRIBUTE TYPE … CASCADE": { on: shapes.typed, run: (t) => [`alter type ${t}_type alter attribute ends type timestamp cascade`], undoes: ["expiry"] },
  "DROP ATTRIBUTE … CASCADE": { on: shapes.typed, run: (t) => [`alter type ${t}_type drop attribute ends cascade`], forgets: ["expiry"] },
  "DROP ATTRIBUTE … CASCADE of the primary key": { on: shapes.typed, run: (t) => [`alter type ${t}_type drop attribute id cascade`], undoes: ["coalesced"] },
  "FORCE ROW LEVEL SECURITY": { run: (t) => [`alter table ${t} force row level security`], undoes: ["expiry"] },
  "FORCE ROW LEVEL SECURITY on a partitioned table": { on: shapes.partitioned, kinds: ["expiry"], run: (t) => [`alter table ${t} force row level security`], undoes: ["expiry"] },
  "ENABLE ROW LEVEL SECURITY": { run: (t) => [`alter table ${t} enable row level security`] },
  "DROP INDEX": { run: (t) => [`drop index ${t}_ends`], undoes: ["expiry"] },
  "DROP INDEX CONCURRENTLY": { run: (t) => [`drop index concurrently ${t}_ends`], undoes: ["expiry"], alone: true },
  "DROP INDEX once another is made": { run: (t) => [`create index ${t}_other on ${t} (ends, id)`, `drop index ${t}_ends`] },
  "DROP CONSTRAINT of the expiry's index": { on: shapes.constrained, run: (t) => [`alter table ${t} drop constraint ${t}_ends`], undoes: ["expiry"] },
  "DROP COLUMN of another in the expiry's index": { on: shapes.constrained, run: (t) => [`alter table ${t} drop column note`], undoes: ["expiry"] },
  "REINDEX CONCURRENTLY": { run: (t) => [`reindex table concurrently ${t}`], alone: true },
  "VACUUM FULL": { run: (t) => [`vacuum full ${t}`], alone: true },
  REPACK: { since: 190000, run: (t) => [`repack ${t} using index ${t}_pkey`] },
  "REPACK (CONCURRENTLY)": { since: 190000, run: (t) => [`repack (concurrently) ${t}`], alone: true },
  CLUSTER: { run: (t) => [`cluster ${t} using ${t}_pkey`] },
  TRUNCATE: { run: (t) => [`truncate ${t}`] },
  "RENAME and SET SCHEMA": { run: (t) => [`alter table ${t} rename to ${t}_moved`, `alter table ${t}_moved set schema elsewhere`] },
  "columns, defaults, triggers and checks": {
    run: (t) => [
      `alter table ${t} add column more int default 1, alter column note set default 'x', add check (id > 0), alter column ends set not null`,
      `create function ${t}_f() returns trigger language plpgsql as $$ begin return new; end $$`,
      `create trigger ${t}_t before insert on ${t} for each row execute function ${t}_f()`,
      `alter table ${t} replica identity full`,
    ],
  },
  "DROP TABLE": { run: (t) => [`drop table ${t}`], forgets: KINDS },
  "DROP TYPE … CASCADE of the table's own": { on: shapes.typed, run: (t) => [`drop type ${t}_type cascade`], forgets: KINDS },
  "DROP SCHEMA … CASCADE": { run: (t) => [`create schema ${t}_s`, `alter table ${t} set schema ${t}_s`, `drop schema ${t}_s cascade`], forgets: KINDS },
};

/** What a refusal says of each kind of row, but for the index an expiry's column loses. */
const refusals: Record<Kind, RegExp> = {
  window: /^"\w+" could no longer keep its loss window$/,
  coalesced: /^"\w+" could no longer (be coalesced|keep its loss window)$/,
  expiry: /^the rows of "\w+" (could no longer expire by its column "ends"|expire by its column "ends", which no index would lead with)$/,
};
type Refusal = { code?: string; message: string; detail?: string; hint?: string };
const failure = (p: PromiseLike<unknown>): Promise<Refusal | null> => Promise.resolve(p).then(() => null, (e: Refusal) => e);
/** The call a refusal's hint gives, which ends what the command would undo. */
const ending = (e: Refusal) => /SELECT kyber\.\w+\('.*', .*\)(?=\.$)/.exec(e.hint ?? "")?.[0] ?? assert.fail(`no call to make in the hint of ${e.message}: ${e.hint}`);

describe("DDL on a table kyber holds a row for", { skip }, () => {
  const at = (database: string, user?: string) => Object.assign(new URL(url!), { pathname: `/${database}`, ...(user ? { username: user } : {}) }).href;
  const admin = new Postgres(url!, { max: 1 });
  const clients: Postgres[] = [];
  const client = (user?: string, database = name) => {
    const c = new Postgres(at(database, user), { max: 1 });
    clients.push(c);
    return c;
  };
  let sql: Postgres;
  let owner: Postgres;
  let replica: Postgres;
  let preloaded = false;
  let version = 0;
  const drop = async () => {
    for (const database of [restored, plain, name]) await dropWithWorker(admin, database);
    await admin.query(`drop role if exists ${OWNER}`);
  };
  before(async () => {
    await drop();
    await admin.query(`create role ${OWNER} login`);
    await admin.query(`create database ${name} owner ${OWNER} template template0`);
    sql = client();
    await sql.query("create extension kyber");
    await sql.query(`grant create on schema public to ${OWNER}`);
    owner = client(OWNER);
    await owner.query("create schema elsewhere");
    // Event triggers of someone else's, which fire after kyber's, by name, and run a command of their own where a session asks.
    await sql.query("create function site() returns event_trigger language plpgsql as $$ begin if current_setting('site.runs', true) = 'on' then set local application_name = 'site'; end if; end $$");
    for (const event of ["ddl_command_start", "ddl_command_end", "sql_drop"]) await sql.query(`create event trigger site_${event} on ${event} execute function site()`);
    replica = client();
    await replica.query("set session_replication_role = replica");
    preloaded = JSON.parse((await sql.query<{ s: string }>("select kyber.server() as s"))[0]!.s).preloaded;
    version = Number((await sql.query<{ v: string }>("select current_setting('server_version_num') as v"))[0]!.v);
  });
  after(async () => {
    try {
      for (const c of clients) await c.end();
      await drop();
    } finally {
      await admin.end();
    }
  });

  const all = async (db: Postgres, statements: readonly string[]) => {
    for (const s of statements) await db.query(s);
  };
  /** The rows kyber holds for a table, by its OID. */
  const held = async (oid: string) => ({
    window: await sql.query<{ coalesced: boolean }>("select coalesced from kyber.loss_windows where relid::oid = $1::oid", [oid]),
    expiry: await sql.query<{ attname: string }>("select attname::text from kyber.expirations where relid::oid = $1::oid", [oid]),
  });
  /** The last statement in a session of its own, after what that session sets. */
  const first = async (statements: string[], ...set: string[]) => {
    await all(owner, statements.slice(0, -1));
    const fresh = new Postgres(at(name, OWNER), { max: 1 });
    try {
      await all(fresh, [...set, statements.at(-1)!]);
    } finally {
      await fresh.end();
    }
  };
  /** Every way a command comes: from the table's owner, inside a transaction, where session_replication_role fires no ordinary trigger, as the first of a session, which loads kyber where it is not preloaded, and so again where another's event triggers run commands inside it. */
  const ways: Record<string, (statements: string[]) => Promise<void>> = {
    alone: (statements) => all(owner, statements),
    "in a transaction": (statements) => owner.transaction((tx) => all(tx as unknown as Postgres, statements)),
    "as a replica": (statements) => all(replica, statements),
    "first in a session": (statements) => first(statements),
    "first in a session, around an event trigger's commands": (statements) => first(statements, "set site.runs = on"),
  };

  let n = 0;
  for (const [what, ddl] of Object.entries(commands)) {
    const outcome = [ddl.undoes && `refused for ${ddl.undoes.join(" and ")}`, ddl.forgets && `forgets ${ddl.forgets.join(", ")}`].filter(Boolean).join(", ") || "allowed";
    test(`${what}: ${outcome}`, async (t) => {
      if (version < (ddl.since ?? 0)) return t.skip(`needs server_version_num ${ddl.since}`);
      if (version >= (ddl.before ?? Infinity)) return t.skip(`runs before Postgres ${ddl.before! / 10000} only`);
      for (const kind of ddl.kinds ?? KINDS)
        for (const [way, run] of Object.entries(ways)) {
          if (ddl.alone && way === "in a transaction") continue;
          const at = `${kind}, ${way}`;
          const t = `d${++n}`;
          await all(owner, [...(ddl.on ?? table)(t), declare[kind](t)]);
          const [{ oid }] = (await sql.query<{ oid: string }>(`select '${t}'::regclass::oid::text as oid`)) as [{ oid: string }];
          const statements = ddl.run(t);
          if (ddl.undoes?.includes(kind)) {
            // What comes before the refused statement stays, in a session of its own or not.
            await all(owner, statements.slice(0, -1));
            const last = [statements.at(-1)!];
            const before = await held(oid);
            const e = await failure(run(last));
            assert.ok(e, `${at}: refused`);
            assert.equal(e.code, "2BP01", `${at}: ${e.message}`);
            assert.match(e.message, refusals[kind], at);
            assert.deepEqual(await held(oid), before, `${at}: a refused command changes no row`);
            await owner.query(ending(e));
            assert.equal(await failure(run(last)), null, `${at}: allowed once the hint's call is made`);
            continue;
          }
          const e = await failure(run(statements));
          assert.equal(e, null, `${at}: ${e?.message}`);
          const { window, expiry } = await held(oid);
          if (ddl.forgets?.includes(kind)) {
            assert.deepEqual({ window, expiry }, { window: [], expiry: [] }, `${at}: its row goes with it`);
            continue;
          }
          if (kind === "expiry") assert.deepEqual(expiry, [{ attname: ddl.column ?? "ends" }], at);
          else assert.deepEqual(window, [{ coalesced: kind === "coalesced" }], at);
          // The table still qualifies, by the function that would declare it.
          if (!preloaded) continue;
          if (kind === "expiry") await owner.query(`select kyber.expiry($1::oid::regclass, $2)`, [oid, ddl.column ?? "ends"]);
          else await owner.query(`select kyber.loss_window($1::oid::regclass, '50 ms', coalesced => $2)`, [oid, kind === "coalesced"]);
        }
    });
  }

  /** What a command answers that waits for its table while another session's transaction changes it. */
  const behind = async (statements: string[], command: string) => {
    let waiting: Promise<Refusal | null> = Promise.resolve(null);
    await sql.transaction(async (tx) => {
      await all(tx as unknown as Postgres, statements);
      waiting = failure(owner.query(command));
      for (let i = 0; i < 100 && (await admin.query("select 1 from pg_locks where not granted and relation is not null and pid <> pg_backend_pid()")).length === 0; i++) await sleep(20);
    });
    return waiting;
  };
  const expiries = (like: string) => sql.query<{ row: string }>("select format('%s %s', relid, attname) as row from kyber.expirations where relid::text like $1 order by 1", [like]);

  test("a row committed while a command waits for its table is held to the command too", async () => {
    for (const [kind, command] of [["window", "set unlogged"], ["expiry", "force row level security"], ["coalesced", "drop constraint race_coalesced_pkey"]] as const) {
      const t = `race_${kind}`;
      await all(owner, table(t));
      assert.match((await behind([declare[kind](t)], `alter table ${t} ${command}`))?.message ?? "allowed", refusals[kind]);
    }
  });

  test("a command that waited for its table follows the expiry's column as the transaction before it left it", async () => {
    await all(owner, [...table("queued"), declare.expiry("queued")]);
    const again = ["alter table queued drop column ends, add column ends timestamptz", "create index on queued (ends)", declare.expiry("queued")];
    assert.equal(await behind(again, "alter table queued add column more int"), null);
    assert.deepEqual(await expiries("queued"), [{ row: "queued ends" }]);
    assert.equal(await behind(["alter table queued rename column ends to until"], "alter table queued add column most int"), null);
    assert.deepEqual(await expiries("queued"), [{ row: "queued until" }]);
    assert.match((await behind(again.map((s) => s.replace("drop column ends", "drop column until")), "alter table queued force row level security"))?.message ?? "allowed", refusals.expiry);
  });

  test("a refusal a savepoint takes back leaves the transaction as it was, and so does one a block catches", async () => {
    await all(owner, [...table("saved"), declare.window("saved")]);
    await owner.transaction(async (tx) => {
      await tx.query("savepoint s");
      assert.match((await failure(tx.query("alter table saved set unlogged")))!.message, refusals.window);
      await tx.query("rollback to s");
      await tx.query("alter table saved add column more int");
      await tx.query("do $$ begin alter table saved set unlogged; exception when dependent_objects_still_exist then null; end $$");
      await tx.query("alter table saved add column most int");
      // A window ended and the table altered in one transaction, in either order of the calls that need it.
      await tx.query("select kyber.loss_window('saved', null)");
      await tx.query("alter table saved set unlogged");
    });
    assert.deepEqual(await sql.query("select relpersistence::text as p from pg_class where relname = 'saved'"), [{ p: "u" }]);
    // A refused command knew of a column that the savepoint took back with it.
    await all(owner, [...table("saved_expiry"), declare.expiry("saved_expiry")]);
    await owner.transaction(async (tx) => {
      await all(tx as unknown as Postgres, ["savepoint s", "alter table saved_expiry drop column ends", "alter table saved_expiry add column ends timestamptz", "create index on saved_expiry (ends)", declare.expiry("saved_expiry")]);
      assert.match((await failure(tx.query("alter table saved_expiry force row level security")))!.message, refusals.expiry);
      await all(tx as unknown as Postgres, ["rollback to s", "alter table saved_expiry add column more int"]);
    });
    assert.deepEqual(await expiries("saved_expiry"), [{ row: "saved_expiry ends" }]);
    // A rename by the command that loads kyber, before a savepoint: what follows it is the row's, whatever the savepoint takes back.
    await all(owner, [...shapes.typed("saved_typed"), declare.expiry("saved_typed")]);
    const fresh = client(OWNER);
    await fresh.transaction((tx) => all(tx as unknown as Postgres, ["alter type saved_typed_type rename attribute ends to until cascade", "savepoint s", "create table saved_beside (id int)", "rollback to s"]));
    assert.deepEqual(await expiries("saved_typed"), [{ row: "saved_typed until" }]);
  });

  test("a command's own table is held to what it was once an event trigger's commands were through with it", async () => {
    await all(owner, [...table("around"), declare.expiry("around")]);
    await sql.query("create function around() returns event_trigger language plpgsql as $$ begin if current_setting('around.runs', true) = 'on' then perform set_config('around.runs', 'off', false); alter table around drop column ends, add column ends timestamptz; create index on around (ends); insert into kyber.expirations (relid, attname) values ('around', 'ends'); end if; end $$");
    await sql.query("create event trigger zz_around on ddl_command_start execute function around()");
    try {
      await all(owner, ["set around.runs = on", "alter table around add column more int"]);
      assert.deepEqual(await expiries("around"), [{ row: "around ends" }]);
      await owner.query("set around.runs = on");
      assert.match((await failure(owner.query("alter table around force row level security")))!.message, refusals.expiry);
      await owner.query("reset around.runs");
    } finally {
      await all(sql, ["drop event trigger zz_around", "drop function around()"]);
    }
  });

  test("a role drops what is its own, whatever of another's table goes with it", async () => {
    const roles = ["kyberddl_ann", "kyberddl_bob"] as const;
    for (const role of roles) await all(sql, [`create role ${role} login`, `grant create on schema public to ${role}`]);
    const [ann, bob] = roles.map((role) => client(role)) as [Postgres, Postgres];
    try {
      for (const [n, dropped] of ["drop domain bob_domain cascade", "drop function bob_f(text) cascade"].entries()) {
        await all(bob, ["create domain bob_domain as int", "create function bob_f(text) returns text immutable language sql as 'select $1'"]);
        await all(ann, [
          `create table ann_coalesced${n} (id bob_domain primary key, note text)`,
          `create table ann_expiry${n} (id int primary key, ends timestamptz, note text)`,
          `create index on ann_expiry${n} (ends, bob_f(note))`,
          declare.coalesced(`ann_coalesced${n}`),
          declare.expiry(`ann_expiry${n}`),
        ]);
        await bob.query(dropped);
        await all(bob, ["drop domain if exists bob_domain cascade", "drop function if exists bob_f(text) cascade"]);
      }
      // Its own owner is refused the same.
      await all(ann, ["create domain ann_domain as int", `create table ann_own (id ann_domain primary key, note text)`, declare.coalesced("ann_own")]);
      assert.match((await failure(ann.query("drop domain ann_domain cascade")))?.message ?? "allowed", refusals.coalesced);
      assert.equal((await sql.query("select 1 from kyber.loss_windows where relid::text like 'ann_%' and coalesced")).length, 3);
      assert.equal((await expiries("ann_%")).length, 2);
    } finally {
      for (const c of [ann, bob]) await c.end();
      for (const role of roles) await all(sql, [`reassign owned by ${role} to ${OWNER}`, `drop owned by ${role}`, `drop role ${role}`]);
    }
  });

  test("a row left behind by a kyber that let DDL through keeps no other command from the table, and its owner ends it", async () => {
    await all(owner, [...table("left_window"), ...table("left_expiry"), "create index left_expiry_id on left_expiry (id, ends)", ...table("left_coalesced"), declare.window("left_window"), declare.expiry("left_expiry"), declare.coalesced("left_coalesced")]);
    // As they would be: the rows taken out, the tables changed, and the rows put back past their check.
    await sql.transaction(async (tx) => {
      await tx.query("create temp table kept_windows on commit drop as select * from kyber.loss_windows where relid in ('left_window'::regclass, 'left_coalesced'::regclass)");
      await tx.query("create temp table kept_expirations on commit drop as select * from kyber.expirations where relid = 'left_expiry'::regclass");
      await tx.query("delete from kyber.loss_windows where relid in (select relid from kept_windows)");
      await tx.query("delete from kyber.expirations where relid in (select relid from kept_expirations)");
      await tx.query("alter table left_window set unlogged");
      await tx.query("alter table left_coalesced drop constraint left_coalesced_pkey");
      await tx.query("alter table left_expiry force row level security");
      for (const t of ["loss_windows", "expirations"]) await tx.query(`alter table kyber.${t} disable trigger check_owner`);
      await tx.query("insert into kyber.loss_windows select * from kept_windows");
      await tx.query("insert into kyber.expirations select * from kept_expirations");
      for (const t of ["loss_windows", "expirations"]) await tx.query(`alter table kyber.${t} enable always trigger check_owner`);
    });
    for (const t of ["left_window", "left_expiry", "left_coalesced"]) await owner.query(`alter table ${t} add column more int`);
    // Mended and broken again, it is refused, and once a savepoint takes both back it goes on as it was.
    await owner.transaction(async (tx) => {
      await all(tx as unknown as Postgres, ["savepoint s", "alter table left_expiry no force row level security"]);
      assert.match((await failure(tx.query("alter table left_expiry force row level security")))!.message, refusals.expiry);
      await all(tx as unknown as Postgres, ["rollback to s", "create table left_beside (id int)", "alter table left_expiry add column most int"]);
    });
    await owner.query("select kyber.loss_window('left_window', null)");
    await owner.query("select kyber.expiry('left_expiry', null)");
    // Made whole, a table is held to its row again.
    await owner.query("alter table left_coalesced add primary key (id)");
    assert.match((await failure(owner.query("alter table left_coalesced drop constraint left_coalesced_pkey")))!.message, refusals.coalesced);
    assert.deepEqual(await sql.query("select relid::text from kyber.loss_windows where relid::text like 'left%' union all select relid::text from kyber.expirations where relid::text like 'left%'"), [{ relid: "left_coalesced" }]);
  });

  test("a row is its table owner's to end, and kyber's own are no one's", async () => {
    await all(owner, [...table("ended"), declare.window("ended"), declare.expiry("ended")]);
    const other = client();
    await other.query("create role kyberddl_other");
    try {
      await other.query("set role kyberddl_other");
      for (const f of ["loss_window", "expiry"]) assert.match((await failure(other.query(`select kyber.${f}('ended', null)`)))!.message, /^must be owner of table ended$/);
      await other.query("reset role");
      // The expiry of kyber.proxies is what lapses a client's proxy, and a superuser owns it.
      for (const f of ["loss_window", "expiry"]) assert.match((await failure(other.query(`select kyber.${f}('kyber.proxies', null)`)))!.message, /^"proxies" is kyber's own/);
      assert.deepEqual(await sql.query("select attname::text from kyber.expirations where relid = 'kyber.proxies'::regclass"), [{ attname: "expires_at" }]);
    } finally {
      await other.query("reset role");
      await other.query("drop role kyberddl_other");
    }
    // 0 ends a loss window as null does, preloaded or not.
    await all(owner, ["select kyber.loss_window('ended', '0')", "select kyber.expiry('ended', null)"]);
    assert.deepEqual(await sql.query("select 1 from kyber.loss_windows where relid = 'ended'::regclass union all select 1 from kyber.expirations where relid = 'ended'::regclass"), []);
  });

  test("relations of kyber's names in a database without kyber hold no one's tables to anything", async () => {
    await admin.query(`create database ${plain} owner ${OWNER} template template0`);
    const db = client(undefined, plain);
    await all(db, ["load 'kyber'", "create table t (id int primary key, ends timestamptz)", "create index t_ends on t (ends)"]);
    const role = client(OWNER, plain);
    const [window, expiry] = ["relid regclass, loss_window interval, coalesced boolean", "relid regclass, attname name"];
    // As kyber's tables are; keyed by another column; and what is no table, which has no access method to read it by.
    const shapes: [string, string[]][] = [
      ["tables with a row", [`create table kyber.loss_windows (${window}, primary key (relid))`, `create table kyber.expirations (${expiry}, primary key (relid))`, "insert into kyber.loss_windows values ('t', '1 second', true)", "insert into kyber.expirations values ('t', 'ends')"]],
      ["tables with another key", [`create table kyber.loss_windows (${window}, primary key (coalesced))`, `create table kyber.expirations (${expiry}, primary key (attname))`]],
      ["partitioned tables", [`create table kyber.loss_windows (${window}) partition by list (coalesced)`, `create table kyber.expirations (${expiry}) partition by list (attname)`]],
      ["views", ["create view kyber.loss_windows as select 't'::regclass as relid, interval '1 second' as loss_window, true as coalesced", "create view kyber.expirations as select 't'::regclass as relid, 'ends'::name as attname"]],
    ];
    await db.query(`grant select on t to ${OWNER}`);
    for (const [what, made] of shapes) {
      await all(role, ["create schema kyber", ...made]);
      for (const s of ["insert into t values (1, now())", "alter table t set unlogged", "alter table t set logged", "alter table t alter column ends type timestamp", "drop index t_ends", "alter table t alter column ends type timestamptz", "create index t_ends on t (ends)", "truncate t"]) {
        const e = await failure(db.query(s));
        assert.equal(e, null, `${what}: ${s}: ${e?.message}`);
      }
      await role.query("drop schema kyber cascade");
    }
  });

  test("what every command above left dumps, and restores with psql and with pg_restore", { skip: existsSync(`${bin}/pg_dump`) ? false : "the test server's pg_dump is not on this machine" }, async () => {
    const rows = (db: Postgres) => db.query<{ row: string }>("select format('%s %s %s', relid, loss_window, coalesced) as row from kyber.loss_windows union all select format('%s %s', relid, attname) from kyber.expirations order by 1");
    const expected = await rows(sql);
    assert.ok(expected.length > 0, "rows to dump");
    const u = new URL(url!);
    const conn = ["-h", u.hostname, "-p", u.port, "-U", decodeURIComponent(u.username)];
    const dir = mkdtempSync(join(tmpdir(), "kyber-ddl-"));
    const run = (command: string, ...args: string[]) => {
      try {
        execFileSync(`${bin}/${command}`, [...conn, ...args], { stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 });
      } catch (e) {
        assert.fail(`${command}: ${(e as { stderr?: Buffer }).stderr?.toString().slice(0, 2000) ?? e}`);
      }
    };
    try {
      run("pg_dump", "-f", join(dir, "dump.sql"), name);
      run("pg_dump", "-Fc", "-f", join(dir, "dump"), name);
      for (const restore of [
        () => run("psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", restored, "-f", join(dir, "dump.sql")),
        () => run("pg_restore", "--exit-on-error", "-d", restored, join(dir, "dump")),
      ]) {
        await dropWithWorker(admin, restored);
        await admin.query(`create database ${restored} template template0`);
        restore();
        const there = new Postgres(at(restored), { max: 1 });
        try {
          assert.deepEqual(await rows(there), expected);
        } finally {
          await there.end();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
