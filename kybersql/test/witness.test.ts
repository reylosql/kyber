// From kybersql/, with KYBER_TEST_PG set:
//   KYBER_WITNESS_SEED=42 KYBER_WITNESS_RUNS=100 node --test test/witness.test.ts
//   KYBER_WITNESS_REPLAY=history.json KYBER_WITNESS_MINIMIZE=1 node --test test/witness.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import postgres, { type Sql } from "../src/index.ts";
import { decodeLogically, dropWithWorker, liveSkip, probationBuilt } from "./helpers.ts";
import { Postgres } from "./reference/index.ts";
import { generate, type History, minimize, replay, shapes, statement, type Turn } from "./witness-history.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);

test("reduction keeps the unchanged probe, the failing comparison and its path", async () => {
  const history: History = JSON.parse(JSON.stringify(generate(0)));
  assert.deepEqual(history, generate(0));
  // Pick a two-note group so the pair stands on its own, even without the
  // earlier commits whose removal the synthetic comparison allows.
  const first = history.turns.find((t) => t.next !== null && history.notes.filter((n) => n.g === t.writes[0]!.g).length === 2)!;
  const last = history.turns.find((t) => !t.rollback && t.writes[0]!.id === first.next)!;
  const run = async (h: History) => {
    const result = await replay(h, async (turn) => {
      const stale = turn?.step === last.step;
      return { actual: [1], expected: stale ? [] : [1], path: !turn ? "initial" : stale ? "skip" : "probe" };
    });
    return result.failure;
  };
  const failure = await run(history);
  assert.ok(failure);
  assert.equal(failure.unchanged, first.step);
  const reduced = await minimize(history, failure, run);
  assert.deepEqual(reduced.turns, [first, last]);
  assert.deepEqual(await run(reduced), failure);
  for (const other of [{ path: "run" as const }, { step: 0 }, { unchanged: null }, { actual: [2] }, { expected: [3] }]) {
    assert.deepEqual(await minimize(history, failure, async () => ({ ...failure, ...other })), history);
  }

  // The same successful comparisons with a run, or a write to a different
  // note, must not count toward the probe coverage required below.
  const pairs = async (prior: Turn, run: boolean) => {
    const result = await replay({ ...history, turns: [prior, last] }, async (turn) => {
      const rows = turn === last ? [] : [1];
      return { actual: rows, expected: rows, path: !turn ? "initial" : run && turn === prior ? "run" : "probe" };
    });
    return result.pairs;
  };
  assert.equal(await pairs(first, false), 1);
  assert.equal(await pairs(first, true), 0);
  assert.equal(await pairs({ ...first, next: null }, false), 0);
});

async function write(sql: Sql, turn: Turn, floor: number) {
  const rollback = new Error("roll back these writes");
  try {
    await sql.begin(async (tx) => {
      for (const { op, id, g } of turn.writes) {
        switch (op) {
          case "delete": await tx`delete from notes where id = ${id}`; break;
          case "move": await tx`update notes set g = ${g + 100} where id = ${id}`; break;
          case "lower": await tx`update notes set v = ${floor - 1} where id = ${id}`; break;
          case "insert": await tx`insert into notes values (${id}, ${g}, ${floor + g})`; break;
        }
      }
      if (turn.rollback) throw rollback;
    });
  } catch (e) {
    if (e !== rollback) throw e;
  }
}

type Counters = { worker: number; queries: number; probes: number; deltas: number; reruns: number; delta_checks: number };

function path(before: Counters, after: Counters) {
  assert.equal(after.worker, before.worker);
  if (after.reruns > before.reruns) return "run";
  if (after.deltas === before.deltas) return "skip";
  return after.probes > before.probes ? "probe" : "delta without probe";
}

async function check(sql: Sql, history: History) {
  const { owner, floor, notes } = history;
  await sql`truncate notes`;
  await sql`insert into notes ${sql(notes.map(({ id, g }) => ({ id, g, v: floor + g })))}`;
  await sql`analyze notes`;
  const counters = async (): Promise<Counters> => JSON.parse((await sql`select kyber.server() as s`)[0]!.s);
  const reader = sql.as({ settings: { enable_seqscan: "off", enable_bitmapscan: "off", enable_hashjoin: "off", enable_mergejoin: "off", enable_hashagg: "off" } });
  const select = () => reader.unsafe(statement(history), [owner, floor]);
  const live = await select().watch();
  try {
    let before: Counters;
    return await replay(history, async (turn) => {
      if (turn) await write(sql, turn, floor);
      await live.sync();
      const after = await counters();
      assert.equal(after.queries, 1, "only this query contributes to the counters");
      assert.equal(after.delta_checks, 0, "no check or scrub");
      assert.equal(live.repairCount, 0);
      const via = turn ? path(before, after) : "initial";
      before = after;
      return { actual: [...live.data], expected: [...(await select())], path: via };
    });
  } finally {
    await live.close();
  }
}

async function verify(t: TestContext, sql: Sql, history: History) {
  let result;
  try {
    result = await check(sql, history);
    if (result.failure) assert.fail(JSON.stringify(result.failure));
    assert.equal(result.comparisons, history.turns.length + 1);
    assert.ok(result.pairs > 0, `seed ${history.seed} (${history.shape}): ${result.probes} probed commits but no unchanged/changed probe pair`);
    return result;
  } catch (error) {
    const dir = mkdtempSync(join(tmpdir(), "kyber-witness-"));
    const save = (name: string, h: History) => {
      const file = join(dir, name);
      const json = JSON.stringify(h);
      writeFileSync(file, json);
      t.diagnostic(`KYBER_WITNESS_REPLAY=${file}: ${json}`);
    };
    save("history.json", history);
    if (result?.failure && process.env.KYBER_WITNESS_MINIMIZE === "1") {
      const smaller = await minimize(history, result.failure, async (part) => (await check(sql, part)).failure);
      save("minimal.json", smaller);
    }
    throw error;
  }
}

test("the next write reaches the row a probe read without changing the result", { skip }, async (t) => {
  const name = `kyber_test_witness_${process.pid}`;
  const admin = new Postgres(url!, { max: 1 });
  const db = Object.assign(new URL(url!), { pathname: `/${name}` }).href;
  const sql = postgres(db, { max: 3 });
  try {
    await admin.query(`create database ${name} template template0`);
    try {
      for (const setting of ["delta_check_seconds = 0", "delta_scrub_share = 0", "rerun_max_share = 100"]) {
        await admin.query(`alter database ${name} set kyber.${setting}`);
      }
      if (await probationBuilt(admin)) await admin.query(`alter database ${name} set kyber.delta_probation = 0`);
      const setup = new Postgres(db, { max: 1 });
      try {
        await setup.query("create extension kyber");
        // Logical decoding gives only the deleted note's id, not its group.
        await decodeLogically(setup, admin, name);
      } finally {
        await setup.end();
      }
      await sql`create table items (id int primary key, owner int not null, g int not null) with (autovacuum_enabled = false)`;
      await sql`create index on items (owner, g)`;
      await sql`create table notes (id int primary key, g int not null, v int not null) with (autovacuum_enabled = false)`;
      await sql`create index on notes (g, v, id)`;
      await sql`insert into items select g * 3 + o, o, g from generate_series(1, 32) g, generate_series(0, 2) o`;
      await sql`analyze items`;

      const file = process.env.KYBER_WITNESS_REPLAY;
      const seed = Number(process.env.KYBER_WITNESS_SEED ?? 0);
      const runs = file ? 1 : Number(process.env.KYBER_WITNESS_RUNS ?? shapes.length);
      assert.ok(Number.isSafeInteger(runs) && runs > 0 && Number.isSafeInteger(seed) && seed >= 0);
      let comparisons = 0, probes = 0, pairs = 0;
      for (let i = 0; i < runs; i++) {
        const h: History = file ? JSON.parse(readFileSync(file, "utf8")) : generate(seed + i);
        const result = await verify(t, sql, h);
        comparisons += result.comparisons;
        probes += result.probes;
        pairs += result.pairs;
      }
      t.diagnostic(`${runs} histories, ${comparisons} comparisons, ${probes} probed commits, ${pairs} unchanged/changed probe pairs`);
    } finally {
      await sql.end();
      await dropWithWorker(admin, name);
    }
  } finally {
    await admin.end();
  }
});
