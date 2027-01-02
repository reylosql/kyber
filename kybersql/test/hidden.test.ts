// What a live query says of commits to rows its role cannot see. The worker matches a change by the statement's own
// conditions on the row as WAL holds it, under no policy, so a write to a hidden row reaches the query whenever the row
// meets them. A body for that commit, or the commit named in one, would tell the subscriber that the hidden row met
// the conditions it chose: with a few statements of different bounds, a value it is not allowed to read. So would the
// rerun itself, which every other live query in the database waits for: a write to a hidden row costs the worker the
// same, whatever its values.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Postgres } from "./reference/index.ts";
import { dropWithWorker, liveSkip, onRing, probationBuilt } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);
const name = "kyber_test_hidden";
const [ALICE, BOB, OWNER, STATS] = ["alice", "bob", "owner", "stats"].map((s) => `kyberhid_${s}`) as [string, string, string, string];
type Row = { seq: string; sub: string; body: string };

describe("what a live query says of rows its role cannot see", { skip }, () => {
  const at = (user?: string) => Object.assign(new URL(url!), { pathname: `/${name}`, ...(user ? { username: user } : {}) }).href;
  const admin = new Postgres(url!, { max: 1 });
  const sql = new Postgres(at(), { max: 2 });
  const alice = new Postgres(at(ALICE), { max: 2 });
  const bob = new Postgres(at(BOB), { max: 2 });
  const owner = new Postgres(at(OWNER), { max: 2 });
  const stats = new Postgres(at(STATS), { max: 1 });
  let channel = 7300;
  let epoch = "0";
  let read = "0";
  /** Whether the worker reads commits from the commit ring, which weighs a row by a filter only where the policy gives it terms it can ask outside a transaction. */
  let ring = false;

  /** Alice's subscription to `query`, with these settings, on a channel of the test's own, once its first result has come. */
  const subscribe = async (query: string, settings: string[] | null = null, params: string[] | null = null) => {
    const [row] = (await alice.query<{ id: string; epoch: string }>("select id::text, epoch::text from kyber.subscribe($1, $2, $3, $4)", [String(channel), query, params, settings])) as [{ id: string; epoch: string }];
    epoch = row.epoch;
    for (let i = 0; i < 100; i++) {
      const [first] = (await bodies()).get(row.id) ?? [];
      if (first === undefined) continue;
      // A query that fails answers too: it would reach nothing, whatever the test then asserts.
      if ((first as { error?: unknown }).error !== undefined) throw new Error(`${query}: ${JSON.stringify(first)}`);
      return row.id;
    }
    throw new Error(`no first result for ${query}`);
  };
  /** The bodies the worker wrote to alice's channel for every commit before now, by subscription, an alias as its own copy. */
  const bodies = async () => {
    const [{ pos }] = (await sql.query<{ pos: string }>("select kyber.position()::text as pos")) as [{ pos: string }];
    const rows = await alice.query<Row>("select seq::text, sub::text, body from kyber.next($1, $2, 30000, $3, $4::pg_lsn)", [String(channel), read, epoch, pos]);
    const by = new Map<string, unknown[]>();
    const text = new Map(rows.map((r) => [r.seq, r.body]));
    for (const r of rows) {
      if (r.sub === "-1" || r.sub === "0") continue;
      read = r.seq;
      if (r.sub === "-2") {
        for (const one of (JSON.parse(r.body) as { same: string }).same.split(";")) {
          const [seq, ...to] = one.split(" ");
          for (const t of to) {
            const sub = t.split(":")[0]!;
            by.set(sub, [...(by.get(sub) ?? []), JSON.parse(text.get(seq!) ?? `{"alias":"${seq}"}`)]);
          }
        }
        continue;
      }
      by.set(r.sub, [...(by.get(r.sub) ?? []), JSON.parse(r.body)]);
    }
    return by;
  };
  const xid = async (on: Postgres, statement: string) => ((await on.query<{ xid: string }>(`${statement} returning pg_current_xact_id()::text as xid`)) as [{ xid: string }])[0].xid;

  const drop = async () => {
    await dropWithWorker(admin, name);
    for (const r of [ALICE, BOB, OWNER, STATS]) await admin.query(`drop role if exists ${r}`);
  };
  before(async () => {
    await drop();
    await admin.query(`create database ${name} template template0`);
    for (const r of [ALICE, BOB, OWNER, STATS]) await admin.query(`create role ${r} login`);
    await admin.query(`grant pg_read_all_stats to ${STATS}`);
    await sql.query("create extension kyber");
    // What these tests count is the path's own, as in delta.test.ts: no change is run on probation, which an assertion build and the hunt turn on, nor checked in spare time.
    if (await probationBuilt(admin)) await admin.query(`alter database ${name} set kyber.delta_probation = 0`);
    await admin.query(`alter database ${name} set kyber.delta_scrub_share = 0`);
    ring = await onRing(sql);
    await sql.query(`grant create on schema public to ${OWNER}`);
    // A membership policy the worker cannot weigh a decoded row by: a function's.
    await sql.query("create table crew (uid name, team int, primary key (uid, team))");
    await sql.query(`insert into crew values ('${ALICE}', 1), ('${BOB}', 2)`);
    await sql.query("create function is_member(t int) returns boolean language plpgsql stable as $$ begin return exists (select 1 from crew where uid = current_user and team = t); end $$");
    await sql.query("create table docs (id int primary key, team int not null, secret int not null)");
    await sql.query("alter table docs enable row level security");
    await sql.query("create policy member on docs using (is_member(team))");
    await sql.query("insert into docs values (10, 1, 5), (20, 2, 500)");
    // Rows of alice's team that pass every bound, for a LIMIT that fills its window from them.
    await sql.query("insert into docs select g, 1, g from generate_series(100, 3000) g");
    await sql.query("analyze docs");
    await sql.query("create table notes (id int primary key, body int not null)");
    await sql.query("insert into notes values (1, 0)");
    await sql.query(`grant select on crew to ${ALICE}, ${BOB}, ${OWNER}`);
    await sql.query(`grant select, update on docs, notes to ${ALICE}, ${BOB}`);
    // The owner's table, which alice reads only through the owner's view and function.
    await owner.query("create table ledger (id int primary key, uid name not null, amount int not null)");
    await owner.query(`insert into ledger values (1, '${ALICE}', 5), (2, '${BOB}', 500)`);
    await owner.query("create view my_ledger with (security_barrier) as select * from ledger where uid in (select uid from crew where uid = current_user)");
    await owner.query("create function ledger_has(want int) returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select exists (select 1 from ledger where id = want) $$");
    await owner.query(`grant select on my_ledger to ${ALICE}`);
    await owner.query(`grant execute on function ledger_has(int) to ${ALICE}`);
    // A SECURITY DEFINER function whose conditions its caller picks by its argument.
    await owner.query("create function ledger_over(over int) returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select exists (select 1 from ledger where amount > over) $$");
    await owner.query(`grant execute on function ledger_over(int) to ${ALICE}`);
    // The owner's table behind a security_barrier view, with a plain view over that one and a barrier over a plain one.
    await owner.query("create table coffer (id int primary key, uid name not null, amount int not null)");
    await owner.query(`insert into coffer values (1, '${ALICE}', 5), (2, '${BOB}', 500)`);
    await owner.query("create view sealed with (security_barrier) as select * from coffer where uid = current_user");
    await owner.query("create view plain_coffer as select * from coffer where uid = current_user");
    await owner.query("create view plain_over_barrier as select * from sealed");
    await owner.query("create view barrier_over_plain with (security_barrier) as select * from plain_coffer");
    await owner.query("create function sealed_over(over int) returns setof sealed language sql stable as $$ select * from sealed where amount > over $$");
    await owner.query(`grant select on sealed, plain_coffer, plain_over_barrier, barrier_over_plain to ${ALICE}`);
    // The owner's table behind a plain view. Its policy is not for its owner, whose view passes every row of it.
    await owner.query("create table purse (id int primary key, uid name not null, amount int not null)");
    await owner.query("alter table purse enable row level security");
    await owner.query("create policy mine on purse using (uid = current_user)");
    await owner.query(`insert into purse values (1, '${ALICE}', 5), (2, '${BOB}', 500)`);
    await owner.query("create view my_purse as select * from purse where uid in (select uid from crew where uid = current_user)");
    // Two more tables alice reads only through the owner's plain views, under policies that are for the owner as well: one the worker reads, and one it cannot.
    await sql.query("create table vault (id int primary key, label text not null, secret int not null)");
    await sql.query("alter table vault enable row level security");
    await sql.query(`create policy mine on vault using (label = '${ALICE}')`);
    await sql.query(`insert into vault values (1, '${ALICE}', 5), (2, 'nobody', 500)`);
    await sql.query("create table minutes (id int primary key, team int not null, secret int not null)");
    await sql.query("alter table minutes enable row level security");
    await sql.query("create policy member on minutes using (is_member(team))");
    await sql.query("insert into minutes values (10, 1, 5), (20, 2, 500)");
    await sql.query(`grant select on vault, minutes to ${OWNER}`);
    await owner.query("create view my_vault as select * from vault");
    await owner.query("create view my_minutes as select * from minutes");
    // And one whose plain view becomes a barrier under a live query.
    await owner.query("create table till (id int primary key, uid name not null, amount int not null)");
    await owner.query(`insert into till values (1, '${ALICE}', 5), (2, '${BOB}', 500)`);
    await owner.query("create view my_till as select * from till where uid = current_user");
    await owner.query(`grant select on my_purse, my_vault, my_minutes, my_till to ${ALICE}`);
    // A partitioned table under the membership policy, set on the table the query names.
    await sql.query("create table parts (id int primary key, team int not null, secret int not null) partition by range (id)");
    await sql.query("create table parts_low partition of parts for values from (0) to (100)");
    await sql.query("create table parts_high partition of parts for values from (100) to (200)");
    await sql.query("alter table parts enable row level security");
    await sql.query("create policy member on parts using (is_member(team))");
    await sql.query("insert into parts values (10, 1, 5), (110, 2, 500)");
    // Policies the worker reads: the role's own rows, and a hashed sub-select of the role's teams (#171).
    await sql.query("create table own (id int primary key, owner name not null, secret int not null)");
    await sql.query("alter table own enable row level security");
    await sql.query("create policy mine on own using (owner = current_user)");
    await sql.query(`insert into own select g, case when g % 2 = 0 then '${ALICE}' else '${BOB}' end, 0 from generate_series(1, 50000) g`);
    await sql.query("create table teamdocs (id int primary key, team int not null, secret int not null)");
    await sql.query("alter table teamdocs enable row level security");
    await sql.query("create policy crewed on teamdocs using (team in (select team from crew where uid = current_user))");
    await sql.query("insert into teamdocs values (10, 1, 5), (20, 2, 500)");
    await sql.query("analyze own, teamdocs, parts");
    await sql.query(`grant select, update on parts, own, teamdocs to ${ALICE}, ${BOB}`);
    // A policy the worker reads, on a column one hidden row holds in TOAST: an update that leaves it alone carries no value of it.
    await sql.query("create table labeled (id int primary key, label text not null, secret int not null)");
    await sql.query("alter table labeled alter column label set storage external");
    await sql.query("alter table labeled enable row level security");
    await sql.query("create policy mine on labeled using (label = current_user)");
    await sql.query(`insert into labeled select g, '${ALICE}', g % 1000 from generate_series(1, 20000) g`);
    await sql.query("insert into labeled values (0, repeat('z', 4000), 500), (-1, 'nobody', 500)");
    await sql.query("create index on labeled (secret)");
    await sql.query("analyze labeled");
    await sql.query(`grant select on labeled to ${ALICE}`);
    // The same policy over a short label, beside a body each row holds in line, whose length alice cannot see on a hidden row.
    await sql.query("create table sized (id int primary key, label text not null, body text not null)");
    await sql.query("alter table sized enable row level security");
    await sql.query("create policy mine on sized using (label = current_user)");
    await sql.query(`insert into sized values (1, '${ALICE}', 'mine'), (2, 'nobody', 'hidden')`);
    await sql.query("create index on sized (body)");
    await sql.query("analyze sized");
    await sql.query(`grant select on sized to ${ALICE}`);
    // A policy whose own value is long, and a hidden row that holds a label in line too long for the policy's term to ask of it.
    await sql.query("create table padded (id int primary key, label text not null, secret int not null)");
    await sql.query("alter table padded enable row level security");
    await sql.query("create policy long on padded using (label = repeat('k', 4000))");
    await sql.query("insert into padded values (1, repeat('k', 4000), 5), (2, repeat('j', 5000), 500)");
    await sql.query("create index on padded (secret)");
    await sql.query("analyze padded");
    await sql.query(`grant select on padded to ${ALICE}`);
    // A policy the worker reads, on an array: a hidden row whose array is long enough to be compressed in line, which
    // the commit ring's filter does not unpack. Its value is a constant, which the ring's filter holds as a term.
    await sql.query("create table listed (id int primary key, readers text[] not null, secret int not null)");
    await sql.query("alter table listed enable row level security");
    await sql.query(`create policy readers on listed using (readers @> array['${ALICE}'])`);
    await sql.query(`insert into listed select g, array['${ALICE}'], g % 1000 from generate_series(1, 2000) g`);
    await sql.query("insert into listed select 0, array_agg('nobody'::text), 500 from generate_series(1, 3000)");
    await sql.query("create index on listed (secret)");
    await sql.query("analyze listed");
    await sql.query(`grant select on listed to ${ALICE}`);
    // The role's own rows, read through an index on secret: the index condition is the statement's own bound. The
    // policy's value is a constant over text, which the ring's filter holds as a term.
    await sql.query("create table owned (id int primary key, owner text not null, secret int not null)");
    await sql.query("alter table owned enable row level security");
    await sql.query(`create policy mine on owned using (owner = '${ALICE}')`);
    await sql.query(`insert into owned select g, '${ALICE}', g % 1000 from generate_series(1, 2000) g`);
    await sql.query(`insert into owned select g, 'nobody', 0 from generate_series(10001, 15000) g`);
    await sql.query("create index on owned (secret)");
    await sql.query("analyze owned");
    await sql.query(`grant select on owned to ${ALICE}`);
    // That policy over a label one hidden row holds in TOAST, which the ring's filter cannot weigh outside a transaction.
    await sql.query("create table marked (id int primary key, label text not null, secret int not null)");
    await sql.query("alter table marked alter column label set storage external");
    await sql.query("alter table marked enable row level security");
    await sql.query(`create policy mine on marked using (label = '${ALICE}')`);
    await sql.query(`insert into marked select g, '${ALICE}', g % 1000 from generate_series(1, 2000) g`);
    await sql.query("insert into marked values (0, repeat('z', 4000), 500), (-1, 'nobody', 500)");
    await sql.query("create index on marked (secret)");
    await sql.query("analyze marked");
    await sql.query(`grant select, update on marked to ${ALICE}`);
    // Policies whose condition a partial index's predicate says too, so that a scan of the index leaves it out of its
    // filter: one the commit ring's filter holds no term of, a boolean column, and one it does.
    for (const [table, shown] of [["posted", "shown"], ["stated", "state = 'live'"]] as const) {
      await sql.query(`create table ${table} (id int primary key, shown boolean not null, state text not null, secret int not null)`);
      await sql.query(`alter table ${table} enable row level security`);
      await sql.query(`create policy shown on ${table} using (${shown})`);
      await sql.query(`insert into ${table} select g, true, 'live', g % 1000 from generate_series(1, 2000) g`);
      await sql.query(`insert into ${table} values (0, false, 'draft', 500)`);
      await sql.query(`create index on ${table} (secret) where ${shown}`);
      await sql.query(`analyze ${table}`);
      await sql.query(`grant select on ${table} to ${ALICE}`);
    }
    // Policies that hold a column equal to one value for the whole statement: a setting, as it is and in a sub-select.
    for (const [table, mine] of [["rented", "current_setting('app.tenant')::int"], ["leased", "(select current_setting('app.tenant')::int)"]] as const) {
      await sql.query(`create table ${table} (id int primary key, tenant int not null, secret int not null)`);
      await sql.query(`alter table ${table} enable row level security`);
      await sql.query(`create policy mine on ${table} using (tenant = ${mine})`);
      await sql.query(`insert into ${table} select g, g % 2 + 1, g % 1000 from generate_series(1, 2000) g`);
      await sql.query(`analyze ${table}`);
      await sql.query(`grant select on ${table} to ${ALICE}`);
      await sql.query(`create function ${table}_over(whose int, over int) returns bigint language sql stable as $$ select count(*) from ${table} where tenant = whose and secret > over $$`);
    }
    // A policy of built-in functions alone that says no term the worker can weigh a decoded row by, on tables that log their rows whole: every write reaches the queries of them, whose groups the worker keeps by the rows the policy shows (maintain.c).
    await sql.query("create table tallies (id int primary key, owner text not null, bucket int not null, secret int not null)");
    await sql.query("create table buckets (id int primary key, owner text not null, name text not null)");
    for (const table of ["tallies", "buckets"]) {
      await sql.query(`alter table ${table} replica identity full`);
      await sql.query(`alter table ${table} enable row level security`);
      await sql.query(`create policy mine on ${table} using (upper(owner) = upper(current_user::text))`);
    }
    await sql.query(`insert into buckets select g, '${ALICE}', 'bucket ' || g from generate_series(1, 8) g`);
    await sql.query(`insert into tallies select g, '${ALICE}', 1 + g % 4, 10 + g % 1000 from generate_series(1, 2000) g`);
    await sql.query("insert into tallies values (0, 'nobody', 1, 500)");
    await sql.query("insert into buckets values (0, 'nobody', 'hidden')");
    // The same buckets, logging of an old row its key alone: two hidden, 3 with tallies of alice's in it and 9 with none.
    await sql.query("create table labels (id int primary key, owner text not null, name text not null)");
    await sql.query("alter table labels enable row level security");
    await sql.query("create policy mine on labels using (upper(owner) = upper(current_user::text))");
    await sql.query(`insert into labels select g, case when g in (3, 9) then 'nobody' else '${ALICE}' end, 'label ' || g % 2 from generate_series(1, 9) g`);
    await sql.query(`grant select on labels to ${ALICE}`);
    await sql.query("create index on tallies (bucket)");
    await sql.query("analyze tallies, buckets");
    await sql.query(`grant select on tallies, buckets to ${ALICE}`);
  });
  after(async () => {
    try {
      await Promise.all([alice.end(), bob.end(), owner.end(), stats.end(), sql.end()]);
      await drop();
    } finally {
      await admin.end();
    }
  });

  test("a write to a row its policy hides writes it nothing, whichever of its conditions the row meets", async () => {
    channel++;
    // A GROUP BY of an expression always runs; the second takes the delta path.
    const over1000 = await subscribe("select secret % 2 as g, count(*) from docs where team = 2 and secret > 1000 group by secret % 2");
    const over2000 = await subscribe("select secret % 2 as g, count(*) from docs where team = 2 and secret > 2000 group by secret % 2");
    const keyed = await subscribe("select id, secret from docs where team = 2 and secret > 1000 order by id");
    for (const v of [1500, 3000, 700, 4500]) {
      await bob.query("update docs set secret = $1 where id = 20", [v]);
      const got = await bodies();
      for (const sub of [over1000, over2000, keyed]) assert.deepEqual(got.get(sub), undefined, `secret = ${v}, subscription ${sub}`);
    }
    assert.deepEqual(await alice.query("select id from docs where id < 100 order by id"), [{ id: 10 }]);
  });

  test("a change it shows names no commit, where its query reads a table under a policy", async () => {
    channel++;
    const both = await subscribe("select id, secret from docs where id in (10, 20) and secret > 1000 order by id");
    await bob.query("update docs set secret = 500 where id = 20");
    await alice.query("update docs set secret = 5 where id = 10");
    await bodies();
    const hidden = await xid(bob, "update docs set secret = 2500 where id = 20");
    const shown = await xid(alice, "update docs set secret = 2000 where id = 10");
    const got = (await bodies()).get(both) ?? [];
    assert.deepEqual(
      got.map((b) => (b as { edits: unknown[] }).edits),
      [[["a", 0, ["10", "2000"]]]],
      "one body, for alice's own row",
    );
    for (const b of got) assert.deepEqual((b as { txids: string[] }).txids, [], `neither ${hidden} nor ${shown} named`);
  });

  test("a row hidden by another role's security_barrier view, or read by its SECURITY DEFINER function, writes it nothing", async () => {
    channel++;
    const view = await subscribe("select amount % 2 as g, count(*) from my_ledger where amount > 1000 group by amount % 2");
    const fn = await subscribe("select ledger_has(2) as has");
    for (const v of [1500, 3000, 700]) {
      await owner.query("update ledger set amount = $1 where id = 2", [v]);
      const got = await bodies();
      for (const sub of [view, fn]) assert.deepEqual(got.get(sub), undefined, `amount = ${v}, subscription ${sub}`);
    }
  });

  const server = async (on: Postgres) => JSON.parse(((await on.query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as Record<string, unknown>;
  type Cost = { v: number; reruns: number; probes: number; deltas: number; kept: number; folds: number; breaks: number; stale: number };
  /**
   * What the worker did for each write, read as the superuser: its reruns, probes and the changes the delta path applied, the reruns it chose over the delta path as cheaper (`breaks`), and those a cache invalidation cost (`stale`). An invalidation sends a query to a run whatever was written, and comes when it will, most on a loaded machine; a role changed or the settings reloaded, by any session on the server, runs every query, and no count says so.
   * Either only adds runs, so the writes are made again, until none met an invalidation and all cost alike or three times more, and each value's cost is that of its try with the fewest: a value that costs more every time, or makes each write after it cost more, still does.
   */
  const costs = async (write: (v: number) => Promise<unknown>, values: number[]) => {
    const count = async () => {
      const s = (await server(sql)) as Record<string, number>;
      return { reruns: s.reruns!, probes: s.probes!, deltas: s.deltas!, kept: s.maintained!, folds: s.folds! + s.whole_folds!, breaks: s.delta_breaks!, stale: s.delta_revalidations! };
    };
    const ran = (g: Cost) => g.reruns - g.breaks;
    await bodies();
    const least: Cost[] = [];
    for (let attempt = 1; ; attempt++) {
      for (const [i, v] of values.entries()) {
        const a = await count();
        await write(v);
        await bodies();
        const b = await count();
        const g = { v, reruns: b.reruns - a.reruns, probes: b.probes - a.probes, deltas: b.deltas - a.deltas, kept: b.kept - a.kept, folds: b.folds - a.folds, breaks: b.breaks - a.breaks, stale: b.stale - a.stale };
        if (least[i] === undefined || ran(g) <= ran(least[i])) least[i] = g;
      }
      if (attempt === 10 || (least.every((g) => g.stale === 0) && (attempt > 3 || alike(least)))) return least;
    }
  };
  const cost = (g: Cost) => ({ reruns: g.reruns, probes: g.probes, deltas: g.deltas, kept: g.kept, folds: g.folds });
  /** That each write cost what the first did, whatever its value. */
  const same = (got: Cost[]) => {
    const [first] = got;
    for (const g of got) assert.deepEqual(cost(g), cost(first!), `secret = ${g.v} cost otherwise than secret = ${first!.v}: ${JSON.stringify(got)}`);
  };
  /** Where each turn holds one key: a run the worker found cheaper than probing it, by how long each took (`breaks`), counted as the probe it stood for. */
  const probed = (got: Cost[]) => got.map((g) => ({ ...g, reruns: g.reruns - g.breaks, probes: g.probes + g.breaks, deltas: g.deltas + g.breaks }));
  /** Whether each cost what the first did, a run in a probe's place counted as the probe. */
  const alike = (got: Cost[]) => new Set(probed(got).map((g) => JSON.stringify(cost(g)))).size === 1;

  test("kyber.server() shows the worker's counts only to a role that reads all statistics", async () => {
    channel++;
    await subscribe("select secret % 2 as g, count(*) from docs where team = 2 and secret > 1000 group by secret % 2");
    // The rerun bob's hidden row made is in the counts, and alice reads nothing of it.
    const [before, counted] = [await server(alice), (await server(sql)).reruns as number];
    await bob.query("update docs set secret = 1500 where id = 20");
    await bodies();
    assert.ok(((await server(sql)).reruns as number) > counted);
    assert.deepEqual(await server(alice), before);
    assert.deepEqual(Object.keys(before).sort(), ["coarse", "coarse_queries", "enabled", "epoch", "off_path", "off_path_statements", "preloaded", "standby", "worker"]);
    assert.equal(typeof (await server(stats)).reruns, "number");
  });

  test("a write to a row a policy the worker cannot read hides costs the worker the same, whichever bounds its value passes", async () => {
    channel++;
    for (const t of [1000, 2000, 3000]) {
      await subscribe(`select secret % 3 as g, count(*) from docs where team = 2 and secret > ${t} group by secret % 3`);
      await subscribe(`select id, secret from docs where team = 2 and secret > ${t} and id > 0 order by id`);
      // A LIMIT over the primary key's scan, whose range is its last row's id with the filter's terms.
      await subscribe(`select id, secret from docs where secret > ${t} order by id limit 3`);
      await subscribe(`select secret % 3 as g, count(*) from parts where team = 2 and secret > ${t} group by secret % 3`);
    }
    const got = await costs((v) => bob.query("update docs set secret = $1 where id = 20", [v]), [500, 1500, 2500, 3500, 1200]);
    same(got);
    assert.ok(got[0]!.reruns + got[0]!.probes > 0, "the statements read docs whole");
    same(await costs((v) => bob.query("update parts set secret = $1 where id = 110", [v]), [500, 1500, 2500, 3500]));
  });

  test("a write another role's security_barrier view or SECURITY DEFINER function reads costs the worker the same, whichever bounds its value passes", async () => {
    channel++;
    for (const t of [1000, 2000, 3000]) {
      await subscribe(`select amount % 3 as g, count(*) from my_ledger where amount > ${t} group by amount % 3`);
      await subscribe(`select ledger_over(${t}) as over`);
    }
    same(await costs((v) => owner.query("update ledger set amount = $1 where id = 2", [v]), [500, 1500, 2500, 3500, 700]));
  });

  /** That no write reached a live query. */
  const none = (got: Cost[]) => {
    for (const g of got) assert.deepEqual({ reruns: g.reruns, probes: g.probes, deltas: g.deltas }, { reruns: 0, probes: 0, deltas: 0 }, `${g.v}: ${JSON.stringify(got)}`);
  };
  /** That every one did. */
  const some = (got: Cost[]) => {
    for (const g of got) assert.ok(g.reruns + g.probes + g.deltas > 0, `${g.v}: ${JSON.stringify(got)}`);
  };
  const reached = (g: Cost) => g.reruns + g.probes;

  // Wherever the statement reads the barrier view, its plan's range table says so, and every table of another role's views is read whole.
  for (const [where, read] of Object.entries({
    "alone": (t: number) => `select id, amount from sealed where amount > ${t} order by id`,
    "over a plain view": (t: number) => `select amount % 3 as g, count(*) from barrier_over_plain where amount > ${t} group by amount % 3`,
    "under a plain view": (t: number) => `select amount % 3 as g, count(*) from plain_over_barrier where amount > ${t} group by amount % 3`,
    "in a sub-select": (t: number) => `select id from notes where exists (select 1 from sealed where amount > ${t})`,
    "in a correlated sub-select": (t: number) => `select id, (select count(*) from sealed s where s.amount > ${t} and s.id >= n.id) as c from notes n order by id`,
    "in a WITH query": (t: number) => `with s as materialized (select amount from sealed where amount > ${t}) select count(*) from s`,
    "in an arm of a UNION ALL": (t: number) => `select id from sealed where amount > ${t} union all select id from notes where id < 0`,
    "in a SQL function the planner inlines": (t: number) => `select count(*) from sealed_over(${t})`,
    "beside a plain view": (t: number) => `select id from plain_coffer where amount > ${t} and not exists (select 1 from sealed where amount > 100000) order by id`,
  }))
    test(`a security_barrier view ${where}: a write to a row it hides costs the worker the same, whichever bounds its value passes`, async () => {
      channel++;
      const subs = [await subscribe(read(1000)), await subscribe(read(2000))];
      const got = await costs((v) => owner.query("update coffer set amount = $1 where id = 2", [v]), [500, 1500, 2500, 700]);
      same(got);
      assert.ok(reached(got[0]!) >= 2, `each statement reads coffer whole: ${JSON.stringify(got)}`);
      for (const id of subs) await alice.query("select kyber.unsubscribe($1)", [id]);
    });

  test("a plain view of another role's is matched by its conditions, and names its commits: Postgres conceals no row by it", async () => {
    channel++;
    for (const t of [1000, 2000]) await subscribe(`select amount % 3 as g, count(*) from my_purse where amount > ${t} group by amount % 3`);
    const rows = await subscribe("select id, amount from my_purse where amount > 1000 order by id");
    none(await costs((v) => owner.query("update purse set amount = $1 where id = 2", [v]), [500, 700, 900]));
    none(await costs((v) => owner.query("update purse set amount = $1 where id = 1", [v]), [600, 800]));
    const t = await xid(owner, "update purse set amount = 1500 where id = 1");
    const got = ((await bodies()).get(rows) ?? []) as { edits: unknown[]; txids: string[] }[];
    assert.deepEqual(got.map(({ edits, txids }) => ({ edits, txids })), [{ edits: [["a", 0, ["1", "1500"]]], txids: [t] }]);
  });

  test("a plain view whose owner is under a policy: a write to a row the policy hides reaches none of its queries, or every one where the worker cannot read the policy", async () => {
    channel++;
    const rows = await subscribe("select id, secret from my_vault where secret > 1000 order by id");
    for (const t of [1000, 2000]) {
      await subscribe(`select secret % 3 as g, count(*) from my_vault where secret > ${t} group by secret % 3`);
      await subscribe(`select id, secret from my_vault where secret > ${t} order by id limit 3`);
    }
    none(await costs((v) => sql.query("update vault set secret = $1 where id = 2", [v]), [500, 1500, 2500]));
    const hidden = await xid(sql, "update vault set secret = 3000 where id = 2");
    const shown = await xid(sql, "update vault set secret = 1500 where id = 1");
    const got = ((await bodies()).get(rows) ?? []) as { edits: unknown[]; txids: string[] }[];
    assert.deepEqual(got.map(({ edits, txids }) => ({ edits, txids })), [{ edits: [["a", 0, ["1", "1500"]]], txids: [] }], `neither ${hidden} nor ${shown} named`);
    for (const t of [1000, 2000]) await subscribe(`select secret % 3 as g, count(*) from my_minutes where secret > ${t} group by secret % 3`);
    const whole = await costs((v) => sql.query("update minutes set secret = $1 where id = 20", [v]), [500, 1500, 2500, 700]);
    same(whole);
    assert.ok(reached(whole[0]!) >= 2, JSON.stringify(whole));
  });

  test("a plain view made a security_barrier one under a live query is read whole from then on", async () => {
    channel++;
    for (const t of [1000, 2000]) await subscribe(`select amount % 3 as g, count(*) from my_till where amount > ${t} group by amount % 3`);
    const write = (v: number) => owner.query("update till set amount = $1 where id = 2", [v]);
    none(await costs(write, [500, 700]));
    await owner.query("alter view my_till set (security_barrier = true)");
    const got = await costs(write, [500, 1500, 2500, 700]);
    same(got);
    assert.ok(reached(got[0]!) >= 2, JSON.stringify(got));
  });

  test("a write to a row a policy the worker reads hides reaches none of its queries", async () => {
    channel++;
    for (const t of [1000, 2000]) {
      await subscribe(`select secret % 3 as g, count(*) from own where secret > ${t} group by secret % 3`);
      await subscribe(`select id, secret from own where secret > ${t} and id between 1 and 100 order by id`);
      await subscribe(`select id, secret from own where secret > ${t} order by id limit 3`);
      await subscribe(`select secret % 3 as g, count(*) from teamdocs where secret > ${t} group by secret % 3`);
    }
    // A unique lookup for each of a list's keys: past a few such ranges a scan keeps them without its filter's terms, the policy's among them.
    await subscribe("select o.id, o.secret from unnest(array[1,2,3,4,5,6,7,8,9,10,11,12]) as k(id) join own o on o.id = k.id order by o.id");
    // Bob's own rows, which alice cannot see: odd ids in own (11 is past the fourth lookup), team 2 in teamdocs.
    const own = await costs((v) => bob.query("update own set secret = $1 where id = 11", [v]), [500, 1500, 2500]);
    const team = await costs((v) => bob.query("update teamdocs set secret = $1 where id = 20", [v]), [500, 1500, 2500]);
    // The commit ring's filter holds no term of a policy over a name, or of a sub-select: a write to the table reaches every statement that read it, whatever its values.
    if (ring) for (const got of [own, team]) same(got);
    else for (const h of [...own, ...team]) assert.deepEqual({ reruns: h.reruns, probes: h.probes, deltas: h.deltas }, { reruns: 0, probes: 0, deltas: 0 }, `secret = ${h.v}: ${JSON.stringify([...own, ...team])}`);
    // Her own reach them.
    const shown = await costs((v) => alice.query("update own set secret = $1 where id = 4", [v]), [1500]);
    assert.ok(shown[0]!.reruns + shown[0]!.probes + shown[0]!.deltas > 0, JSON.stringify(shown));
  });

  test("a write to a hidden row whose policy column is in TOAST costs the worker the same, whichever bounds its value passes", async () => {
    channel++;
    for (const t of [1000, 2000, 3000]) {
      // Read in full: each range is found by the policy's equality.
      await subscribe(`select secret % 3 as g, count(*) from labeled where secret > ${t} group by secret % 3`, ["enable_indexscan", "off", "enable_bitmapscan", "off"]);
      // Read through the index on secret: each range is found by the statement's own bound.
      await subscribe(`select secret % 3 as g, count(*) from labeled where secret > ${t} group by secret % 3`, ["enable_seqscan", "off", "enable_bitmapscan", "off"]);
    }
    // The table's owner sets the hidden rows' secret alone: the long label is not in the change, and the short one is, which the policy's term refuses.
    const toasted = await costs((v) => sql.query("update labeled set secret = $1 where id = 0", [v]), [500, 1500, 2500, 3500, 1200]);
    same(toasted);
    assert.ok(toasted[0]!.reruns > 0, `the label it cannot weigh reaches every statement: ${JSON.stringify(toasted)}`);
    const inline = await costs((v) => sql.query("update labeled set secret = $1 where id = -1", [v]), [500, 1500, 2500]);
    // The commit ring's filter holds no term of current_user: a write to the table reaches every statement, whatever its values.
    if (ring) same(inline);
    else for (const h of inline) assert.deepEqual({ reruns: h.reruns, probes: h.probes, deltas: h.deltas }, { reruns: 0, probes: 0, deltas: 0 }, `secret = ${h.v}: ${JSON.stringify(inline)}`);
  });

  test("a hidden row's length reaches none of its queries, through a term too long to ask of it", async () => {
    channel++;
    // A term whose value's bytes times the row's pass TERM_WORK (16 MB) is not asked, and counts as a match. Each
    // statement's value is as long as it likes, so where that alone matched a range under a policy whole, the hidden
    // row's own length would say which statements its write reached: these pass at about 1000 and 1500 bytes.
    for (const limit of [1000, 1500]) {
      const value = "z".repeat(Math.floor(16777216 / limit));
      await subscribe(`select id from sized where body < '${value}'`, ["enable_indexscan", "off", "enable_bitmapscan", "off"]);
      await subscribe(`select id from sized where body < '${value}'`, ["enable_seqscan", "off", "enable_bitmapscan", "off"]);
    }
    const write = (id: number) => (n: number) => sql.query("update sized set body = left(repeat(md5(random()::text), 100), $1) where id = $2", [n, id]);
    const hidden = await costs(write(2), [500, 1200, 1800]);
    // The commit ring's filter holds no term of current_user: a write to the table reaches every statement, whatever its length.
    if (ring) same(hidden);
    else for (const h of hidden) assert.deepEqual({ reruns: h.reruns, probes: h.probes, deltas: h.deltas }, { reruns: 0, probes: 0, deltas: 0 }, `${h.v} bytes: ${JSON.stringify(hidden)}`);
    // Her own row's reach them.
    const shown = await costs(write(1), [1200]);
    assert.ok(shown[0]!.reruns + shown[0]!.probes + shown[0]!.deltas > 0, JSON.stringify(shown));
  });

  test("a write to a hidden row whose policy value is too long to ask costs the worker the same, whichever bounds its value passes", async () => {
    channel++;
    for (const t of [100, 1000, 2000]) {
      await subscribe(`select secret % 3 as g, count(*) from padded where secret > ${t} group by secret % 3`, ["enable_indexscan", "off", "enable_bitmapscan", "off"]);
      await subscribe(`select secret % 3 as g, count(*) from padded where secret > ${t} group by secret % 3`, ["enable_seqscan", "off", "enable_bitmapscan", "off"]);
    }
    // 4,000 bytes of the policy's value times the hidden label's 5,000 pass TERM_WORK: the policy's term is not asked of it.
    const long = await costs((v) => sql.query("update padded set secret = $1 where id = 2", [v]), [50, 500, 1500, 2500, 1200]);
    same(long);
    // The commit ring's filter has no such limit: it asks the policy's term, which refuses the row.
    if (!ring) assert.ok(long[0]!.reruns > 0, `the term it cannot ask reaches every statement: ${JSON.stringify(long)}`);
    const shown = await costs((v) => sql.query("update padded set secret = $1 where id = 1", [v]), [1500]);
    assert.ok(shown[0]!.reruns + shown[0]!.probes + shown[0]!.deltas > 0, JSON.stringify(shown));
  });

  const indexed = ["enable_seqscan", "off", "enable_bitmapscan", "off"];

  test("a write to a hidden row whose policy reads an array too long to weigh costs the worker the same, whichever bounds its value passes", async () => {
    channel++;
    for (const t of [100, 1000, 2000]) {
      await subscribe(`select secret % 3 as g, count(*) from listed where secret > ${t} group by secret % 3`, indexed);
      await subscribe(`select id, secret from listed where secret > ${t} order by id`, indexed);
    }
    same(await costs((v) => sql.query("update listed set secret = $1 where id = 0", [v]), [50, 500, 1500, 2500, 1200]));
  });

  test("a write to a hidden row whose policy column is in TOAST costs the worker the same, whichever of its statements' terms come first", async () => {
    channel++;
    for (const t of [1000, 2000]) {
      // Read in full: the statement's bound may be asked before the policy's term.
      await subscribe(`select id, secret from marked where secret > ${t} order by id`, ["enable_indexscan", "off", "enable_bitmapscan", "off"]);
      await subscribe(`select secret % 3 as g, count(*) from marked where secret > ${t} group by secret % 3`, ["enable_indexscan", "off", "enable_bitmapscan", "off"]);
    }
    // Read through the index on secret by an equality, whose value a frame's changes are sorted by.
    for (const t of [1500, 2500]) await subscribe(`select id, secret from marked where secret = ${t} order by id`, indexed);
    const toasted = await costs((v) => sql.query("update marked set secret = $1 where id = 0", [v]), [500, 1500, 2500, 3500, 1200]);
    same(toasted);
    assert.ok(toasted[0]!.reruns > 0, `the label it cannot weigh reaches every statement: ${JSON.stringify(toasted)}`);
    const inline = await costs((v) => sql.query("update marked set secret = $1 where id = -1", [v]), [500, 1500, 2500]);
    for (const h of inline) assert.deepEqual({ reruns: h.reruns, probes: h.probes, deltas: h.deltas }, { reruns: 0, probes: 0, deltas: 0 }, `secret = ${h.v}: ${JSON.stringify(inline)}`);
    // Her own reach them.
    const shown = await costs((v) => alice.query("update marked set secret = $1 where id = 4", [v]), [1500]);
    assert.ok(shown[0]!.reruns + shown[0]!.probes + shown[0]!.deltas > 0, JSON.stringify(shown));
  });

  /** The plan a statement of alice's gets under these settings, on one line. */
  const planned = (query: string, settings: string[]) =>
    alice.transaction(async (tx) => {
      for (let i = 0; i < settings.length; i += 2) await tx.query("select set_config($1, $2, true)", [settings[i], settings[i + 1]]);
      return (await tx.query<{ "QUERY PLAN": string }>(`explain (costs off) ${query}`)).map((r) => r["QUERY PLAN"].trim()).join(" ");
    });

  test("a write to a hidden row costs the worker the same, whichever bounds its value passes, where a partial index's predicate says its policy's condition", async () => {
    for (const [table, term] of [["posted", false], ["stated", true]] as const) {
      const reads = (t: number) => [`select id, secret from ${table} where secret > ${t} order by id`, `select count(*) from ${table} where secret > ${t}`];
      for (const read of reads(1000)) assert.match(await planned(read, indexed), /Index (Only )?Scan using \w+ on \w+ Index Cond: \(secret > 1000\)$/, "nothing on the scan says the policy's condition");
      channel++;
      for (const t of [1000, 2000]) for (const read of reads(t)) await subscribe(read, indexed);
      const hidden = await costs((v) => sql.query(`update ${table} set secret = $1 where id = 0`, [v]), [500, 1500, 2500, 700]);
      same(hidden);
      // The commit ring's filter asks a term on text, which refuses the row, and has none on a boolean column: every write reaches every statement.
      (ring && !term ? some : none)(hidden);
      // Her own reach them.
      some(await costs((v) => sql.query(`update ${table} set secret = $1 where id = 4`, [v]), [1500]));
    }
  });

  test("a write to a hidden row costs the worker the same, whichever bounds its value passes, where its statement names another tenant than its policy does", async () => {
    // The planner leaves the scan the statement's tenant, and compares it with the policy's above the scan, once.
    const tenant = ["app.tenant", "1"];
    for (const table of ["rented", "leased"]) {
      const list = (whose: string, over: string) => `select id, secret from ${table} where tenant = ${whose} and secret > ${over} order by id`;
      const count = (whose: string, over: string) => `select count(*) from ${table} where tenant = ${whose} and secret > ${over}`;
      assert.match(await planned(list("2", "1000"), tenant), /One-Time Filter: /);
      const hidden = (v: number) => sql.query(`update ${table} set secret = $1 where id = 11`, [v]);
      const own = (v: number) => sql.query(`update ${table} set secret = $1 where id = 4`, [v]);
      // Asked for her own tenant's rows, the scan's condition is the policy's, and refuses a hidden row.
      channel++;
      for (const t of ["1000", "2000"]) for (const read of [list, count]) await subscribe(read("1", t), tenant);
      none(await costs(hidden, [500, 1500, 2500]));
      some(await costs(own, [1500]));
      // Asked for another's, in a statement of its own and in a function's.
      channel++;
      for (const t of ["1000", "2000"]) for (const read of [list("2", t), count("2", t), `select ${table}_over(2, ${t}) as over`]) await subscribe(read, tenant);
      same(await costs(hidden, [500, 1500, 2500, 700]));
      // And as members of a shared plan's family, whose runs use one scan again: one for her own tenant opens what the next one's may not.
      channel++;
      for (const t of ["1000", "2000", "3000"]) for (const whose of ["1", "2"]) await subscribe(list("$1", "$2"), tenant, [whose, t]);
      for (const n of [4000, 5000]) {
        await sql.query(`update ${table} set secret = $1 + id where tenant = 1`, [n]);
        await bodies();
      }
      same(probed(await costs(hidden, [500, 1500, 2500, 3500, 700])));
    }
  });

  test("hidden rows a scan reads through an index on the statement's own bound cost the worker the same, however many of them pass it", async () => {
    channel++;
    for (const t of [1000, 2000]) await subscribe(`select id, secret from owned where secret > ${t} order by id`, indexed);
    // Past what a query may note of its keys between runs, in transactions of 100 hidden rows each: alone, and beside
    // a row of alice's that each transaction moves into the results, which takes them onto the delta path. Each is
    // delivered before the next commits, so that the worker takes them one at a time and no run of its races the next.
    // Taken in a batch, they can cost a run the worker finds cheaper than probing them (a break), whose snapshot can
    // miss the commit still on its way: only another run answers that one, and so on while they come, runs no count names.
    const many = (mixed: boolean) => async (v: number) => {
      for (let b = 0; b < 45; b++) {
        await sql.query(`do $$ begin update owned set secret = ${v + (b % 2)} where id between ${10001 + b * 100} and ${10100 + b * 100};${mixed ? ` update owned set secret = ${5000 + b} where id = ${1 + b};` : ""} end $$`);
        await bodies();
      }
    };
    same(await costs(many(false), [500, 1500, 2500, 700]));
    // A hidden row's key noted against its bound would show as a run, or as a probe of its own.
    const mixed = await costs(many(true), [500, 600, 1500, 1600, 700, 800]);
    same(probed(mixed));
    assert.ok(mixed[0]!.probes + mixed[0]!.deltas > 0, `alice's rows reach them: ${JSON.stringify(mixed)}`);
  });

  test("a write to a hidden row costs the worker the same, whatever it holds, where the groups of what its policy shows are kept: held groups or not, a value an expression fails on, or a change of nothing the statements read", async (context) => {
    if (ring) return context.skip("counted on logical decoding: on the commit ring no group under a policy is kept");
    channel++;
    // Alice's rows are in buckets 1 to 4, and a write of hers makes the states of bucket 1's group. Bucket 9 is no group of any statement's.
    const statements = [
      "select count(*), sum(secret), max(secret) from tallies",
      "select bucket, count(*), sum(secret) from tallies group by bucket",
      "select bucket, count(*) from tallies where secret > 1500 group by bucket",
      "select bucket, sum(1000 / (secret - 7)) from tallies group by bucket",
      "select b.name, count(*), min(t.secret) from tallies t join buckets b on b.id = t.bucket group by b.name",
      "select t.bucket, count(*) from tallies t join buckets b on b.id = t.bucket and 10 / (t.secret - 7) < 5 group by t.bucket",
      // Groups an expression says, one the hidden row's value would divide by zero in.
      "select secret % 5, count(*) from tallies group by 1",
      "select 1000 / (secret - 7), count(*) from tallies where secret > 1000 group by 1",
      "select b.name, t.bucket % 2, count(*) from tallies t join buckets b on b.id = t.bucket group by 1, 2",
      // A bucket's first row, or its last one gone, is one alice sees: neither a hidden row nor how many share its bucket says so.
      "select b.name, count(*), sum(t.secret) from buckets b left join tallies t on t.bucket = b.id group by b.name",
      "select b.name, count(t.id) from buckets b left join tallies t on t.bucket = b.id and 10 / (t.secret - 7) < 5 group by b.name",
      "select b.name, count(*) from buckets b left join tallies t on t.bucket = b.id where t.id is null group by b.name",
      "select t.bucket, count(b.id) from tallies t left join buckets b on b.id = t.bucket group by t.bucket",
    ];
    for (const text of statements) await subscribe(text);
    const hers = (v: number) => sql.query("update tallies set secret = $1 where id = 4", [v]);
    // Her first write makes the states of her row's groups, and the next move them. A run nothing here asked for lets them go, and hers make them again.
    const mine = await costs(hers, [11, 12, 13]);
    assert.ok(mine.every((g) => g.kept + g.folds > 0 && g.reruns === 0) && mine.some((g) => g.kept > 0), `her own writes move the groups: ${JSON.stringify(mine)}`);
    // The hidden row's value: past a bound, under one, and the one two of the statements divide by zero on.
    same(await costs((v) => sql.query("update tallies set secret = $1 where id = 0", [v]), [500, 1600, 7, 3000, 7, 8]));
    // Its bucket: one whose group is held, one whose group is not, and none of alice's.
    const moved = await costs((v) => sql.query("update tallies set bucket = $1 where id = 0", [v]), [2, 1, 9, 3, 1, 1]);
    same(moved);
    assert.deepEqual([moved[0]!.reruns, moved[0]!.kept, moved[0]!.folds], [0, 0, 0], "and no group is moved or read for it");
    assert.ok(moved[0]!.deltas > 0, "though the write reached every statement");
    // A change of what no statement reads, beside changes of what they do.
    same(await costs((v) => sql.query("update tallies set owner = $1 where id = 0", [`nobody ${v}`]), [1, 1, 2, 2, 3]));
    same(await costs((v) => sql.query("update buckets set id = $1 where owner = 'nobody'", [v]), [0, 9, 0, 0, 9]));
    // Two tables' hidden rows in one commit, that would join each other, or alice's.
    same(await costs((v) => sql.transaction(async (tx) => {
      await tx.query("update buckets set id = $1 where owner = 'nobody'", [v]);
      await tx.query("update tallies set bucket = $1 where id = 0", [v]);
    }), [9, 10, 11, 11]));
    // A table that logs no old row whole, of whose rows the worker remembers what the statement read: a hidden row's change moves no group and reads none, whether or not alice's rows would join it, and however large its value.
    await subscribe("select t.bucket, count(*) from tallies t join labels l on l.id = t.bucket and l.name <> 'label 0' group by t.bucket");
    const named = await costs((v) => sql.query("update labels set name = 'label ' || id % 4 where id = $1", [v]), [9, 3, 9, 3]);
    same(named);
    assert.deepEqual([named[0]!.reruns, named[0]!.probes, named[0]!.kept, named[0]!.folds], [0, 0, 0, 0], JSON.stringify(named));
    const large = "(select string_agg(md5((g * $1)::text), '') from generate_series(1, $1) g)";
    same(await costs((v) => sql.query(`update labels set name = ${large} where id = 9`, [v]), [1, 300, 2, 3000, 3000, 1]));
    same(await costs((v) => sql.query("update labels set owner = $1 where id = 3", [`nobody ${v}`]), [1, 2, 3]));
  });

  test("where it reads no row its role cannot see, a commit that changed nothing is named as before", async () => {
    channel++;
    const note = await subscribe("select id from notes where id = 1");
    const t = await xid(alice, "update notes set body = body + 1 where id = 1");
    const got = ((await bodies()).get(note) ?? []) as { edits: unknown[]; txids: string[] }[];
    assert.deepEqual(got.map(({ edits, txids }) => ({ edits, txids })), [{ edits: [], txids: [t] }]);
  });
});
