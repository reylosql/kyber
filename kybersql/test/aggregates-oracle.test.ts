// Aggregate statements over one table held to fresh runs, write after write (what each write costs is
// aggregates.test.ts's): kept aggregates, group probes alone, and the settings a server starts with. Databases of their
// own, so that the worker's counters count these tests alone. With KYBER_TEST_LIVE also set, watched on that standby of
// the server.
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import { database, type Database, type Live, primaryOnly, skip } from "./aggregates-db.ts";
import { randomFrom, sameAsRun, sleep } from "./helpers.ts";

/** The statements a table's fuzz watches together: scalar and grouped, one and several aggregates, HAVING, a LIMIT, a parameter, and ones that stay on runs. */
const watched = (t: string): [string, unknown[]][] => [
  [`select room, count(*) as c, sum(n) as s, min(who) as lo, max(n) as hi from ${t} where ok group by room order by room`, []],
  [`select count(*) as c, count(n) as cn, sum(amt) as s, avg(n) as a from ${t}`, []],
  [`select who, room, sum(amt) as s, avg(amt) as a, bool_and(ok) as every from ${t} where room < $1 group by who, room order by room, who`, [6]],
  [`select room, count(*) as c from ${t} group by room having count(*) > 100 order by room`, []],
  [`select room, sum(n) as s from ${t} group by room order by s desc nulls last, room limit 5`, []],
  [`select room, count(distinct who) as people, max(n) - min(n) as spread from ${t} group by room order by room`, []],
  [`select who, count(*) filter (where ok) as c, sum(n) filter (where n > 3) as s, var_pop(n) as v from ${t} group by who order by who`, []],
  [`select room, sum(f) as s, string_agg(who, ',' order by id) as l from ${t} where room = $1 group by room order by room`, [3]],
  [`select count(*) as c, min(amt) as lo, max(amt) as hi from ${t} where room = $1`, [4]],
  [`select n, count(*) as c, sum(amt) as s, max(who) as hi from ${t} group by n order by n nulls last`, []],
  [`select n, ok, count(*) as c from ${t} where room < 4 group by n, ok order by n nulls first, ok`, []],
  [`select room, min(price) as lo, max(price) as hi from ${t} group by room order by room`, []],
  [`select price, count(*) as c, sum(n) as s from ${t} where room < 6 group by price order by price`, []],
  [`select room, string_agg(who, ',' order by id) as l, array_agg(n order by id desc) as ns, sum(f order by id) as fs, sum(distinct price) as sp from ${t} where room < 4 group by room order by room`, []],
  [`select distinct room from ${t} order by room`, []],
  [`select distinct who, room from ${t} where ok and room < 6 order by room, who`, []],
  [`select distinct n from ${t} where room > $1 order by n nulls last`, [17]],
  [`select distinct on (room) room, id, who, n from ${t} where ok order by room, n desc nulls last, id`, []],
  [`select distinct on (n) id, room from ${t} where room < 10 order by n nulls first, id desc`, []],
  [`with x as (select room, n, who from ${t} where ok) select room, count(*) as c, max(n) as hi, min(who) as lo from x group by room order by room`, []],
  [`select distinct who from (select who, room from ${t} where room < 8) s order by who`, []],
];

/**
 * Writes of every kind an aggregate meets, each reflected and compared with fresh runs before the next: rows joining a group and leaving one, moving between groups, groups that begin and end, NULLs, numerics of several scales, a text key changed, and transactions that touch a row twice, undo their own insert, or roll a savepoint back. `held`, where given, runs after the last write with every query still open: what must happen to them before they close.
 */
async function fuzz(db: Database, t: string, rounds: number, seed: number, held?: () => Promise<void>) {
  const { sql } = db;
  const random = randomFrom(seed);
  const statements = watched(t);
  const lives: Live[] = [];
  for (const [text, params] of statements) lives.push(await sql.watch(text, params as never));
  const ids = Array.from({ length: 2000 }, (_, i) => i + 1);
  let next = 100_000;
  const amounts = ["0.5", "1.25", "2", "3.100", "0.001", "7.50", "-1.5", "1000000000000.25"];
  const pick = () => ids[random(ids.length)]!;
  const one = (): string[] => {
    const kind = random(12);
    if (kind < 3 || ids.length < 50) {
      const id = next++;
      ids.push(id);
      return [`insert into ${t} values (${id}, ${random(24)}, 'u${random(9)}', ${random(5) === 0 ? "null" : random(20)}, ${amounts[random(amounts.length)]}, ${random(100) / 8}, ${random(6) !== 0})`];
    }
    if (kind === 3) return [`update ${t} set n = ${random(4) === 0 ? "null" : random(30)} where id = ${pick()}`];
    if (kind === 4) return [`update ${t} set room = ${random(24)} where id = ${pick()}`];
    if (kind === 5) return [`update ${t} set amt = ${amounts[random(amounts.length)]}, f = ${random(100) / 8}, price = ${amounts[random(amounts.length)]} where id = ${pick()}`];
    if (kind === 6) return [`update ${t} set ok = not ok where id = ${pick()}`];
    if (kind === 7) return [`update ${t} set who = 'u${random(9)}', room = ${random(24)} where id = ${pick()}`];
    if (kind === 8 || kind === 9) {
      const at = random(ids.length);
      const [id] = ids.splice(at, 1);
      return [`delete from ${t} where id = ${id}`];
    }
    if (kind === 10) {
      // A whole group ends, and some of another.
      const room = 20 + random(4);
      const gone = `delete from ${t} where room = ${room} returning id`;
      return [gone, `update ${t} set n = coalesce(n, 0) + 1 where room = ${random(20)} and id % 50 = ${random(50)}`];
    }
    // A row touched twice, an insert its own transaction takes back, and a savepoint rolled back.
    const id = pick();
    const temp = next++;
    return [`update ${t} set room = ${random(24)} where id = ${id}`, `insert into ${t} values (${temp}, ${random(24)}, 'tmp', 1, 1.5, 0.5, true)`, `update ${t} set n = 5, room = ${random(24)} where id = ${id}`, "savepoint s", `delete from ${t} where room = ${random(20)}`, "rollback to savepoint s", `delete from ${t} where id = ${temp}`];
  };
  const agree = async (what: string) => {
    for (const live of lives) await live.sync({ timeout: 30_000 });
    for (let i = 0; i < lives.length; i++) {
      const [text, params] = statements[i]!;
      await sameAsRun(lives[i]!.data, sql, text, params as never, `${what} (seed ${seed}): ${text}`);
      assert.equal(lives[i]!.repairCount, 0, `${what}: no repair of ${text}`);
    }
  };
  for (let round = 0; round < rounds; round++) {
    // Every so often, what comes after every group was read at once: commits over every group, which bring that read, then every row gone in commits the path takes, so that each group ends, and as many rows back in one commit, which is a run's.
    if (round % 40 === 39) {
      for (let k = 0; k < 6; k++) {
        await sql.query(`update ${t} set n = coalesce(n, 0) + 1 where id % 16 = ${(round + k) % 16}`);
        await agree(`round ${round}, a commit over every group`);
      }
      for (let k = 0; k < 8; k++) {
        await sql.query(`delete from ${t} where id % 8 = ${k}`);
        await agree(`round ${round}, an eighth of the rows gone`);
      }
      const first = next;
      next += 600;
      ids.length = 0;
      for (let id = first; id < next; id++) ids.push(id);
      await sql.query(`insert into ${t} (id, room, who, n, amt, f, price) select g, g % 20, 'u' || (g % 7), g % 13, (g % 5) + 0.5, g * 1.5, (g % 9) / 4.0 from generate_series(${first}, ${next - 1}) g`);
      await agree(`round ${round}, the rows back in one commit`);
    }
    const writes = [...one(), ...(random(4) === 0 ? one() : [])];
    if (writes.length === 1) {
      await sql.query(writes[0]!);
    } else {
      await sql.transaction(async (tx) => {
        for (const w of writes) {
          const rows = await tx.query<{ id: number }>(w);
          // The rows a whole group's delete took are no longer there to pick.
          if (w.includes("returning id")) for (const r of rows) ids.splice(ids.indexOf(r.id), 1);
        }
      });
    }
    for (const live of lives) await live.sync({ timeout: 30_000 });
    for (let i = 0; i < lives.length; i++) {
      const [text, params] = statements[i]!;
      await sameAsRun(lives[i]!.data, sql, text, params as never, `round ${round} (seed ${seed}), after ${writes.join("; ")}: ${text}`);
      assert.equal(lives[i]!.repairCount, 0, `round ${round}: no repair of ${text}`);
    }
  }
  if (held) {
    await held();
    for (let i = 0; i < lives.length; i++) {
      const [text, params] = statements[i]!;
      await sameAsRun(lives[i]!.data, sql, text, params as never, `(seed ${seed}) once held: ${text}`);
      assert.equal(lives[i]!.repairCount, 0, `once held: no repair of ${text}`);
    }
  }
  for (const live of lives) await live.close();
}

describe("aggregates on the delta path, held to fresh runs", { skip: primaryOnly }, () => {
  const db = database("kyber_test_aggregates_kept", {
    // The worker holds its results against runs each second.
    "kyber.delta_check_seconds": 1,
    // What these tests count is the path's own: no change is run on probation, nor a result checked in spare time.
    "kyber.delta_probation": 0,
    "kyber.delta_scrub_share": 0,
    "kyber.rerun_max_share": 25,
  });
  const { server, table, test } = db;
  before(db.create);
  after(db.end);

  for (const identity of ["full", "default", "index"] as const)
    test(`write after write, every state is a fresh run's: replica identity ${identity}`, { timeout: 600_000 }, async () => {
      const t = await table(identity);
      const a = await server();
      // A check comes due a second after a query's first delta, which a fast machine's writes end inside: the queries stay open until the worker has held one against a run.
      await fuzz(db, t, Number(process.env.KYBER_AGG_ROUNDS ?? 120), identity.length, async () => {
        for (const deadline = Date.now() + 20_000; (await server()).delta_checks === a.delta_checks && Date.now() < deadline; ) await sleep(50);
      });
      const b = await server();
      assert.equal(b.delta_mismatches, a.delta_mismatches, "no check found a difference");
      assert.deepEqual(b.off_path_statements, [], "no statement left the path");
      assert.ok(b.deltas > a.deltas && b.maintained + b.folds > a.maintained + a.folds && b.probes > a.probes, "by kept aggregates and by probes");
      assert.ok(b.delta_checks > a.delta_checks, "and checked against runs meanwhile");
      if (identity === "default" && !db.here.ring) assert.ok(b.member_seeds > a.member_seeds, "with each row's group remembered");
      if (identity === "full" || db.here.ring) assert.equal(b.member_seeds, a.member_seeds, "which a row logged whole has no need of");
      if (identity === "full" && !db.here.ring) assert.ok(b.whole_folds > a.whole_folds, "and with every group read at once along the way");
    });
});

describe("aggregates by group probes alone (kyber.delta_aggregates = probe)", { skip }, () => {
  const db = database("kyber_test_aggregates_probe", { "kyber.delta_aggregates": "probe", "kyber.delta_check_seconds": 1, "kyber.delta_probation": 0, "kyber.delta_scrub_share": 0, "kyber.rerun_max_share": 25 });
  before(db.create);
  after(db.end);
  for (const identity of ["full", "default"] as const)
    db.test(`write after write, every state is a fresh run's: replica identity ${identity}`, { timeout: 600_000 }, async () => {
      const t = await db.table(identity);
      await fuzz(db, t, Number(process.env.KYBER_AGG_ROUNDS ?? 120), 7 + identity.length);
      const s = await db.server();
      assert.equal(s.delta_mismatches, 0);
      assert.deepEqual(s.off_path_statements, []);
      assert.ok(s.deltas > 0 && s.probes > 0, "by probes");
      assert.equal(s.maintained + s.folds, 0, "and nothing kept");
    });
});

describe("aggregates under the settings a server starts with: checks and the scrub", { skip }, () => {
  const db = database("kyber_test_aggregates_oracle", { "kyber.delta_check_seconds": 1 });
  before(db.create);
  after(db.end);
  for (const identity of ["full", "default"] as const)
    db.test(`write after write, every state is a fresh run's: replica identity ${identity}`, { timeout: 900_000 }, async () => {
      const t = await db.table(identity);
      await fuzz(db, t, Number(process.env.KYBER_AGG_ROUNDS ?? 120) * 2, 11 + identity.length);
      const s = await db.server();
      assert.equal(s.delta_mismatches, 0, "no check found a difference");
      assert.deepEqual(s.off_path_statements, []);
      assert.ok(s.deltas > 0 && s.maintained + s.folds > 0, "statements went on by kept aggregates");
      assert.ok(s.delta_checks > 0, "and checks held them against runs");
    });
});
