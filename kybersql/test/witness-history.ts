import assert from "node:assert/strict";
import { randomFrom, sameRows } from "./helpers.ts";

export const shapes = ["exists", "not exists", "in", "min", "max", "limit"] as const;
type Shape = (typeof shapes)[number];
type Note = { id: number; g: number };
type Write = Note & { op: "touch" | "delete" | "move" | "lower" | "insert" };
export type Turn = { step: number; rollback: boolean; writes: Write[]; next: number | null };
export type History = {
  seed: number;
  shape: Shape;
  ordered: boolean;
  owner: number;
  floor: number;
  notes: Note[];
  turns: Turn[];
};

// The index orders equal values by id. Take notes from the end the scan starts
// at, leaving exactly one for a separate commit. A replacement has the same
// value, so even a scalar subquery's result stays put until that last commit.
export function generate(seed: number): History {
  const rand = randomFrom(seed);
  const shape = shapes[seed % shapes.length]!;
  const notes: Note[] = [];
  const turns: Turn[] = [];
  const turn = (writes: Write[], next: number | null, rollback = false) => turns.push({ step: turns.length + 1, rollback, writes, next });
  const take = (note: Note): Write => ({ ...note, op: (["delete", "move", "lower"] as const)[rand(3)]! });
  // The worker can prefer runs after three measured probe turns. Give it a
  // warm-up and a complete pair before that choice, whatever the seed.
  const first = { id: shape === "max" ? 131 : 130, g: 13 };
  const replacement = { id: shape === "max" ? 130 : 131, g: 13 };
  notes.push(first, replacement);
  turn([{ ...first, op: "touch" }], null);
  turn([{ ...first, op: "move" }], replacement.id);
  turn([{ ...replacement, op: "delete" }], null);

  const groups = Array.from({ length: 12 }, (_, i) => i + 1);
  for (let i = 0; i < 4; i++) {
    const g = groups.splice(rand(groups.length), 1)[0]!;
    const chain = Array.from({ length: 2 + rand(3) }, (_, j) => ({ id: g * 10 + j, g }));
    notes.push(...chain);
    if (shape === "max") chain.reverse();
    if (rand(2)) turn(chain.map(take), null, true);
    while (chain.length > 1) {
      const removed = chain.splice(0, 1 + rand(chain.length - 1));
      turn(removed.map(take), chain[0]!.id);
    }
    turn([take(chain[0]!)], null);
    turn([{ op: "insert", id: g * 10 + 5, g }], null);
  }
  return { seed, shape, ordered: !!rand(2), owner: rand(3), floor: 10 + rand(50), notes, turns };
}

export function statement({ shape, ordered }: History): string {
  const from = "from notes n where n.g = i.g and n.v >= $2";
  let columns = "i.id";
  let filter = "";
  switch (shape) {
    case "exists":
    case "not exists":
      filter = ` and ${shape} (select 1 ${from})`;
      break;
    case "in":
      filter = " and i.g in (select n.g from notes n where n.v >= $2)";
      break;
    case "min":
    case "max":
      columns += `, (select ${shape}(n.v) ${from}) as v`;
      break;
    case "limit":
      columns += `, (select n.v ${from} order by n.v, n.id limit 1) as v`;
      break;
  }
  return `select ${columns} from items i where owner = $1${filter}${ordered ? " order by i.id" : ""}`;
}

type Observation = { actual: unknown[]; expected: unknown[]; path: "initial" | "probe" | "run" | "skip" | "delta without probe" };
type Failure = Observation & { step: number; unchanged: number | null };

function equal(a: unknown[], b: unknown[], text: string) {
  try {
    sameRows(a, b, text);
    return true;
  } catch (e) {
    if (!(e instanceof assert.AssertionError)) throw e;
    return false;
  }
}

// An unrelated probe (including one on the insert) is not evidence: count a
// pair only where an unchanged probe exposed the very note the next commit
// takes away, and that commit changed the result through another probe.
export async function replay(history: History, observe: (turn?: Turn) => Promise<Observation>) {
  const text = statement(history);
  let comparisons = 0, probes = 0, pairs = 0;
  let previous: unknown[] | undefined;
  let unchanged: Turn | undefined;
  let failure: Failure | undefined;
  for (const turn of [undefined, ...history.turns]) {
    const result = await observe(turn);
    comparisons++;
    const probe = result.path === "probe";
    if (probe) probes++;
    const changed = previous !== undefined && !equal(result.expected, previous, text);
    const prior = changed && turn && !turn.rollback && unchanged && unchanged.next === turn.writes[0]!.id ? unchanged.step : null;
    if (!equal(result.actual, result.expected, text)) {
      failure = { ...result, step: turn?.step ?? 0, unchanged: prior };
      break;
    }
    if (prior !== null && probe) pairs++;
    unchanged = probe && !changed && !turn?.rollback ? turn : undefined;
    previous = result.expected;
  }
  return { comparisons, probes, pairs, failure };
}

// Keep the same comparison, both sides of the discrepancy, the path that
// answered it and any preceding unchanged probe. Never shrink to a SQL error.
export async function minimize(history: History, failure: Failure, run: (h: History) => Promise<Failure | undefined>) {
  const text = statement(history);
  let best = history;
  let size;
  do {
    size = best.turns.length;
    for (const turn of best.turns) {
      const candidate = { ...best, turns: best.turns.filter((t) => t.step !== turn.step) };
      const got = await run(candidate);
      if (!got || got.step !== failure.step || got.path !== failure.path || got.unchanged !== failure.unchanged) continue;
      if (equal(got.actual, failure.actual, text) && equal(got.expected, failure.expected, text)) best = candidate;
    }
  } while (best.turns.length < size);
  return best;
}
