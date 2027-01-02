// Which failures a test may start over on (helpers.ts, ofCounts): those of what the worker did, and never one of what a live query delivered, however its assertion is written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ofCounts, sameRows } from "./helpers.ts";

const server = {
  worker: 7,
  epoch: 1,
  reruns: 3,
  deltas: 5,
  probes: 2,
  batches: 9,
  delta_mismatches: 0,
};
const a = { ...server, reruns: 2 };
const live = { data: [{ id: 2 }, { id: 1 }], repairCount: 1 };
const ids = () => live.data.map((r) => r.id);
const cost = async () => ({ reruns: 1, deltas: 0 });

const failure = async (body: () => unknown): Promise<unknown> => {
  try {
    await body();
  } catch (e) {
    return e;
  }
  throw new Error("it was to fail");
};

test("a failure of a count may start a test over", async () => {
  const counts: [string, () => unknown][] = [
    ["a count's difference", () => assert.equal(server.reruns - a.reruns, 0)],
    ["several", () => assert.deepEqual([server.reruns - a.reruns, server.deltas - a.deltas], [0, 1], "one change")],
    ["runs, worked out from it", () => {
      const runs = server.reruns - a.reruns;
      assert.ok(runs <= 0);
    }],
    ["what a write cost", async () => assert.deepEqual(await cost(), { reruns: 0, deltas: 1 })],
    [
      "on several lines",
      () =>
        assert.ok(
          server.probes > 2, // none of them a run
          `${ids().length} rows`,
        ),
    ],
    ["beside a pattern and a template", () => assert.ok(/^"\)`/.test(`${[1, 2].map((n) => `${n})`).join()}`) && server.probes > 2)],
  ];
  for (const [what, body] of counts) assert.equal(ofCounts(await failure(body), server), true, what);
});

test("a failure of what a live query delivered stands, and so does any other", async () => {
  const others: [string, () => unknown][] = [
    ["its rows", () => assert.deepEqual(live.data, [])],
    ["a repair", () => assert.equal(live.repairCount, 0)],
    ["rows read by a function", () => assert.deepEqual(ids(), [1, 2])],
    ["rows read by a function, beside a count", () => assert.deepEqual([server.reruns - a.reruns, ids()], [1, [1, 2]])],
    ["rows under a name, beside a count", () => {
      const shown = live.data.length;
      assert.ok(shown === 3 && server.reruns > 0);
    }],
    ["rows, its message naming a count", () => assert.deepEqual(ids(), [1, 2], `after ${server.reruns} reruns`)],
    ["rows that are not a fresh run's", () => sameRows(live.data, [], "select id from t")],
    ["a check that found a result wrong", () => assert.equal(server.delta_mismatches + server.reruns, 0)],
    ["what came, under a count's name", () => {
      const batches = [1, 2];
      assert.equal(batches.length, 1);
    }],
    ["another worker", () => assert.equal(server.worker, 8)],
    ["no assertion", () => {
      throw new Error("no reruns");
    }],
  ];
  for (const [what, body] of others) assert.equal(ofCounts(await failure(body), server), false, what);
});
