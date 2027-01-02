// Makes a failing plan small: leaves out queries, transactions, statements, rows and settings while what is left still fails the same way.
//
// The same way is the same commit, answered by the same path, after the same commit that handed the query over to the match it took, with the same wrong result and the same right one. Anything looser slips: a missed change becomes an error the smaller plan happens to have, or a wrong probe becomes a run's.
import type { Plan, Step } from "./plan.ts";
import type { Failure } from "./replay.ts";

const COMPARED = ["kind", "shape", "tx", "path", "handoff", "actual", "expected", "error"] as const;
export const sameFailure = (a: Failure, b: Failure): boolean => COMPARED.every((k) => a[k] === b[k]);

/**
 * The fewest of `items` with which `fails` still holds, by delta debugging: chunks left out, from halves down to one item,
 * until no single one can go. `fails` holds of all of them on the way in.
 */
export const minimize = async <T>(items: readonly T[], fails: (kept: readonly T[]) => Promise<boolean>): Promise<readonly T[]> => {
  let kept = items;
  for (let size = Math.ceil(kept.length / 2); size > 0; ) {
    let went = false;
    for (let at = 0; at < kept.length; ) {
      const without = [...kept.slice(0, at), ...kept.slice(at + size)];
      if (await fails(without)) {
        kept = without;
        went = true;
      } else at += size;
    }
    if (size === 1 && !went) break;
    size = size === 1 ? 1 : Math.ceil(size / 2);
  }
  return kept;
};

/** A plan less what says nothing: an end of a transaction that writes nothing, a second sync with nothing between. */
const tidy = (plan: Plan): Plan => {
  const writing = new Set(plan.steps.flatMap((s) => ("sql" in s ? [s.tx] : [])));
  const steps = plan.steps.filter((s) => !("end" in s) || writing.has(s.tx));
  return { ...plan, steps: steps.filter((s, i) => !("sync" in s && i > 0 && "sync" in steps[i - 1]!)) };
};

/** A plan with one of its queries alone. */
const alone = (plan: Plan, query: number): Plan => ({
  ...plan,
  queries: [plan.queries[query]!],
  steps: plan.steps.flatMap((s): Step[] => {
    if ("watch" in s) return s.watch === query ? [{ watch: 0 }] : [];
    if ("rewatch" in s) return s.rewatch === query ? [{ rewatch: 0 }] : [];
    if (!("end" in s) || !s.takes) return [s];
    const { takes, ...end } = s;
    return [takes.query === query ? { ...end, takes: { ...takes, query: 0 } } : end];
  }),
});

/** Each transaction's statements together, at its end: the same commits in the same order, with no two open at once. */
const serial = (plan: Plan): Plan => ({
  ...plan,
  steps: plan.steps.flatMap((s) => {
    if ("sql" in s) return plan.steps.some((e) => "end" in e && e.tx === s.tx) ? [] : [s];
    return "end" in s ? [...plan.steps.filter((w) => "sql" in w && w.tx === s.tx), s] : [s];
  }),
});

const size = (plan: Plan): number => plan.steps.length + plan.extras.length + Object.values(plan.rows).flat().length + plan.queries.reduce((n, q) => n + 1 + Object.keys(q.identity.settings ?? {}).length, 0);

export type Reduction = {
  plan: Plan;
  failure: Failure;
  /** How many replays it took, and how many of the last `of`, all of the plan it came to, failed the same way. */
  replays: number;
  confirmed: number;
  of: number;
};

/**
 * Reduces a plan that failed. `run` replays one and returns its failure, if any. Where the plan fails the same way every time,
 * so does what it comes to: with an index or a row less, what a turn costs can leave the worker to probe one time and run the
 * next. Where it does not, each smaller one gets several tries. Returns undefined when the plan does not fail again the same
 * way at all.
 */
export const reduce = async (plan: Plan, found: Failure, run: (plan: Plan) => Promise<Failure | undefined>, { most = 400, of = 3 }: { most?: number; of?: number } = {}): Promise<Reduction | undefined> => {
  let replays = 0;
  const replay = (p: Plan) => (replays++, run(p));
  /** Each plan taken on the way, the last the smallest. */
  const taken: { plan: Plan; failure: Failure }[] = [];
  let steady = false;
  // The query that failed, alone: what the worker counts is then its own, and says which path it took. Beside others that is all of theirs together.
  const others = found.query !== undefined && plan.queries.length > 1;
  for (const start of others ? [alone(plan, found.query!), plan] : [plan]) {
    // It fails every time once `of` replays in a row fail the same way as each other. One before them may not: a catalog change from before, still on its way through decoding, sends a replay to a run that the next ones have no need of.
    const failures: Failure[] = [];
    for (let i = 0, row = 0; i < 2 * of && row < of && (i < of || failures.length > 0); i++) {
      const failure = await replay(start);
      const same = failure && sameFailure(start === plan ? failure : { ...failure, path: found.path, handoff: found.handoff }, found);
      row = !same ? 0 : row > 0 && sameFailure(failure, failures.at(-1)!) ? row + 1 : 1;
      if (same) failures.push(failure);
      steady = row === of;
    }
    if (!failures[0]) continue;
    const times = (one: Failure) => failures.filter((f) => sameFailure(f, one)).length;
    taken.push({ plan: start, failure: failures.reduce((most, f) => (times(f) >= times(most) ? f : most)) });
    break;
  }
  if (!taken[0]) return undefined;

  const { failure: target } = taken[0];
  const best = () => taken.at(-1)!;
  const seen = new Set<string>([JSON.stringify(best().plan)]);
  const fails = async (candidate: Plan): Promise<boolean> => {
    const key = JSON.stringify(candidate);
    if (key === JSON.stringify(best().plan)) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    for (let tries = steady ? 2 : 5, failed = 0; tries > 0 && replays < most; tries--) {
      const failure = await replay(candidate);
      if (failure && sameFailure(failure, target)) failed++;
      else if (steady) return false;
      if (failed < (steady ? 2 : 1)) continue;
      taken.push({ plan: candidate, failure: failure! });
      return true;
    }
    return false;
  };
  /** Leaves out what it can of one list in the plan as it stands. */
  const pass = async <T>(list: (from: Plan) => readonly T[], keep: (from: Plan, kept: readonly T[]) => Plan) => {
    const from = best().plan;
    await minimize(list(from), (kept) => fails(tidy(keep(from, kept))));
  };
  const loose = (s: Step) => "sql" in s || "sync" in s || "rewatch" in s;

  for (let before = Infinity; size(best().plan) < before && replays < most; ) {
    before = size(best().plan);
    // Nothing after the failure had a part in it.
    await fails({ ...best().plan, steps: best().plan.steps.slice(0, best().failure.step + 1) });
    await pass((p) => [...new Set(p.steps.flatMap((s) => ("tx" in s ? [s.tx] : [])))], (p, kept) => ({ ...p, steps: p.steps.filter((s) => !("tx" in s) || kept.includes(s.tx)) }));
    await fails(tidy(serial(best().plan)));
    await pass((p) => p.steps.filter(loose), (p, kept) => ({ ...p, steps: p.steps.filter((s) => !loose(s) || kept.includes(s)) }));
    await pass((p) => Object.values(p.rows).flat(), (p, kept) => ({ ...p, rows: { items: p.rows.items.filter((r) => kept.includes(r)), notes: p.rows.notes.filter((r) => kept.includes(r)) } }));
    await pass((p) => p.extras, (p, kept) => ({ ...p, extras: [...kept] }));
    await pass(
      (p) => p.queries.flatMap((q, query) => Object.keys(q.identity.settings ?? {}).map((name) => `${query} ${name}`)),
      (p, kept) => ({ ...p, queries: p.queries.map((q, query) => ({ ...q, identity: { ...q.identity, settings: Object.fromEntries(Object.entries(q.identity.settings ?? {}).filter(([name]) => kept.includes(`${query} ${name}`))) } })) }),
    );
  }

  for (;;) {
    const { plan: smallest, failure } = best();
    let confirmed = 0;
    for (let i = 0; i < of; i++) {
      const again = await replay(smallest);
      if (again && sameFailure(again, target)) confirmed++;
    }
    if (confirmed === of || !steady || taken.length === 1) return { plan: smallest, failure, replays, confirmed, of };
    taken.pop();
  }
};
