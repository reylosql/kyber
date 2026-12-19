import assert from "node:assert/strict";
import { test } from "node:test";
import { explore, shipped, type Backend, type Rule, type Writes, type Wrong } from "./catalog-model.ts";

// Held to the batch's snapshot, with every commit's messages waited for before a run is held to them, and no bound: the rule with nothing given up.
const whole: Rule = { since: "snapshot", replays: false, fresh: true, failed: true, take: true, again: "next", sent: "all", boundSent: true, boundFailed: true };

const lengths = (wrong: Partial<Record<Wrong, string[]>>) => Object.fromEntries(Object.entries(wrong).map(([what, trace]) => [what, trace.length]));
const name = (backend: Backend, writes: Writes[], first: boolean) => `${backend}, ${first ? "first runs" : "live"}, [${writes.join(" | ")}]`;

for (const [backend, first, later, failure] of [["logical", false, 15, 19], ["logical", true, 12, 12], ["ring", false, 16, 20], ["ring", true, 12, 12]] as const) {
  const writes: Writes[] = ["rows", "rows+policy"];
  test(`${name(backend, writes, first)}: held only to its own start, a run reads a later policy over earlier rows`, (t) => {
    const { wrong } = explore(backend, writes, shipped, first);
    t.diagnostic(wrong["later policy"]!.join(" → "));
    assert.deepEqual(lengths(wrong), { "later policy": later, failure });
  });
}

// Pin graph sizes as well: disabling a transition could otherwise make this greener.
for (const [backend, first, writes, states, transitions, terminals] of [
  ["logical", false, ["rows", "rows+policy"], 6415, 13223, 2],
  ["logical", false, ["rows", "rows+member"], 15838, 37016, 2],
  ["logical", false, ["rows", "rows+function"], 15608, 36509, 2],
  ["ring", true, ["policy", "rows+policy"], 8310, 13301, 2],
  ["ring", true, ["member", "rows+member"], 18242, 34088, 2],
  ["ring", true, ["function", "rows+function"], 18032, 33376, 2],
] as [Backend, boolean, Writes[], number, number, number][]) {
  test(`${name(backend, writes, first)}: held to its batch's snapshot, every state delivered is one commit's, and every run gets its turn`, () => {
    assert.deepEqual(explore(backend, writes, whole, first), { states, transitions, terminals, stuck: 0, wrong: {} });
  });
}

const omissions: [string, Partial<Rule>, Backend, boolean, Writes[], Wrong, number][] = [
  ["the snapshot's count, for the run's own", { since: "run" }, "logical", false, ["rows", "rows+policy"], "later policy", 15],
  ["fresh runs", { fresh: false }, "ring", true, ["rows", "rows+policy"], "later policy", 12],
  ["runs that failed", { failed: false }, "ring", true, ["rows", "rows+policy"], "failure", 12],
  ["the queue before the comparison", { take: false }, "logical", false, ["rows", "rows+member"], "later member", 13],
];
for (const [part, without, backend, first, writes, what, length] of omissions) {
  test(`leaving out ${part}: ${name(backend, writes, first)} has a ${what}`, (t) => {
    const trace = explore(backend, writes, { ...whole, ...without }, first).wrong[what];
    t.diagnostic(String(trace?.join(" → ")));
    assert.equal(trace?.length, length);
  });
}

test("a run turned away and made again in its own batch is turned away for ever", () => {
  assert.ok(explore("ring", ["rows", "rows+policy"], { ...whole, again: "batch" }).stuck > 0);
});

for (const what of ["policy", "member", "function"] as const) {
  test(`a message decoding replays says nothing of a run that the queue does not: [rows | rows+${what}]`, () => {
    for (const rule of [whole, { ...whole, sent: "failed" } as Rule]) {
      const kinds = [true, false].map((replays) => Object.keys(explore("logical", ["rows", `rows+${what}`], { ...rule, replays }).wrong).sort());
      assert.deepEqual(kinds[0], kinds[1]);
    }
  });
}

// What the worker gives up, for a commit that shows a moment before its messages are sent: its own sweep runs the query again.
for (const [what, left] of [["policy", {}], ["member", { "later member": 12, "beside another": 17, "earlier member": 21 }], ["function", { "later function": 12, "beside another": 17, "earlier function": 21 }]] as const) {
  test(`with no wait for a result's messages, [rows | rows+${what}] leaves ${Object.keys(left).join(", ") || "nothing"}`, () => {
    assert.deepEqual(lengths(explore("logical", ["rows", `rows+${what}`], { ...whole, sent: "failed" }).wrong), left);
  });
}

// And what it gives up at the bound (worker.c: run_outrun, failure_outrun), where a run is held only to what came before its
// executor started: a body replaced after, as under any statement of Postgres's. The worker's three runs to the bound are one here.
const bound: Rule = { ...whole, bound: 1 };
for (const [what, left] of [["policy", {}], ["member", {}], ["function", { "later function": 21, failure: 21 }]] as const) {
  test(`at the bound, [${what} | rows+${what}] leaves ${Object.keys(left).join(", ") || "nothing"}`, () => {
    assert.deepEqual(lengths(explore("ring", [what, `rows+${what}`], bound, true).wrong), left);
  });
}
test("at the bound, a run that waits for no messages before its executor starts reads a later membership", () => {
  assert.equal(explore("ring", ["member", "rows+member"], { ...bound, boundSent: false }, true).wrong["later member"]?.length, 21);
});
test("at the bound, a failure held to nothing ends a query for a later policy", () => {
  assert.equal(explore("ring", ["policy", "rows+policy"], { ...bound, boundFailed: false }, true).wrong.failure?.length, 25);
});
