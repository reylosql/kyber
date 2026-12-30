// Short seeded histories of ordinary SQL (stateful/plan.ts) against the extension as built: every state a live query delivers is one Postgres returned, in order, with nothing to repair a wrong one first. The hunt runs them for longer (extension/test/hunt/stateful.ts). Then results made wrong on purpose, which must be found, and their histories made small.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import postgres from "postgres";
import { faultsTest, liveSkip } from "./helpers.ts";
import { fast, makePlan, type Plan, planSql, type Shape, shapeOf, shapes } from "./stateful/plan.ts";
import { Bench, type Counts, type Failure, mostAgain, noCounts, type ReplayOptions } from "./stateful/replay.ts";
import { reduce, type Reduction } from "./stateful/shrink.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);

describe("stateful histories", { skip }, () => {
  let bench: Bench | undefined;
  let has: string | undefined;
  /** The database with these settings, made again where it has others: a worker reads them as it starts. */
  const open = async (settings: Record<string, string> = {}): Promise<Bench> => {
    if (bench && has === JSON.stringify(settings)) return bench;
    await bench?.close();
    bench = undefined;
    bench = await Bench.open(url!, "kyber_test_stateful", settings);
    has = JSON.stringify(settings);
    return bench;
  };
  after(() => bench?.close());

  /** Replays the histories of `each` seeds for each shape: every one is right, and has the pair of commits it is made for. */
  const hold = async (b: Bench, shapes: readonly Shape[], each: number): Promise<Counts> => {
    const total = noCounts();
    const replayed: string[] = [];
    for (const shape of shapes)
      for (let seed = 0; seed < each; seed++) {
        const plan = makePlan(seed, [shape]);
        const { failure, counts, again } = await b.meet(plan);
        const which = `${shape.name}, seed ${seed} (extension/test/hunt/stateful.ts --only '^${shape.name}$' --seed ${seed} --seeds 1)`;
        if (failure) {
          const small = await reduce(plan, failure, async (p) => (await b.replay(p, { grace: 100 })).failure);
          assert.fail(`${which}: ${JSON.stringify(small?.failure ?? failure, null, 1)}\n${planSql(small?.plan ?? plan)}`);
        }
        assert.ok(counts.pairs > 0, `${which}: no match was taken away and then the one after it, each answered by the path the shape is for: ${JSON.stringify(counts)}`);
        if (again) replayed.push(which);
        for (const k of Object.keys(counts) as (keyof Counts)[]) total[k] += counts[k];
      }
    assert.ok(replayed.length <= mostAgain(shapes.length * each), `catalog changes took the pair that more histories open with than chance brings: ${replayed.join("; ")}`);
    return total;
  };

  for (const name of fast)
    test(`a probe reads on past a match that went, and the next write to what it read is not missed: ${name}`, { timeout: 300_000 }, async () => {
      await hold(await open(), [shapeOf(name)], 4);
    });

  test("every state delivered is Postgres's, for every other shape", { timeout: 300_000 }, async () => {
    const total = await hold(await open(), shapes.filter((s) => !fast.includes(s.name)), 2);
    assert.ok(total.deltas > 0 && total.reruns > 0 && total.apart > 0, `by the delta path and by runs, one statement giving two identities two results: ${JSON.stringify(total)}`);
  });

  test("and for every shape answered by runs alone", { timeout: 300_000 }, async () => {
    const total = await hold(await open({ "kyber.delta_path": "off" }), shapes, 1);
    assert.equal(total.deltas, 0);
  });

  test("while other sessions change the catalog all the time, a probe answers or the worker counts the run as theirs", { timeout: 300_000 }, async () => {
    const b = await open();
    const other = postgres(Object.assign(new URL(url!), { pathname: "/kyber_test_stateful" }).href, { max: 3, onnotice: () => {} });
    let going = true;
    const changes = Promise.all(
      [1, 2, 3].map(async (n) => {
        while (going) await other.unsafe(`create table public.passing_${n} (id int); drop table public.passing_${n}`);
      }),
    );
    const total = noCounts();
    try {
      // The worker often finds a change decoded already, and then no pair is lost: this goes on until one is.
      for (let seed = 0; seed < 8 || (!total.lost && seed < 60); seed++) {
        const { failure, opening, counts } = await b.replay(makePlan(seed, [shapeOf("exists")]));
        assert.equal(failure, undefined);
        assert.ok(opening === "met" || opening === "lost", `seed ${seed}: a run took the pair it opens with, and no catalog change did: ${JSON.stringify({ opening, counts })}`);
        for (const k of Object.keys(counts) as (keyof Counts)[]) total[k] += counts[k];
      }
    } finally {
      going = false;
      await changes;
      await other.end();
    }
    assert.ok(total.lost > 0, `they took a pair: ${JSON.stringify(total)}`);
  });

  const writes = (plan: Plan): string[] => plan.steps.flatMap((s) => ("sql" in s ? [s.sql] : []));
  const shrink = async (b: Bench, plan: Plan, found: Failure, options: () => ReplayOptions = () => ({})): Promise<Reduction> => {
    const small = await reduce(plan, found, async (p) => (await b.replay(p, { grace: 20, ...options() })).failure);
    assert.ok(small, `it fails again: ${JSON.stringify(found)}`);
    assert.equal(small.confirmed, small.of, "each time");
    return small;
  };

  test("a change missed behind a match that went is found, and its history comes down to the two commits that make it", { timeout: 300_000 }, async () => {
    const b = await open();
    const plan = makePlan(0, [shapeOf("exists")]);
    const [, first, next] = writes(plan) as [string, string, string];
    /** Reads a result as a worker would leave it that never learned the query had read on: as it was before `next`, once `first` has gone too. */
    const missing = (): ReplayOptions => {
      let last: Record<string, unknown>[] = [];
      return { distort: (_, now, committed) => (committed.includes(first) && committed.includes(next) ? last : (last = [...now])) };
    };
    const { failure } = await b.replay(plan, { grace: 20, ...missing() });
    assert.ok(failure);
    const small = await shrink(b, plan, failure, missing);
    assert.deepEqual(writes(small.plan), [first, next]);
    const said = ({ tx, path, handoff, actual, expected }: Failure) => ({ tx, path, handoff, actual, expected });
    assert.deepEqual(said(small.failure), { ...said(failure), tx: 3, path: "probe", handoff: "transaction 2, answered by a probe, the answer as it was" });
    assert.notEqual(small.failure.actual, small.failure.expected);
    assert.equal((await b.replay(small.plan)).failure, undefined, "read as it was delivered, what is left is right");
  });

  faultsTest("a result the delta path builds wrong is found, and its history made small on that path", { timeout: 300_000 }, async () => {
    // Every text value a probe returns, wrong, with a digest that agrees.
    let b = await open({ "kyber.delta_faults": "1000000" });
    const plan = makePlan(0, [shapeOf("exists")]);
    const { failure } = await b.replay(plan, { grace: 20 });
    assert.ok(failure);
    const small = await shrink(b, plan, failure);
    assert.deepEqual([small.failure.kind, small.failure.path], ["a delivered state is no state of the database", "probe"]);
    assert.equal(writes(small.plan).length, 1, "one write is enough");
    b = await open({ "kyber.delta_faults": "1000000", "kyber.delta_path": "off" });
    assert.equal((await b.replay(small.plan)).failure, undefined, "a run builds it right");
    b = await open();
    assert.equal((await b.replay(small.plan)).failure, undefined, "and so does the path, with nothing planted");
  });
});
