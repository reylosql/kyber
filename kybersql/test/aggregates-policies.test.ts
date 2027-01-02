// Aggregate statements over tables under policies, held to fresh runs by the same user, write after write (what each
// write costs is aggregates.test.ts's). A database of their own, so that the worker's counters count these tests alone.
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import { database, type Database, type Live, primaryOnly, shared } from "./aggregates-db.ts";
import { randomFrom, sameAsRun } from "./helpers.ts";

/** Writes to each of those tables, each state compared after it with a fresh run by the same user, the owner's too. */
async function sharedFuzz(db: Database, identity: "full" | "default", rounds: number, seed: number) {
  const { sql } = db;
  const { f, d, g, w, statements } = await shared(db, identity);
  const random = randomFrom(seed);
  const readers = [sql, ...["1", "2"].map((user) => sql.as({ role: "kyber_agg_reader", settings: { "app.user": user, TimeZone: user === "1" ? "Asia/Tokyo" : "America/New_York" } }))];
  const lives: { live: Live; reader: (typeof readers)[number]; text: string; params: unknown[] }[] = [];
  for (const reader of readers) for (const [text, params] of statements) lives.push({ live: (await reader.watch(text, params as never)) as Live, reader, text, params });
  let next = 10_000;
  const doc = () => 1 + random(next > 10_000 && random(3) === 0 ? next : 1500);
  const folder = () => 1 + random(24);
  const one = (): string => {
    const kind = random(16);
    if (kind < 3) return `insert into ${d} values (${next++}, ${folder()}, ${1 + random(3)}, ${random(5) === 0 ? "null" : random(14)}, '2026-01-20'::timestamptz + ${random(40)} * interval '13 hours', 'd${random(30)}')`;
    if (kind === 3) return `insert into ${g} select ${next++}, id, 't${random(7)}' from ${d} where id = ${doc()}`;
    if (kind === 4) return `update ${d} set n = ${random(4) === 0 ? "null" : random(14)} where id = ${doc()}`;
    if (kind === 5) return `update ${d} set owner = ${1 + random(3)} where id = ${doc()}`; // out of one user's sight, and into another's
    if (kind === 6) return `update ${d} set folder = ${folder()} where id = ${doc()}`;
    if (kind === 7) return `update ${d} set body = 'd${random(30)}', at = at + interval '1 day' where id = ${doc()}`;
    if (kind === 8) return `delete from ${d} where id = ${doc()}`;
    if (kind === 9) return `update ${f} set open = not open where id = ${folder()}`;
    if (kind === 10) return `update ${f} set title = 'folder ${random(30)}' where id = ${folder()}`;
    if (kind === 11) return `update ${g} set tag = 't${random(7)}' where id = ${1 + random(3000)}`;
    if (kind === 12) return `delete from ${g} where id = ${1 + random(3000)}`;
    if (kind === 13) return `insert into ${w} values (${1 + random(2)}, ${folder()}) on conflict do nothing`; // a table a policy reads, not one the statement does
    if (kind === 14) return `delete from ${w} where usr = ${1 + random(2)} and folder = ${folder()}`;
    return `update ${d} set owner = ${1 + random(3)}, folder = ${folder()}, n = ${random(14)} where id % 97 = ${random(97)}`;
  };
  for (let round = 0; round < rounds; round++) {
    // Halfway, no index finds a folder's documents or a document's tags any more, as in joinFuzz.
    if (round === rounds >> 1) for (const index of [`${d}_folder_idx`, `${g}_doc_idx`]) await sql.query(`drop index ${index}`);
    const writes = Array.from({ length: random(3) === 0 ? 2 + random(4) : 1 }, one);
    if (writes.length === 1) await sql.query(writes[0]!);
    else
      await sql.transaction(async (tx) => {
        for (const write of writes) await tx.query(write);
      });
    for (const { live } of lives) await live.sync({ timeout: 30_000 });
    for (const [i, { live, reader, text, params }] of lives.entries()) {
      await sameAsRun(live.data, reader, text, params as never, `round ${round} (seed ${seed}), reader ${Math.floor(i / statements.length)}, after ${writes.join("; ")}: ${text}`);
      assert.equal(live.repairCount, 0, `round ${round}: no repair of ${text}`);
    }
  }
  for (const { live } of lives) await live.close();
}

describe("aggregates under policies, held to fresh runs", { skip: primaryOnly }, () => {
  const db = database("kyber_test_aggregates_policies", {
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
    test(`aggregates under policies, write after write, every user's state is that user's fresh run: replica identity ${identity}`, { timeout: 600_000 }, async () => {
      const a = await server();
      await sharedFuzz(db, identity, Number(process.env.KYBER_AGG_ROUNDS ?? 120), Number(process.env.KYBER_AGG_SEED ?? identity.length + 70));
      const b = await server();
      assert.equal(b.delta_mismatches, a.delta_mismatches, "no check found a difference");
      if (!db.here.ring) assert.ok(b.maintained > a.maintained && b.folds > a.folds, "by groups moved by the rows each user sees, and read where they were not held");
    });
});
