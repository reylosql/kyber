// Updates of columns a live query's statement does not read: none of them reaches it, and every other change still does, whatever the log says of an old row. In databases of their own, with no check in spare time, so that a change missed stays missed; in the second, decoding streams every transaction before it commits. KYBER_ORACLE sets the rounds.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { type LiveQuery } from "../src/index.ts";
import { Postgres } from "./reference/index.ts";
import { decodeLogically, dropWithWorker, liveSkip, randomFrom, sameAsRun, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const oracle = Number(process.env.KYBER_ORACLE ?? 0);
const skip = await liveSkip(url);

type Table = { name: string; side: string };
type Live = { text: string; params: number[]; what: string; live: LiveQuery<Record<string, unknown>[]>; client: Pick<Postgres, "query"> };

/** What each statement reads of the table, and each read of its other rows' columns there is. */
const asked = ({ name: t, side: s }: Table): Record<string, string> => ({
  "two columns": `select id, a from ${t} where grp = $1 order by id`,
  "no column but the group": `select count(*)::int as n from ${t} where grp = $1`,
  "sums": `select grp, sum(a)::int as a from ${t} where $1::int is not null group by grp order by grp`,
  "a page by another column": `select id, c from ${t} where $1::int is not null order by b desc, id limit 5`,
  "a join": `select t.id, s.name from ${t} t join ${s} s on s.id = t.b where t.grp = $1 order by t.id`,
  "a sub-select": `select id, (select s.name from ${s} s where s.id = t.b) as name from ${t} t where a > $1 order by id limit 10`,
  "counts by a join": `select s.name, count(*)::int as n from ${t} t join ${s} s on s.id = t.b where t.a >= $1 group by s.name order by s.name`,
  "every column": `select * from ${t} where grp = $1 order by id`,
  "a generated column": `select id, g from ${t} where grp = $1 order by id`,
  "a long column": `select id, md5(d) as d from ${t} where grp = $1 order by id`,
  "a function's query": `select id, ${t}_a(id) as a from ${t} where grp = $1 order by id`,
  "a view": `select id, c from ${t}_view where id > $1 order by id`,
  "the row's place": `select id, ctid::text as place from ${t} where grp = $1 order by id`,
  "a window": `select id, rank() over (partition by grp order by a, id)::int as r from ${t} where $1::int is not null order by id`,
  "either table": `select id from ${t} where a = $1 union all select id + 100000 from ${s} where name = 'n' || $1 order by id`,
});

/** How an update says which row it changed. */
const identities: Record<string, string> = {
  "its primary key": "default",
  "another unique index": "using index $_ext",
  "whole rows": "full",
  "nothing": "nothing",
};

for (const streamed of [false, true])
  describe(`updates of columns no statement reads${streamed ? ", streamed before they commit" : ""}`, { skip }, () => {
    const name = streamed ? "kyber_test_columns_streamed" : "kyber_test_columns";
    const db = url ? Object.assign(new URL(url), { pathname: `/${name}` }).href : "";
    const admin = new Postgres(url!, { max: 1 });
    const sql = new Postgres(db, { max: 6 });
    let version = 0;
    const server = async () => JSON.parse(((await sql.query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as { worker: number; checks: number; probes: number; reruns: number; delta_mismatches: number };
    const drop = async () => {
      await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${name}' and backend_type = 'kyber worker'`);
      for (let i = 0; i < 100 && (await admin.query(`select 1 from pg_replication_slots where database = '${name}' and active`)).length > 0; i++) await sleep(50);
      await dropWithWorker(admin, name);
    };
    before(async () => {
      await drop();
      version = Number((await admin.query<{ v: string }>("select current_setting('server_version_num') as v"))[0]!.v);
      await admin.query(`create database ${name} template template0`);
      await sql.query("create extension kyber");
      await decodeLogically(sql, admin, name);
      await sql.query(`alter database ${name} set kyber.delta_scrub_share = 0`);
      await sql.query(`alter database ${name} set kyber.delta_check_seconds = 3600`);
      await sql.query(`alter database ${name} set kyber.rerun_max_share = 100`);
      if (streamed && version >= 160000) await sql.query(`alter database ${name} set debug_logical_replication_streaming = immediate`);
      await sql.query("do $$ begin if not exists (select from pg_roles where rolname = 'kyber_columns') then create role kyber_columns nologin; end if; end $$");
      await sql.query("grant usage on schema public to kyber_columns");
    });
    after(async () => {
      try {
        await sql.end();
        await drop();
      } finally {
        await admin.end();
      }
    });

    let tables = 0;
    const rows = 60;
    const long = (n: number | string) => `(select string_agg(md5(i::text || ${n}), '') from generate_series(1, 120) i)`;
    const pair = async (identity: string, unlogged = false): Promise<Table> => {
      const n = ++tables;
      const t = { name: `t_${n}`, side: `s_${n}` };
      await sql.query(`create ${unlogged ? "unlogged " : ""}table ${t.name} (id int primary key, ext int not null, a int, b int, c text, d text, grp int, g int generated always as (a * 2) stored, hidden boolean not null default false, touched int not null default 0)`);
      await sql.query(`alter table ${t.name} alter d set storage external`);
      await sql.query(`create unique index ${t.name}_ext on ${t.name} (ext)`);
      await sql.query(`create index on ${t.name} (grp) where not hidden`);
      await sql.query(`create index on ${t.name} (grp)`);
      await sql.query(`create table ${t.side} (id int primary key, name text, note text)`);
      await sql.query(`insert into ${t.side} select i, 'n' || i % 4, '' from generate_series(0, 5) i`);
      await sql.query(`insert into ${t.name} (id, ext, a, b, c, d, grp) select i, 1000 + i, i % 4, i % 6, 'c' || i % 3, ${long("(i % 3)::text")}, i % 3 from generate_series(1, ${rows}) i`.replaceAll("generate_series(1, 120) i", "generate_series(1, 120) k").replaceAll("md5(i::text ||", "md5(k::text ||"));
      await sql.query(`analyze ${t.name}, ${t.side}`);
      if (unlogged) await sql.query(`select kyber.track('${t.name}')`);
      else await sql.query(`alter table ${t.name} replica identity ${identity.replace("$", t.name)}`);
      await sql.query(`create function ${t.name}_a(int) returns int language plpgsql stable as $$ begin return (select a from ${t.name} where id = $1); end $$`);
      await sql.query(`create view ${t.name}_view as select id, c from ${t.name} where a <> 3`);
      await sql.query(`grant select on ${t.name}, ${t.side} to kyber_columns`);
      return t;
    };
    const watchAll = async (t: Table) => {
      const lives: Live[] = [];
      for (const [form, text] of Object.entries(asked(t)))
        for (const param of [0, 1]) lives.push({ text, params: [param], what: `${form}, for ${param}`, client: sql, live: await sql.watch(text, [param]) });
      return lives;
    };
    const compare = async (lives: Live[], when: string) => {
      for (const { text, params, what, live, client } of lives) {
        await live.sync();
        await sameAsRun(live.data, client, text, params, `${when}: ${what}`);
      }
    };
    /** The checks, probes and runs a write costs, once the write before it has been taken in. */
    const cost = async (lives: Live[], write: string) => {
      for (const { live } of lives) await live.sync();
      const before = await server();
      await sql.query(write);
      for (const { live } of lives) await live.sync();
      const after = await server();
      return { checks: after.checks - before.checks, work: after.probes - before.probes + after.reruns - before.reruns };
    };

    for (const [how, identity] of [...Object.entries(identities), ["an unlogged table's trigger", "unlogged"] as const])
      test(`a table whose updates say the row by ${how}: every change delivers what a run returns`, async () => {
        const t = await pair(identity, identity === "unlogged");
        const rand = randomFrom(Number(process.env.KYBER_ORACLE_SEED ?? 5) + tables);
        const lives = await watchAll(t);
        await compare(lives, "at first");
        const { worker } = await server();
        const { name: n, side } = t;
        // A few rows take most of the writes, so that most updates find the row's last one.
        const id = () => (rand(3) ? 1 + rand(6) : 1 + rand(rows));
        const set = [() => `touched = touched + 1`, () => `a = ${rand(4)}`, () => `b = ${rand(6)}`, () => `c = 'c${rand(3)}'`, () => `c = null`, () => `d = ${long(`'${rand(3)}'`)}`, () => `d = 'short${rand(2)}'`, () => `grp = ${rand(3)}`, () => `hidden = ${rand(2) === 0}`, () => `a = a`];
        const write = (): string => {
          switch (rand(14)) {
            case 0: return `delete from ${n} where id = ${id()}`;
            case 1:
            case 2: {
              const i = id();
              return `insert into ${n} (id, ext, a, b, c, d, grp) values (${i}, ${1000 + i}, ${rand(4)}, ${rand(6)}, 'c${rand(3)}', 'new', ${rand(3)}) on conflict do nothing`;
            }
            case 3: {
              const i = id();
              return `update ${n} set id = ${i} where id = ${id()} and not exists (select from ${n} where id = ${i})`;
            }
            case 4: {
              const i = 1000 + id();
              return `update ${n} set ext = ${i} where id = ${id()} and not exists (select from ${n} where ext = ${i})`;
            }
            case 5: return `begin update ${n} set ${set[rand(set.length)]!()} where id = ${id()}; raise 'undone'; exception when raise_exception then null; end`;
            case 6: return `update ${side} set note = note || 'x' where id = ${rand(6)}`;
            case 7: return `update ${side} set name = 'n${rand(4)}' where id = ${rand(6)}`;
            case 8: return `update ${n} set touched = touched + 1 where grp = ${rand(3)}`;
            default: return `update ${n} set ${[...new Set([set[rand(set.length)]!(), set[rand(set.length)]!()].map((s) => s))].filter((s, i, all) => all.findIndex((o) => o.split(" ")[0] === s.split(" ")[0]) === i).join(", ")} where id = ${id()}`;
          }
        };
        // What can change a row with nothing decoded of it, or say the next change of it another way.
        const ddl = [
          () => [`alter table ${n} alter touched type int using touched + 1`],
          () => [`alter table ${n} alter b type int using (b + 1) % 6`],
          () => [`alter table ${n} alter b type int using (b + 1) % 6`, `update ${n} set b = (b + 5) % 6 where id < 4`],
          () => [`vacuum full ${n}`],
          ...(identity === "unlogged" ? [] : [() => [`alter table ${n} replica identity nothing`, `delete from ${n} where id in (2, 4)`, `update ${n} set a = 3 - a, touched = 0`, `alter table ${n} replica identity ${identity.replace("$", n)}`]]),
        ];
        const rounds = Math.max(60, oracle * 4);
        for (let round = 0; round < rounds; round++) {
          const writes = rand(12) ? Array.from({ length: 1 + rand(4) }, write) : ddl[rand(ddl.length)]!();
          const together = !writes[0]!.startsWith("vacuum") && rand(2);
          if (together) await sql.query(`do $do$ begin ${writes.join("; ")}; end $do$`);
          else for (const w of writes) await sql.query(w.startsWith("begin ") ? `do $do$ begin ${w}; end $do$` : w);
          await compare(lives, `round ${round}, after ${writes.join("; ")}${together ? " together" : ""}`);
        }
        for (const { live, what } of lives) assert.equal(live.repairCount, 0, what);
        const end = await server();
        assert.equal(end.delta_mismatches, 0);
        assert.equal(end.worker, worker, "the worker lived through it");
        await Promise.all(lives.map(({ live }) => live.close()));
      });

    test("a row's second update of a column nobody reads costs nothing, and one of a column somebody reads costs its readers", { skip: streamed && "a change not yet committed is not kept" }, async () => {
      for (const identity of ["default", "using index $_ext", "full", "unlogged"]) {
        const t = await pair(identity, identity === "unlogged");
        const read = asked(t);
        const lives: Live[] = [];
        for (const form of ["two columns", "no column but the group", "sums", "a page by another column", "a join", "a function's query", "a view"]) lives.push({ text: read[form]!, params: [1], what: form, client: sql, live: await sql.watch(read[form]!, [1]) });
        await cost(lives, `update ${t.name} set touched = 1 where id = 4`);
        assert.deepEqual(await cost(lives, `update ${t.name} set touched = 2, hidden = not hidden where id = 4`), { checks: 0, work: 0 }, `${identity}: columns nobody reads`);
        assert.deepEqual(await cost(lives, `update ${t.name} set a = a, b = b, c = c, d = d, grp = grp, touched = 3 where id = 4`), { checks: 0, work: 0 }, `${identity}: every column as it was but one nobody reads`);
        assert.ok((await cost(lives, `update ${t.name} set c = 'other' where id = 4`)).checks <= 2 * 2, `${identity}: a column two of them read`);
        await cost(lives, `update ${t.side} set note = 'x' where id = 4`);
        assert.deepEqual(await cost(lives, `update ${t.side} set note = 'y' where id = 4`), { checks: 0, work: 0 }, `${identity}: a joined row's column nobody reads`);
        await compare(lives, identity);
        await Promise.all(lives.map(({ live }) => live.close()));
      }
    });

    test("a column added, dropped and added again is read as the table has it", { skip: streamed && "the same as committed" }, async () => {
      const t = await pair("default");
      const read = asked(t);
      const lives: Live[] = [];
      for (const form of ["two columns", "a page by another column", "a join", "a function's query"]) lives.push({ text: read[form]!, params: [1], what: form, client: sql, live: await sql.watch(read[form]!, [1]) });
      for (const ddl of [`add column more int default 3`, `drop column touched`, `add column touched int not null default 5`, `drop column more`]) {
        await sql.query(`update ${t.name} set hidden = not hidden, c = 'before' where id in (1, 4)`);
        await sql.query(`alter table ${t.name} ${ddl}`);
        for (const set of [`hidden = not hidden`, `c = 'after'`, `a = (a + 1) % 4`, `b = (b + 1) % 6`, `a = (a + 3) % 4, b = (b + 5) % 6`, `grp = 1 - grp`]) {
          await sql.query(`update ${t.name} set ${set} where id in (1, 4)`);
          await compare(lives, `${ddl}, then ${set}`);
        }
      }
      await Promise.all(lives.map(({ live }) => live.close()));
    });

    test("a row's old version is what its table holds, whatever last wrote it and whatever was undone", async () => {
      const t = await pair("default");
      const read = asked(t);
      const lives: Live[] = [];
      for (const form of ["two columns", "a page by another column", "a join"]) lives.push({ text: read[form]!, params: [1], what: form, client: sql, live: await sql.watch(read[form]!, [1]) });
      const undone = (write: string) => `do $do$ begin begin ${write}; raise 'undone'; exception when raise_exception then null; end; end $do$`;
      const to = (b: number) => `update ${t.name} set b = ${b} where id = 4`;
      // Each ends in an update to what `b` was, or was to be, before the step that left no change of it, or one undone.
      const turns: string[][] = [
        [to(1), undone(to(2)), to(2)],
        [to(1), `alter table ${t.name} alter b type int using b + 1`, to(1)],
        [to(1), `delete from ${t.name} where id = 4`, `insert into ${t.name} (id, ext, a, b, c, d, grp) values (4, 1004, 1, 2, 'c', 'd', 1)`, to(1)],
        [to(1), `update ${t.name} set id = 104 where id = 4`, `update ${t.name} set id = 4, b = 2 where id = 104`, to(1)],
        [to(1), `alter table ${t.name} replica identity nothing`, `update ${t.name} set b = 2 where id = 4`, `alter table ${t.name} replica identity default`, to(1)],
        [to(1), `truncate ${t.name}`, `insert into ${t.name} (id, ext, a, b, c, d, grp) values (4, 1004, 1, 2, 'c', 'd', 1), (7, 1007, 2, 0, 'c', 'd', 1)`, to(1)],
        [to(1), `do $do$ begin ${to(2)}; ${to(1)}; ${to(2)}; end $do$`, to(1), to(2)],
      ];
      for (const turn of [...turns, ...turns])
        for (const step of turn) {
          await sql.query(step);
          await compare(lives, `${turn.join("; ")}, at ${step}`);
        }
      // A long value comes whole in the change that writes it, and not at all in one that leaves it.
      lives.push({ text: read["a long column"]!, params: [1], what: "a long column", client: sql, live: await sql.watch(read["a long column"]!, [1]) });
      for (const n of [1, 2, 1]) {
        await sql.query(`update ${t.name} set d = ${long(`'${n}'`)} where id = 4`);
        await compare(lives, `long value ${n}`);
        await sql.query(`update ${t.name} set touched = touched + 1 where id = 4`);
        await sql.query(`update ${t.name} set d = ${long(`'${n + 3}'`)}, touched = 0 where id = 4`);
        await sql.query(`update ${t.name} set d = ${long(`'${n + 4}'`)}, touched = 0 where id = 4`);
        await compare(lives, `long value ${n + 4}`);
      }
      // A column nobody read while it changed, and somebody reads by the time it changes back.
      const touch = (n: number) => `update ${t.name} set touched = ${n} where id = 4`;
      for (const step of [`update ${t.name} set touched = 1, a = (a + 1) % 4 where id = 4`, touch(2)]) await sql.query(step);
      await compare(lives, "touched");
      const text = `select id, touched from ${t.name} where grp = $1 order by id`;
      lives.push({ text, params: [1], what: "a new reader", client: sql, live: await sql.watch(text, [1]) });
      await sql.query(touch(1));
      await compare(lives, "touched back");
      await Promise.all(lives.map(({ live }) => live.close()));
    });

    test("a column only a policy reads is read, where the plan shows it nowhere", async () => {
      const t = await pair("default");
      await sql.query(`alter table ${t.name} enable row level security`);
      await sql.query(`create policy shown on ${t.name} using (not hidden)`);
      // The index left holds no hidden row, so a scan of it has nothing to ask of the column.
      await sql.query(`drop index ${t.name}_grp_idx1`);
      const text = `select id, a from ${t.name} where grp = $1 order by id`;
      for (const settings of [{ enable_seqscan: "off", enable_bitmapscan: "off" }, { enable_seqscan: "off", enable_indexscan: "off" }, { enable_indexscan: "off", enable_bitmapscan: "off" }] as Record<string, string>[]) {
        const client = sql.as({ role: "kyber_columns", settings });
        const plan = (await client.query<Record<string, string>>(`explain (costs off) ${text.replace("$1", "1")}`)).map((r) => Object.values(r)[0]).join("\n");
        assert.equal(plan.includes("hidden"), settings.enable_indexscan === "off", plan);
        const lives: Live[] = [{ text, params: [1], what: JSON.stringify(settings), client, live: await client.watch(text, [1]) }];
        for (const hidden of [true, false, true, false]) {
          await sql.query(`update ${t.name} set touched = touched + 1 where id = 4`);
          await sql.query(`update ${t.name} set hidden = ${hidden} where id = 4`);
          await compare(lives, `hidden = ${hidden}`);
        }
        await Promise.all(lives.map(({ live }) => live.close()));
      }
    });

    test("a row read whole, or by its place or version, is read by every column", async () => {
      const t = await pair("default");
      for (const value of ["t::text", "to_json(t)::text", "ctid::text", "xmin::text"]) {
        const text = `select id, ${value} as v from ${t.name} t where grp = $1 order by id`;
        const lives: Live[] = [{ text, params: [1], what: value, client: sql, live: await sql.watch(text, [1]) }];
        for (let i = 0; i < 4; i++) {
          await sql.query(`update ${t.name} set touched = touched + 1 where id = 4`);
          await compare(lives, `touched, time ${i}`);
        }
        await Promise.all(lives.map(({ live }) => live.close()));
      }
    });

    test("the rows of a partition, and of a table past the columns a read set can name, are read by every column", async () => {
      await sql.query(`create table parts_${tables} (id int primary key, a int, touched int) partition by range (id)`);
      await sql.query(`create table parts_${tables}_1 (touched int, a int, id int primary key)`);
      await sql.query(`alter table parts_${tables} attach partition parts_${tables}_1 for values from (0) to (100)`);
      await sql.query(`create table wide_${tables} (id int primary key, ${Array.from({ length: 300 }, (_, i) => `c${i} int`).join(", ")})`);
      for (const [table, column] of [[`parts_${tables}`, "a"], [`wide_${tables}`, "c290"]] as const) {
        await sql.query(`insert into ${table} (id, ${column}) values (1, 0), (2, 0)`);
        const text = `select id, ${column} from ${table} where id < $1 order by id`;
        const lives: Live[] = [{ text, params: [50], what: table, client: sql, live: await sql.watch(text, [50]) }];
        for (let i = 1; i < 6; i++) {
          await sql.query(`update ${table} set ${column} = ${i} where id = 1`);
          await compare(lives, `${column} = ${i}`);
        }
        await Promise.all(lives.map(({ live }) => live.close()));
      }
      tables++;
    });
  });
