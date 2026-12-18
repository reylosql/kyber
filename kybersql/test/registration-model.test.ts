import assert from "node:assert/strict";
import { test } from "node:test";
import { A, B, blocked, explore, type Backend, type OmitRule } from "./registration-model.ts";

// Pin graph sizes as well as safety: disabling a transition could otherwise make this greener.
for (const [backend, states, transitions, terminals] of [["logical", 1011, 2339, 9], ["ring", 704, 1283, 16]] as const) {
  test(`${backend}: one registration and two writers, all ${states} states / ${transitions} transitions`, () => {
    assert.deepEqual(explore(backend), { states, transitions, terminals });
  });
}

const omissions: [Backend, OmitRule, number][] = [
  ["logical", "recent", 9],
  ["logical", "keep invisible", 13],
  ["logical", "wait for answer", 9],
  ["ring", "seen", 9],
  ["ring", "settle", 10],
  ["ring", "wait for answer", 9],
  ["ring", "wait for frame", 9],
  ["ring", "progress first", 10],
];

for (const [backend, rule, length] of omissions) {
  test(`${backend}: omitting '${rule}' allows a stale acknowledgment`, (t) => {
    const { failure, state } = explore(backend, rule);
    assert.ok(failure && state);
    t.diagnostic(`shortest (${failure.length}): ${failure.join(" → ")}; acknowledged=${state.acknowledged}, answer=${state.answer}`);
    assert.equal(failure.length, length);
    assert.ok(blocked(backend, failure), "the same acknowledgment was possible with the rule restored");
    if (rule === "keep invisible") assert.equal(state.written, A | B, "losing one writer while answering another takes both");
  });
}
