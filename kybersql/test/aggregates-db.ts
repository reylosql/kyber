// What the tests of aggregate statements share: a database of their own with its tables and the worker's figures, and
// the joined tables and the ones under policies that both the tests of what a write costs (aggregates.test.ts) and the
// oracles (aggregates-oracle, aggregates-joins, aggregates-policies) read. The oracles have files of their own so that CI
// runs them beside each other: in one file they took longer than every other test together.
import { Postgres } from "./reference/index.ts";
import { dropWithWorker, liveSkip, ofCounts, sleep, steadyTests } from "./helpers.ts";
import { standbyFor } from "./standby.ts";

export const url = process.env.KYBER_TEST_PG;
export const skip = await liveSkip(url);
const onStandby = Boolean(process.env.KYBER_TEST_LIVE);
export const primaryOnly = skip || (onStandby && "KYBER_TEST_LIVE runs the oracles alone");

export type Server = { preloaded: boolean; queries: number; reruns: number; deltas: number; delta_queries: number; delta_checks: number; delta_mismatches: number; delta_revalidations: number; delta_breaks: number; probes: number; maintained: number; folds: number; member_seeds: number; whole_folds: number; probation_passes: number; probation_failures: number; off_path: number; off_path_statements: { statement: string; why: string }[] };
export type Live = { data: unknown; repairCount: number; sync(options?: { timeout?: number }): Promise<void>; close(): Promise<void> };
export type Identity = "default" | "full" | "index";

/** A database of its own with these settings, its tables, and the worker's figures. */
export function database(name: string, settings: Record<string, string | number>) {
  const admin = new Postgres(url!, { max: 1 });
  const at = url ? Object.assign(new URL(url), { pathname: `/${name}` }).href : "";
  const replica = url ? standbyFor(at) : undefined;
  const sql = new Postgres(at, { max: 4, ...(replica && { watchUrl: replica.url }) });
  const server = async () => JSON.parse(((await (replica?.worker ?? sql).query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as Server;
  const drop = async () => {
    await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${name}' and backend_type = 'kyber worker'`);
    for (let i = 0; i < 100 && (await admin.query(`select 1 from pg_replication_slots where database = '${name}'`)).length > 0; i++) await sleep(50);
    await dropWithWorker(admin, name);
  };
  const create = async () => {
    await drop();
    await admin.query(`create database ${name} template template0`);
    await sql.query("create extension kyber");
    await sql.query("do $$ begin if not exists (select from pg_roles where rolname = 'kyber_agg_reader') then create role kyber_agg_reader; end if; end $$");
    await sql.query("grant usage on schema public to kyber_agg_reader");
    // A patched Postgres hands the worker each commit's rows from its commit ring, old rows whole whatever the replica identity: the worker remembers no row's group there, and matches no read set by key.
    const [{ core, mode }] = (await sql.query<{ core: string; mode: string | null }>("select kyber.core_info() as core, current_setting('kyber.core_mode', true) as mode")) as [{ core: string; mode: string | null }];
    here.ring = JSON.parse(core).core_hooks === true && mode !== "logical";
    for (const [setting, value] of Object.entries(settings)) await sql.query(`alter database ${name} set ${setting} = ${value}`);
    await replica?.replayed(sql);
  };
  const end = async () => {
    try {
      await sql.end();
      await replica?.worker.end();
      await drop();
    } finally {
      await admin.end();
    }
  };
  const here = { ring: false };
  let tables = 0;
  /** A table of its own for a test: 2000 rows in 20 rooms, with a column of each kind an aggregate reads (amt a numeric of any scale, price one of a declared scale), and the replica identity asked for. */
  const table = async (identity: Identity = "default", extra = "") => {
    const t = `agg_${++tables}`;
    // No autovacuum: its message makes a classification stale, which costs one run.
    await sql.query(`create table ${t} (id int primary key, room int not null, who text not null, n int, amt numeric not null, f float8 not null, ok bool not null default true ${extra}, price numeric(20,2) not null default 0) with (autovacuum_enabled = false)`);
    await sql.query(`create index on ${t} (room)`);
    if (identity === "full") await sql.query(`alter table ${t} replica identity full`);
    if (identity === "index") {
      await sql.query(`create unique index ${t}_room_id on ${t} (room, id)`);
      await sql.query(`alter table ${t} replica identity using index ${t}_room_id`);
    }
    await sql.query(`insert into ${t} (id, room, who, n, amt, f, price) select g, g % 20, 'u' || (g % 7), g % 13, (g % 5) + 0.5, g * 1.5, (g % 9) / 4.0 from generate_series(1, 2000) g`);
    await sql.query(`analyze ${t}`);
    await replica?.replayed(sql);
    return t;
  };
  /** A query's subscription is dropped by the worker's next pass: the next statement's counts start without it. One that an attempt left open when it failed (steady) stays, on tables nothing writes to again. */
  const closed = async (live: Live) => {
    const { queries } = await server();
    await live.close();
    for (let i = 0; i < 300 && (await server()).queries >= queries; i++) await sleep(10);
  };
  /**
   * What a write cost, once the result reflects it: runs, changes applied, and which way each group's row came (a probe of the statement, kept states moved, kept states made again from the group's rows, a membership map filled). A cache invalidation the worker took in from anywhere costs the statement one run before it applies changes again, which the worker counts: the write is then made again, by `again`.
   */
  const cost = async (live: Live, write: () => PromiseLike<unknown>, again?: () => PromiseLike<unknown>) => {
    for (let i = 0; ; i++) {
      await live.sync({ timeout: 20_000 });
      const a = await server();
      await (i > 0 && again ? again : write)();
      await live.sync({ timeout: 20_000 });
      const b = await server();
      if (b.delta_revalidations !== a.delta_revalidations && again && i < 4) continue;
      return { reruns: b.reruns - a.reruns, deltas: b.deltas - a.deltas, probes: b.probes - a.probes, kept: b.maintained - a.maintained, folds: b.folds - a.folds, seeds: b.member_seeds - a.member_seeds };
    }
  };
  /**
   * A test of what writes cost, from its start again where one of them cost what says nothing of the path: an invalidation, or the breaker on a loaded machine, sent it to a run; or reads of groups not held had cost what reading every group at once does, as they soon do where a run is cheap beside them, and its turn was that read (a whole fold), which counts neither a group's read nor its move. Such a run leaves the statement's kept aggregates to be made again, by `held` where the test needs them, and every count after it is another. The worker counts each, so an attempt is judged by those counts, whichever way its body reads what a write cost. A body told which attempt it is writes other rows in each, or names its tables for it.
   */
  const steady = async (body: (attempt: number) => Promise<void>, held?: () => Promise<unknown>) => {
    for (let i = 0; ; i++) {
      if (i > 0) await held?.();
      const before = await server();
      try {
        return await body(i);
      } catch (e) {
        const now = await server();
        const moved = (["delta_revalidations", "delta_breaks", "whole_folds"] as const).some((count) => now[count] !== before[count]);
        // Eight attempts: some of these statements read every group at once in one attempt of four.
        if (i === 7 || !moved || !ofCounts(e, now) || now.delta_mismatches > before.delta_mismatches) throw e;
      }
    }
  };
  /** Commits that each reach every group or hundreds, until one's turn reads every group at once (a whole fold), which holds them all, or finds them held: that commit's place, or -1 where none did. */
  const foldWhole = async (live: Live, commit: (i: number) => PromiseLike<unknown>, same: (what: string) => Promise<void>, most = 12) => {
    for (let i = 0; i < most; i++) {
      const a = await server();
      await commit(i);
      await live.sync({ timeout: 30_000 });
      await same(`commit ${i}`);
      const b = await server();
      if (b.whole_folds > a.whole_folds || (b.deltas > a.deltas && b.reruns === a.reruns && b.folds === a.folds && b.probes === a.probes)) return i;
    }
    return -1;
  };
  return { admin, sql, server, create, end, table, closed, cost, steady, foldWhole, here, ...steadyTests(at, replica?.url) };
}

export type Database = ReturnType<typeof database>;

/** Three tables an aggregate joins, messages of users in rooms, their foreign keys cascading, with the replica identity asked for; and the statements a fuzz watches over them. */
let joins = 0;
export async function joined(db: Database, identity: "full" | "default") {
  const { sql } = db;
  const j = `jn_${++joins}`;
  const [u, r, m] = [`${j}_u`, `${j}_r`, `${j}_m`];
  await sql.query(`create table ${u} (id int primary key, name text not null, team int not null, active bool not null default true) with (autovacuum_enabled = false)`);
  await sql.query(`create table ${r} (id int primary key, title text not null, open bool not null default true, owner int references ${u} (id) on delete set null) with (autovacuum_enabled = false)`);
  await sql.query(`create table ${m} (id int primary key, room int references ${r} (id) on delete cascade, user_id int references ${u} (id) on delete cascade, n int, body text) with (autovacuum_enabled = false)`);
  await sql.query(`create index on ${m} (room)`);
  await sql.query(`create index on ${m} (user_id)`);
  await sql.query(`create index on ${r} (owner)`);
  if (identity === "full") for (const t of [u, r, m]) await sql.query(`alter table ${t} replica identity full`);
  await sql.query(`insert into ${u} select g, 'user ' || g, g % 5, g % 7 <> 0 from generate_series(1, 60) g`);
  await sql.query(`insert into ${r} select g, 'room ' || g, g % 6 <> 0, 1 + g % 60 from generate_series(1, 12) g`);
  await sql.query(`insert into ${m} select g, 1 + g % 12, 1 + g % 60, nullif(g % 13, 0), 'm' || g from generate_series(1, 1500) g`);
  await sql.query(`analyze ${u}`);
  await sql.query(`analyze ${r}`);
  await sql.query(`analyze ${m}`);
  await sql.query(`create view ${j}_v as select m.id, m.room, m.n, u.name, u.team from ${m} m join ${u} u on u.id = m.user_id where u.active`);
  await sql.query(`create view ${j}_vv as select v.*, r.title from ${j}_v v join ${r} r on r.id = v.room where r.open`);
  await sql.query(`create view ${j}_vl as select u.team, m.id as message, m.n from ${u} u left join ${m} m on m.user_id = u.id`);
  const statements: [string, unknown[]][] = [
    [`select u.name, count(*) as c, sum(m.n) as s from ${m} m join ${u} u on u.id = m.user_id group by u.name order by u.name`, []], // the many rows are the joined table's
    [`select m.room, count(*) as c, max(u.name) as hi from ${m} m join ${u} u on u.id = m.user_id where u.active group by m.room order by m.room`, []], // and the one row is
    [`select u.team, count(m.id) as c, sum(m.n) as s from ${u} u left join ${m} m on m.user_id = u.id group by u.team order by u.team`, []], // on the side an outer join fills with nulls
    [`select r.title, count(*) as c, sum(m.n) as s from ${m} m join ${u} u on u.id = m.user_id join ${r} r on r.id = m.room where u.active and r.open group by r.title order by r.title`, []], // two joined tables
    [`select u.team, count(*) as c from ${r} r join ${u} u on u.id = r.owner join ${m} m on m.room = r.id where m.n > $1 group by u.team order by u.team`, [3]], // one of them joined through the other
    [`select distinct u.team from ${u} u join ${m} m on m.user_id = u.id where m.n is null order by u.team`, []], // DISTINCT, and a null the WHERE reads
    [`select r.id, count(*) filter (where u.active) as c, min(m.n) as lo from ${r} r join ${m} m on m.room = r.id left join ${u} u on u.id = m.user_id group by r.id having count(*) > 2 order by r.id`, []],
    [`select r.title, count(*) as c from ${r} r join ${m} m on m.room = r.id and m.n between $1 and $2 group by r.title order by c desc, r.title limit 5`, [2, 9]],
    [`select u.team, count(*) as c from ${u} u left join ${m} m on m.user_id = u.id where m.id is null group by u.team order by u.team`, []], // an anti-join
    [`select m.room, r.title, count(*) as c from ${m} m join ${r} r on r.id = m.room group by m.room, r.title order by m.room`, []], // a key of two tables
    [`select team, count(*) as c, sum(n) as s from ${j}_v group by team order by team`, []], // a view that joins
    [`select title, team, count(*) as c, min(n) as lo from ${j}_vv group by title, team order by title, team`, []], // and one over it
    [`select team, count(message) as c, max(n) as hi from ${j}_vl group by team order by team`, []], // and one whose join fills with nulls
    [`with x as (select name, n from ${j}_v where n > $1), y as (select left(name, 6) as who, n from x) select who, count(*) as c, sum(n) as s from y group by who order by who`, [2]],
    [`select n / 4 as band, count(*) as c, sum(n) as s, max(id) as latest from ${m} group by n / 4 order by band`, []], // an expression, null for some
    [`select r.id, r.title, r.open, count(*) as c from ${r} r join ${m} m on m.room = r.id group by r.id order by r.id`, []], // columns the key implies
    [`select m.room % 3 as third, u.team, count(*) filter (where m.n > 5) as c, max(m.n) as hi from ${m} m join ${u} u on u.id = m.user_id group by 1, 2 having count(*) > 1 order by 1, 2`, []],
    [`select distinct u.team * 10 + coalesce(m.n, 0) as mark, r.open from ${m} m join ${u} u on u.id = m.user_id join ${r} r on r.id = m.room where u.active order by 1, 2`, []],
    [`select (select r.title from ${r} r where r.id = m.room) as t, count(*) as c from ${m} m group by 1 order by 1`, []], // a key another table's row says
  ];
  /** Over left joins: the rows a join keeps with no match count too, and a change to the side it fills with nulls takes that row away or brings it back. */
  const outer: [string, unknown[]][] = [
    [`select u.team, count(*) as c, count(m.id) as n, sum(m.n) as s, min(m.n) as lo, max(u.name) as hi from ${u} u left join ${m} m on m.user_id = u.id group by u.team order by u.team`, []],
    [`select u.team, count(*) as c, max(u.name) as hi from ${u} u left join ${m} m on m.user_id = u.id where m.id is null group by u.team order by u.team`, []], // the rows with no match alone
    [`select count(*) as c, count(m.id) as n, sum(m.n) as s from ${u} u left join ${m} m on m.user_id = u.id and m.n > $1 where u.active`, [6]], // one group, and a condition of the null side's own
    [`select r.title, count(*) as c, count(m.id) as n, count(u.id) as known, max(u.name) as hi from ${r} r left join ${m} m on m.room = r.id left join ${u} u on u.id = m.user_id group by r.title order by r.title`, []], // one through the other
    [`select u.team, count(*) as c, count(r.id) as rooms, count(m.id) as n, sum(m.n) as s from ${u} u left join ${r} r on r.owner = u.id left join ${m} m on m.user_id = u.id group by u.team order by u.team`, []], // one beside the other
    [`select u.team, r.open, count(*) as c, sum(m.n) as s from ${m} m join ${u} u on u.id = m.user_id left join ${r} r on r.id = m.room and r.open group by u.team, r.open order by u.team, r.open nulls first`, []], // a key of the null side's
    [`select u.active, count(*) as c, count(m.id) as n, min(m.n) as lo from ${m} m right join ${u} u on u.id = m.user_id and m.n between 2 and 9 and u.active group by u.active order by u.active`, []], // written the other way round, with a condition of each side's
    [`select u.team, count(*) as c, sum(m.id) as s from ${u} u left join ${m} m on (m.n + 1)::bigint = u.id - 1 group by u.team order by u.team`, []], // an equality of two expressions, of two types
    [`select u.team, count(*) as c, count(r.id) as n from ${u} u left join ${r} r on r.open and r.title = 'lobby' group by u.team order by u.team`, []], // no equality: every user matches, or none
    [`select r.title, count(*) as c, count(u.id) as n from ${r} r left join ${u} u on r.title = replace(u.name, 'user', 'room') and u.active group by r.title order by r.title`, []],
    [`select u.team, count(*) as c, max(m.n) as hi from ${u} u left join ${m} m on m.user_id = u.id where m.n is null or m.n > 3 group by u.team having count(m.id) < 200 order by u.team`, []],
    [`select u.team, count(*) as c, count(m.id) as n from ${u} u left join ${m} m on m.user_id = u.id and m.id > u.id * 20 group by u.team order by u.team`, []], // a condition of the pair's: its groups are read again
    [`select distinct u.team from ${u} u left join ${m} m on m.user_id = u.id where m.id is null order by u.team`, []],
    [`select count(*) as c from ${r} r left join ${m} m on m.room = r.id and m.n = 5 left join ${u} u on u.id = r.owner and u.active where m.id is null and u.id is null`, []],
    [`select u.id, u.name, u.active, count(m.id) as n, sum(m.n) as s from ${u} u left join ${m} m on m.user_id = u.id group by u.id order by u.id`, []],
  ];
  return { u, r, m, statements, outer };
}

/**
 * Documents in folders, their tags, and which user sees which folder, under policies a role meets and the tables' owner does not; and the statements a fuzz watches over them as each of three users. A user is a setting, `app.user`.
 */
let shares = 0;
export async function shared(db: Database, identity: "full" | "default") {
  const { sql } = db;
  const s = `sh_${++shares}`;
  const [f, d, g, w] = [`${s}_f`, `${s}_d`, `${s}_g`, `${s}_w`];
  await sql.query(`create table ${f} (id int primary key, title text not null, open bool not null default true) with (autovacuum_enabled = false)`);
  await sql.query(`create table ${d} (id int primary key, folder int references ${f} (id) on delete cascade, owner int not null, n int, at timestamptz not null default '2026-01-01', body text) with (autovacuum_enabled = false)`);
  await sql.query(`create table ${g} (id int primary key, doc int not null references ${d} (id) on delete cascade, tag text not null) with (autovacuum_enabled = false)`);
  await sql.query(`create table ${w} (usr int, folder int, primary key (usr, folder)) with (autovacuum_enabled = false)`);
  await sql.query(`create index on ${d} (folder)`);
  await sql.query(`create index on ${g} (doc)`);
  if (identity === "full") for (const t of [f, d, g]) await sql.query(`alter table ${t} replica identity full`);
  await sql.query(`insert into ${f} select g, 'folder ' || g, g % 6 <> 0 from generate_series(1, 24) g`);
  await sql.query(`insert into ${d} select g, 1 + g % 24, 1 + g % 3, nullif(g % 13, 0), '2026-01-01'::timestamptz + g * interval '7 hours', 'd' || g from generate_series(1, 1500) g`);
  await sql.query(`insert into ${g} select g, 1 + g % 1500, 't' || g % 7 from generate_series(1, 3000) g`);
  await sql.query(`insert into ${w} select 1 + g % 3, 1 + g % 24 from generate_series(1, 24) g on conflict do nothing`);
  // The setting read through a function in SQL, which Postgres inlines, as a host's auth.uid() is.
  await sql.query(`create function ${s}_me() returns int language sql stable as $$ select nullif(current_setting('app.user', true), '')::int $$`);
  await sql.query(`create policy folders on ${f} for select to kyber_agg_reader using (open or id % 5 = 0)`);
  await sql.query(`create policy docs on ${d} for select to kyber_agg_reader using (owner = ${s}_me() or folder in (select folder from ${w} where usr = ${s}_me()))`);
  for (const t of [f, d]) await sql.query(`alter table ${t} enable row level security`);
  await sql.query(`create view ${s}_v as select f.title, d.n from ${d} d join ${f} f on f.id = d.folder where d.n > 2`);
  await sql.query(`grant select on ${f}, ${d}, ${g}, ${w}, ${s}_v to kyber_agg_reader`);
  for (const t of [f, d, g, w]) await sql.query(`analyze ${t}`);
  const statements: [string, unknown[]][] = [
    [`select count(*) as c, sum(n) as s from ${d}`, []], // a badge: one group, of what the user may see
    [`select folder, count(*) as c, sum(n) as s, max(n) as hi from ${d} group by folder order by folder`, []],
    [`select folder, count(*) as c from ${d} where body like $1 group by folder having count(*) > 2 order by c desc, folder limit 5`, ["d1%"]],
    [`select f.title, count(*) as c, min(d.n) as lo from ${d} d join ${f} f on f.id = d.folder group by f.title order by f.title`, []], // two tables under policies
    [`select g.tag, count(*) as c, sum(d.n) as s from ${g} g join ${d} d on d.id = g.doc join ${f} f on f.id = d.folder where f.open group by g.tag order by g.tag`, []],
    [`select distinct d.owner from ${d} d join ${g} g on g.doc = d.id where g.tag = $1 order by d.owner`, ["t3"]],
    [`select folder, count(*) as c from ${d} d where exists (select 1 from ${g} g where g.doc = d.id and g.tag = 't1') group by folder order by folder`, []], // a sub-select of the statement's own
    [`select owner, count(*) filter (where at > date_trunc('day', '2026-02-01 12:00+00'::timestamptz)) as late, count(*) filter (where at::date < '2026-02-01'::date) as early from ${d} group by owner order by owner`, []], // functions that read the time zone
    [`select date_trunc('day', at) as day, count(*) as c, sum(n) as s from ${d} group by 1 order by 1`, []], // and a key that does
    [`select to_char(date_trunc('month', at), 'YYYY-MM TZ') as month, f.title, count(*) as c from ${d} d join ${f} f on f.id = d.folder group by date_trunc('month', at), f.title order by 1, 2`, []],
    [`select f.id, f.title, f.open, count(*) as c from ${f} f join ${d} d on d.folder = f.id group by f.id order by f.id`, []],
    [`select folder in (select folder from ${w} where usr = 1) as theirs, count(*) as c from ${d} group by 1 order by 1`, []], // a key a sub-select says
    [`select title, count(*) as c, max(n) as hi from ${s}_v group by title order by title`, []], // a view, its tables read as its owner reads them
    [`select f.title, count(*) as c, count(d.id) as n, sum(d.n) as s from ${f} f left join ${d} d on d.folder = f.id group by f.title order by f.title`, []], // a folder whose every document is hidden is one with none
    [`select count(*) as c from ${f} f left join ${d} d on d.folder = f.id and d.n > $1 where d.id is null`, [11]],
    [`select d.owner, count(*) as c, count(f.id) as n from ${d} d left join ${f} f on f.id = d.folder left join ${g} g on g.doc = d.id and g.tag = 't2' group by d.owner order by d.owner`, []],
  ];
  return { f, d, g, w, me: `${s}_me`, statements };
}
