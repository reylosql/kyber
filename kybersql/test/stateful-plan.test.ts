// What the stateful histories (stateful.test.ts, and the hunt's stateful.ts) rest on, with no server: that a seed is one plan, that the plans hold what they are made to, that the oracle refuses each thing a live query may not deliver and nothing it may, and that a reduction keeps to the failure it was given.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { randomFrom } from "./helpers.ts";
import { Commits, Timeline } from "./stateful/oracle.ts";
import { fast, makePlan, type Plan, planSql, type Shape, shapeOf, shapes, type Step } from "./stateful/plan.ts";
import { Bench, type Counts, type Failure, noCounts, type Pair, pairOf, type Taken } from "./stateful/replay.ts";
import { minimize, reduce } from "./stateful/shrink.ts";

describe("stateful histories, with no server", () => {
  const plans = Array.from({ length: shapes.length * 10 }, (_, seed) => makePlan(seed));
  const ends = (p: Plan) => p.steps.flatMap((s) => ("end" in s ? [s] : []));

  test("a seed makes one plan, which is data", () => {
    for (const plan of plans) assert.deepEqual(makePlan(plan.seed), plan);
    assert.deepEqual(JSON.parse(JSON.stringify(plans)), plans);
    assert.equal(new Set(plans.map((p) => JSON.stringify(p.steps))).size, plans.length, "and no two make the same");
  });

  test("every history opens with one query alone: a write to learn from, and its matches taken in the order it reads them, each held to a run", () => {
    for (const plan of plans) {
      assert.deepEqual(plan.steps[0], { watch: 0 });
      // One statement, its commit and a sync, three times over, before a fourth answer could be a run for its cost.
      assert.deepEqual(plan.steps.slice(1, 10).map((s) => ("sql" in s ? "sql" : "end" in s ? s.end : "sync" in s ? "sync" : "?")), Array(3).fill(["sql", "commit", "sync"]).flat(), plan.shape);
      const [warm, first, next] = ends(plan).map((e) => e.takes);
      assert.equal(warm, undefined);
      assert.ok(first && next, plan.shape);
      assert.deepEqual([first.query, next.query, first.next], [0, 0, next.note], plan.shape);
    }
  });

  test("at least two of the four histories a fast case runs need the worker to have noted the row a probe went on to", () => {
    for (const name of fast) {
      const need = [0, 1, 2, 3].map((seed) => makePlan(seed, [shapeOf(name)])).filter((p) => {
        // A deletion's log gives the id alone, unless the table's identity is the whole row.
        const deleted = ends(p).slice(1, 3).every((e) => p.steps.some((s) => "sql" in s && s.tx === e.tx && s.sql === `delete from notes where id = ${e.takes!.note}`));
        const whole = p.extras.some((s) => /replica identity full/.test(s)) || p.schema.some((s) => /partition by/.test(s));
        // Without the id in the index, equal values are read together and sorted, so the next match was read before the first went.
        return deleted && !whole && p.extras.includes("create index on notes (g, v, id)");
      });
      assert.ok(need.length >= 2, `${name}: ${need.length} of 4`);
    }
  });

  test("the histories hold what they are made to: every shape, and transactions of every kind", () => {
    const overlap = (p: Plan) => {
      // The order transactions wrote first, beside the order they ended.
      const wrote = [...new Set(p.steps.flatMap((s) => ("sql" in s ? [s.tx] : [])))];
      return ends(p).some((e, i) => wrote.indexOf(e.tx) !== i);
    };
    const count = (of: (p: Plan) => boolean) => plans.filter(of).length;
    assert.deepEqual([...new Set(plans.map((p) => p.shape))].sort(), shapes.map((s) => s.name).sort());
    const held = {
      "a match taken from a query other than the first, then the next one": count((p) => ends(p).some((e, i) => !!e.takes?.query && ends(p)[i + 1]?.takes?.query === e.takes.query && ends(p)[i + 1]!.takes!.note === e.takes.next)),
      "two transactions open at once, ended in another order": count(overlap),
      "a statement undone by its savepoint": count((p) => p.steps.some((s) => "sql" in s && s.undone)),
      "a transaction rolled back": count((p) => ends(p).some((e) => e.end === "rollback")),
      "a query watched again": count((p) => p.steps.some((s) => "rewatch" in s)),
      "commits with no sync between them": count((p) => p.steps.some((s, i) => "end" in s && "sql" in (p.steps[i + 1] ?? {}))),
      "several queries of one statement": count((p) => p.queries.filter((q) => q.shape === p.shape).length >= 4),
      "one statement under several identities": count((p) => p.queries.some((q, i) => p.queries.some((o, j) => j < i && o.text === q.text && JSON.stringify(o.params) === JSON.stringify(q.params)))),
      "a table logged whole": count((p) => p.extras.some((s) => /replica identity full/.test(s))),
      "a partitioned table": count((p) => p.schema.some((s) => /partition by/.test(s))),
      "a tracked unlogged table": count((p) => p.extras.some((s) => /kyber\.track/.test(s))),
    };
    for (const [what, n] of Object.entries(held)) assert.ok(n >= plans.length / 100, `${what}: ${n} of ${plans.length} plans`);
    for (const p of plans) assert.ok("sync" in p.steps.at(-1)!, "each ends with every result held to a run's");
  });

  /** A history of three commits, x1 to x3, that make the states b, b again and c from a, and r, rolled back. */
  const history = () => {
    const commits = new Commits();
    const line = new Timeline(commits);
    line.record(0, "a");
    for (const [i, text] of ["b", "b", "c"].entries()) {
      commits.latest = i + 1;
      commits.index.set(`x${i + 1}`, i + 1);
      line.record(i + 1, text);
    }
    commits.aborted.add("r");
    commits.reissuable.add("again");
    return line;
  };

  test("the oracle takes every order of states a live query may deliver", () => {
    const allowed: [text: string, txids: string[]][][] = [
      [["a", []], ["b", ["x1"]], ["b", ["x2"]], ["c", ["x3"]]],
      // Commits delivered together, and states no batch ever shows.
      [["a", []], ["c", ["x1", "x2", "x3"]]],
      [["a", []], ["b", ["x1", "x2"]], ["c", ["x3"]]],
      // A run that shows a commit before any batch names it, and a batch that names only what it decoded.
      [["a", []], ["b", []], ["b", ["x2"]], ["c", []]],
      // An id a crash handed out again is neither.
      [["a", []], ["b", ["x1", "again"]]],
    ];
    for (const batches of allowed) {
      const line = history();
      assert.deepEqual(batches.flatMap(([text, txids]) => line.deliver(text, txids)), [], JSON.stringify(batches));
    }
  });

  test("the oracle refuses each thing a live query may not deliver, by its name", () => {
    const refused: [kind: string, batches: [text: string, txids: string[]][]][] = [
      ["a delivered state is no state of the database", [["a", []], ["torn", ["x1"]]]],
      ["a delivered state goes back in the history", [["b", ["x1"]], ["a", []]]],
      // The state before a commit the batch itself names: that commit's change was missed.
      ["a delivered state goes back in the history", [["a", []], ["b", ["x3"]]]],
      ["a batch names a transaction that rolled back", [["a", []], ["b", ["r"]]]],
      ["a batch names a transaction that is not a commit", [["a", []], ["b", ["x9"]]]],
      ["a batch names a commit an earlier batch named", [["b", ["x1"]], ["b", ["x1"]]]],
      ["a batch names a commit an earlier state already showed", [["c", ["x3"]], ["c", ["x2"]]]],
    ];
    for (const [kind, batches] of refused) {
      const line = history();
      assert.deepEqual(batches.flatMap(([text, txids]) => line.deliver(text, txids)).map((v) => v.kind), [kind], JSON.stringify(batches));
    }
    const line = history();
    line.deliver("c", ["x3"]);
    line.restart(3);
    assert.deepEqual(line.deliver("c", []), [], "a new subscription starts where it was made");
    assert.deepEqual(line.deliver("b", []).map((v) => v.kind), ["a delivered state goes back in the history"], "and not before");
  });

  test("a list is made as small as the failure allows, in its order", async () => {
    const all = Array.from({ length: 60 }, (_, i) => i);
    for (const needed of [[], [0], [59], [7, 8, 41], [0, 13, 29, 30, 58]]) {
      let calls = 0;
      const kept = await minimize(all, async (items) => (calls++, needed.every((n) => items.includes(n))));
      assert.deepEqual(kept, needed);
      assert.ok(calls < 200, `${calls} tries`);
    }
  });

  /** The statements of a plan's committed transactions, in commit order, as a stand-in for a server sees them. */
  const committed = (plan: Plan): string[] => plan.steps.flatMap((e) => ("end" in e && e.end === "commit" ? plan.steps.flatMap((s) => ("sql" in s && s.tx === e.tx && !s.undone ? [s.sql] : [])) : []));
  const writes = (steps: readonly Step[]): string[] => steps.flatMap((s) => ("sql" in s ? [s.sql] : []));
  /** A plan with several queries and transactions, and two statements of it that commit apart. */
  const subject = () => {
    for (const plan of plans) {
      const [, first] = committed(plan);
      const last = committed(plan).at(-1);
      if (plan.queries.length > 2 && committed(plan).length > 8 && first && last && first !== last) return { plan, first, last };
    }
    throw new Error("no plan is long enough");
  };
  const failing = (plan: Plan, what: Partial<Failure> = {}): Failure => ({ kind: "missed", shape: plan.shape, query: 0, tx: 3, path: "skip", handoff: "transaction 2, answered by a probe, the answer as it was", actual: "[1]", expected: "[]", step: plan.steps.length - 1, detail: {}, ...what });

  test("a reduction keeps only what the failure needs, and takes no other failure for it", async () => {
    const { plan, first, last } = subject();
    const slips = new Set<string>();
    /** Wrong once both statements have committed. With either alone, the same thing goes wrong by another path, or another thing does: a reduction that looked only for a failure would go on to one of those. */
    const run = async (p: Plan): Promise<Failure | undefined> => {
      const done = committed(p);
      const both = done.includes(first) && done.includes(last);
      if (both) return failing(p);
      if (done.includes(first)) return slips.add("path"), failing(p, { path: "run" });
      if (done.includes(last)) return slips.add("kind"), failing(p, { kind: "torn" });
      return undefined;
    };
    const found = (await run(plan))!;
    const small = (await reduce(plan, found, run))!;
    assert.deepEqual(writes(small.plan.steps), [first, last]);
    assert.deepEqual({ ...small.failure, step: found.step }, found);
    assert.deepEqual([...slips].sort(), ["kind", "path"], "both other failures came up on the way");
    assert.equal(small.plan.queries.length, 1);
    assert.deepEqual(Object.values(small.plan.rows).flat(), []);
    assert.deepEqual([small.confirmed, small.of], [3, 3]);
    assert.deepEqual(await reduce(small.plan, small.failure, run).then((again) => writes(again!.plan.steps)), [first, last], "and there is nothing more to leave out");
    for (const sql of [first, last]) assert.ok(planSql(small.plan).includes(sql), "what is written out to read has the statements");
  });

  test("a reduction keeps the commit that failed, its path, the unchanged probe before it and both results, each as it was", async () => {
    const plan = plans.find((p) => p.queries.length === 1)!;
    const found = failing(plan);
    const others: Partial<Failure>[] = [{ kind: "torn" }, { shape: "another" }, { tx: 2 }, { path: "run" }, { handoff: null }, { handoff: "transaction 2, answered by a run, the answer as it was" }, { actual: "[2]" }, { expected: "[3]" }, { error: "another" }];
    for (const other of others) {
      const kept = await reduce(plan, found, async (p) => failing(p, JSON.stringify(p) === JSON.stringify(plan) ? {} : other));
      assert.deepEqual(kept!.plan, plan, `nothing that fails with ${JSON.stringify(other)} takes the place of the whole`);
      assert.equal(await reduce(plan, found, async (p) => failing(p, other)), undefined, "and what never fails the same way again is not called a reduction");
    }
  });

  test("a query's first replay alone, answered by a run as the others are not, is not what its history is made small for", async () => {
    const { plan, first, last } = subject();
    let alone = 0;
    const small = (await reduce(plan, failing(plan), async (p) => {
      const done = committed(p);
      if (!done.includes(first) || !done.includes(last)) return undefined;
      return failing(p, p.queries.length === 1 && alone++ === 0 ? { path: "run", handoff: null } : { path: "probe" });
    }))!;
    assert.deepEqual(writes(small.plan.steps), [first, last]);
    assert.deepEqual([small.failure.path, small.confirmed, small.of], ["probe", 3, 3]);
  });

  test("a pair counts when the path its shape is for answered both, the next match right after the first, and only the second showed", () => {
    const first: Taken = { tx: 2, takes: { query: 0, note: 91, next: 92 }, path: "probe", changed: false };
    const next: Taken = { tx: 3, takes: { query: 0, note: 92, next: null }, path: "probe", changed: true };
    const ran = { path: "run", moved: false } as const;
    const moved = { path: "run", moved: true } as const;
    const exists = shapeOf("exists");
    const each: [is: ReturnType<typeof pairOf>, why: string, shape: Shape, first: Taken | undefined, next: Taken][] = [
      ["met", "a probe answered both", exists, first, next],
      ["met", "a shape that shows every match shows the first", shapeOf("count"), { ...first, changed: true }, next],
      ["met", "a group's aggregates are kept, with no probe", shapeOf("groups"), { ...first, path: "unprobed" }, next],
      ["met", "a LIMIT's window is filled by a run", shapeOf("one"), { ...first, ...ran }, next],
      ["met", "a run is what the shape is for, whatever made it", shapeOf("lateral"), { ...first, ...moved }, { ...next, ...ran }],
      ["lost", "a catalog change took the first", exists, { ...first, ...moved }, next],
      ["lost", "a catalog change took the second", exists, first, { ...next, ...moved }],
      ["lost", "catalog changes took both", exists, { ...first, ...moved }, { ...next, ...moved }],
      ["lost", "a catalog change took one, and a group's aggregates are kept", shapeOf("groups"), { ...first, ...moved }, { ...next, path: "unprobed" }],
      ["missed", "the worker ran the first by itself", exists, { ...first, ...ran }, next],
      ["missed", "the worker ran the second by itself", exists, first, { ...next, ...ran }],
      ["missed", "a catalog change took one, and the worker ran the other by itself", exists, { ...first, ...moved }, { ...next, ...ran }],
      ["missed", "nothing answered the first", exists, { ...first, path: "skip" }, next],
      ["missed", "a probe answered what runs are for", shapeOf("lateral"), first, next],
      [undefined, "the first showed", exists, { ...first, changed: true }, next],
      [undefined, "the second did not", exists, first, { ...next, changed: false }],
      [undefined, "the first was another write", exists, undefined, next],
      [undefined, "the first gave way to another match", exists, { ...first, takes: { ...first.takes, next: 93 } }, next],
      [undefined, "the first stayed where it was", exists, { ...first, takes: { ...first.takes, note: 92 } }, next],
      [undefined, "the first was another query's", exists, { ...first, takes: { ...first.takes, query: 1 } }, next],
    ];
    for (const [is, why, ...pair] of each) assert.equal(pairOf(...pair), is, why);
  });

  test("a history is replayed once, and only where catalog changes took the pair it opens with and it met no other", async () => {
    const met = async (...each: { failure?: Failure; opening?: Pair; counts: Partial<Counts> }[]) => {
      const left = each.map(({ counts, ...rest }) => ({ ...rest, counts: { ...noCounts(), commits: 1, ...counts } }));
      const { again, counts } = await Bench.prototype.meet.call({ replay: async () => left.shift()! } as unknown as Bench, plans[0]!);
      return { again, replays: each.length - left.length, pairs: counts.pairs, commits: counts.commits };
    };
    const lost = { opening: "lost", counts: { lost: 1 } } as const;
    const second = { opening: "met", counts: { pairs: 2 } } as const;
    assert.deepEqual(await met(lost, second), { again: true, replays: 2, pairs: 2, commits: 2 });
    assert.deepEqual(await met(lost, lost, second), { again: true, replays: 2, pairs: 0, commits: 2 }, "not until it meets one");
    assert.deepEqual(await met({ counts: {} }, second), { again: false, replays: 1, pairs: 0, commits: 1 }, "it has none");
    assert.deepEqual(await met({ opening: "missed", counts: { lost: 1 } }, second), { again: false, replays: 1, pairs: 0, commits: 1 }, "they took a later one alone");
    assert.deepEqual(await met({ opening: "lost", counts: { pairs: 1, lost: 1 } }, second), { again: false, replays: 1, pairs: 1, commits: 1 }, "it met a later one");
    assert.deepEqual(await met({ ...lost, failure: failing(plans[0]!)! }, second), { again: false, replays: 1, pairs: 0, commits: 1 }, "a wrong result");
  });

  test("a plan that fails every time comes down to one that does, not to a smaller one that fails some of the time", async () => {
    const plan = plans.find((p) => p.queries.length === 1 && p.extras.length === 2)!;
    let turn = 0;
    const small = (await reduce(plan, failing(plan), async (p) => (p.extras.length || turn++ % 3 < 2 ? failing(p) : undefined)))!;
    assert.ok(turn > 3, "a smaller one failed often enough to be taken");
    assert.deepEqual([small.plan.extras.length, small.confirmed, small.of], [1, 3, 3]);
  });

  test("a failure that comes up some of the time is made small too, and one that never comes back is left whole", async () => {
    const { plan, last } = subject();
    const rand = randomFrom(5);
    const run = async (p: Plan): Promise<Failure | undefined> => (committed(p).includes(last) && rand(10) < 6 ? failing(p) : undefined);
    const small = (await reduce(plan, failing(plan), run, { most: 2000 }))!;
    assert.ok(writes(small.plan.steps).includes(last));
    assert.ok(writes(small.plan.steps).length <= 2, `${writes(small.plan.steps).length} statements left`);
    assert.equal(await reduce(plan, failing(plan), async () => undefined), undefined);
  });
});
