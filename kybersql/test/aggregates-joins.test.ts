// Aggregate statements over joins held to fresh runs, write after write to every table (what each write costs is
// aggregates.test.ts's). A database of their own, so that the worker's counters count these tests alone.
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import { database, type Database, joined, type Live, primaryOnly } from "./aggregates-db.ts";
import { randomFrom, sameAsRun } from "./helpers.ts";

/**
 * Writes to every table of a join, each reflected and compared with fresh runs before the next: a row of the many joining a group and leaving one, a parent renamed, moved, hidden by the WHERE and shown again, parents and children made and deleted, a delete that cascades from one joined table into another, nulls in the columns the joins read, and transactions that write several of the tables at once.
 */
async function joinFuzz(db: Database, identity: "full" | "default", rounds: number, seed: number, over: "statements" | "outer" = "statements") {
  const { sql } = db;
  const { u, r, m, [over]: statements } = await joined(db, identity);
  // Three that read the messages of a few users alone, by index once the messages fill more pages.
  await sql.query(`alter table ${m} set (fillfactor = 10)`);
  await sql.query(`vacuum (full, analyze) ${m}`);
  statements.push(
    [`select m.room, count(*) as c, sum(m.n) as s from ${m} m join ${u} u on u.id = m.user_id where u.name = $1 group by m.room order by m.room`, ["same"]],
    over === "outer"
      ? [`select u.team, count(*) as c, count(m.id) as n, sum(m.n) as s from ${u} u left join ${m} m on m.user_id = u.id where u.name = $1 group by u.team order by u.team`, ["same"]]
      : [`select u.id, (select count(*) from ${m} m where m.user_id = u.id) as c from ${u} u where u.name = $1 order by u.id`, ["same"]],
    [`select u.id, m.id as message, m.n from ${u} u left join ${m} m on m.user_id = u.id where u.name = $1 order by u.id, m.id`, ["same"]],
  );
  const random = randomFrom(seed);
  const lives: Live[] = [];
  for (const [text, params] of statements) lives.push(await sql.watch(text, params as never));
  const users = Array.from({ length: 60 }, (_, i) => i + 1);
  const rooms = Array.from({ length: 12 }, (_, i) => i + 1);
  let next = 10_000;
  const of = (ids: number[]) => ids[random(ids.length)]!;
  const message = () => 1 + random(next > 10_000 && random(3) === 0 ? next : 1500);
  const one = (): string => {
    const kind = random(20);
    if (kind < 4) return `insert into ${m} values (${next++}, ${random(8) === 0 ? "null" : of(rooms)}, ${random(8) === 0 ? "null" : of(users)}, ${random(5) === 0 ? "null" : random(14)}, 'x')`;
    if (kind === 4) return `update ${m} set n = ${random(4) === 0 ? "null" : random(14)} where id = ${message()}`;
    if (kind === 5) return `update ${m} set user_id = ${random(6) === 0 ? "null" : of(users)} where id = ${message()}`;
    if (kind === 6) return `update ${m} set room = ${random(6) === 0 ? "null" : of(rooms)} where id = ${message()}`;
    if (kind === 7) return `update ${m} set body = body || '.' where id = ${message()}`;
    if (kind === 8) return `delete from ${m} where id = ${message()}`;
    if (kind === 9) return `update ${u} set name = '${random(3) === 0 ? "same" : `user ${random(1000)}`}' where id = ${of(users)}`;
    if (kind === 10) return `update ${u} set team = ${random(6)} where id = ${of(users)}`;
    if (kind === 11) return `update ${u} set active = not active where id = ${of(users)}`;
    if (kind === 12) return `update ${r} set title = '${random(3) === 0 ? "lobby" : `room ${random(1000)}`}' where id = ${of(rooms)}`;
    if (kind === 13) return `update ${r} set open = not open where id = ${of(rooms)}`;
    if (kind === 14) return `update ${r} set owner = ${random(5) === 0 ? "null" : of(users)} where id = ${of(rooms)}`;
    if (kind === 15) {
      const id = next++;
      users.push(id);
      return `insert into ${u} values (${id}, 'user ${id}', ${random(6)}, ${random(4) !== 0})`;
    }
    if (kind === 16) {
      const id = next++;
      rooms.push(id);
      return `insert into ${r} values (${id}, 'room ${id}', ${random(4) !== 0}, ${of(users)})`;
    }
    // A parent goes, and its messages with it: two joined tables lose rows in one commit.
    if (kind === 17 && users.length > 20) return `delete from ${u} where id = ${users.splice(random(users.length), 1)[0]}`;
    if (kind === 18 && rooms.length > 6) return `delete from ${r} where id = ${rooms.splice(random(rooms.length), 1)[0]}`;
    return `update ${m} set user_id = ${of(users)}, room = ${of(rooms)}, n = ${random(14)} where id = ${message()}`;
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
    // Halfway, no index finds a value's matches any more: what a left join's change asks of the table is asked of all of it at once.
    if (over === "outer" && round === rounds >> 1) for (const index of [`${m}_user_id_idx`, `${m}_room_idx`, `${r}_owner_idx`]) await sql.query(`drop index ${index}`);
    // Every so often, what comes after every group was read at once: commits over every group, then every one of the many rows gone in commits the path takes, so that each group ends, and rows back for many groups in one commit.
    if (round % 50 === 49) {
      for (let k = 0; k < 6; k++) {
        await sql.query(`update ${m} set n = coalesce(n, 0) + 1 where id % 16 = ${(round + k) % 16}`);
        await agree(`round ${round}, a commit over every group`);
      }
      for (let k = 0; k < 8; k++) {
        await sql.query(`delete from ${m} where id % 8 = ${k}`);
        await agree(`round ${round}, an eighth of the messages gone`);
      }
      await sql.query(`insert into ${m} select ${next} + row_number() over (), r.id, u.id, (r.id + u.id) % 13, 'm' from (select id from ${r} order by id limit 8) r, (select id from ${u} order by id limit 40) u`);
      next += 400;
      await agree(`round ${round}, messages back in one commit`);
    }
    // A message moves while its user is out of the last three results, which hear nothing of it. The user comes into them, and the message moves again or goes.
    if (random(6) === 0) {
      const [id, to] = [message(), of(users)];
      const visit = [`update ${m} set room = ${of(rooms)}, user_id = ${to} where id = ${id}`, `update ${u} set name = 'same' where id = ${to}`, random(2) === 0 ? `delete from ${m} where id = ${id}` : `update ${m} set room = ${of(rooms)}, user_id = ${of(users)} where id = ${id}`];
      for (const write of visit) {
        await sql.query(write);
        await agree(`round ${round}, after ${write}`);
      }
      await sql.query(`update ${u} set name = 'user ' || id where id = ${to}`);
    }
    const writes = Array.from({ length: random(3) === 0 ? 2 + random(4) : 1 }, one);
    if (writes.length === 1) await sql.query(writes[0]!);
    else
      await sql.transaction(async (tx) => {
        for (const w of writes) await tx.query(w);
      });
    await agree(`round ${round}, after ${writes.join("; ")}`);
  }
  for (const live of lives) await live.close();
}

describe("aggregates over joins, held to fresh runs", { skip: primaryOnly }, () => {
  const db = database("kyber_test_aggregates_joins", {
    // The worker holds its results against runs each second.
    "kyber.delta_check_seconds": 1,
    // What these tests count is the path's own: no change is run on probation, nor a result checked in spare time.
    "kyber.delta_probation": 0,
    "kyber.delta_scrub_share": 0,
    "kyber.rerun_max_share": 25,
  });
  const { server, test } = db;
  before(db.create);
  after(db.end);

  for (const identity of ["full", "default"] as const)
    test(`aggregates over joins, write after write to every table, every state is a fresh run's: replica identity ${identity}`, { timeout: 600_000 }, async () => {
      const a = await server();
      await joinFuzz(db, identity, Number(process.env.KYBER_AGG_ROUNDS ?? 150), Number(process.env.KYBER_AGG_SEED ?? identity.length + 40));
      const b = await server();
      assert.equal(b.delta_mismatches, a.delta_mismatches, "no check found a difference");
      assert.deepEqual(b.off_path_statements, [], "no statement left the path");
      assert.ok(b.deltas > a.deltas && b.probes > a.probes, "by probes of the groups each change reached");
      if (!db.here.ring) assert.ok(b.maintained > a.maintained && b.folds > a.folds, "and by groups kept over the joins, moved by join rows and read where they were not held");
      if (identity === "full" && !db.here.ring) assert.ok(b.whole_folds > a.whole_folds, "with every group read at once along the way");
      if (identity === "default" && !db.here.ring) assert.ok(b.member_seeds > a.member_seeds, "with the columns the joins read remembered for each row");
      if (identity === "full" || db.here.ring) assert.equal(b.member_seeds, a.member_seeds, "which a row logged whole has no need of");
    });

  for (const identity of ["full", "default"] as const)
    test(`aggregates over left joins, write after write to every table, every state is a fresh run's: replica identity ${identity}`, { timeout: 600_000 }, async () => {
      const a = await server();
      await joinFuzz(db, identity, Number(process.env.KYBER_AGG_ROUNDS ?? 150), Number(process.env.KYBER_AGG_SEED ?? identity.length + 90), "outer");
      const b = await server();
      assert.equal(b.delta_mismatches, a.delta_mismatches, "no check found a difference");
      assert.deepEqual(b.off_path_statements, [], "no statement left the path");
      if (!db.here.ring) assert.ok(b.maintained > a.maintained && b.folds > a.folds, "by groups moved by join rows, null rows among them, and read where they were not held");
    });
});
