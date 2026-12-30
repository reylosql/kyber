// Short seeded histories of ordinary SQL, each held to Postgres at every state a live query delivers, and made small when one fails.
//
// What they look for is a write that changes which rows a query reads and leaves its answer as it was: the first of several matches goes, and a later write to the one after it is the first to show. `history.ts` writes long histories under many queries at once, in every mode of decoding and crash; these are a dozen transactions over two small tables, about one shape of query each (EXISTS, IN, min and max, LIMIT 1, a window, a policy and the rest: kybersql/test/stateful/plan.ts), so that a failure is short to begin with and a replay takes a fraction of a second.
//
// After each commit every query is run as its own role and settings, by a client of its own, and the result is the history's next state. A live query may skip states, never go back, never show one that is not there; and once sync() resolves, its result is a run's (kybersql/test/stateful/oracle.ts). Nothing repairs a wrong result first: the database has the delta path's checks, scrubs and probation off, and a replay in which the worker counted one fails.
//
//   env -u NODE_COMPAT nub extension/test/hunt/stateful.ts --url <url of a throwaway server> [--seed 0] [--seeds <as many as there are shapes> | --minutes <n>] \
//     [--only <regex of shapes>] [--set <setting>=<value> …] [--db kyber_stateful] [--log <server log>] [--out <directory>] [--max-failures 3]
//   env -u NODE_COMPAT nub extension/test/hunt/stateful.ts --url <url> --replay <a failure's .json> [--whole] [--times 5] [--set <setting>=<value> …]
//
// It makes and drops the database it names, so several run at once on one server under names of their own, and creates the extension in the database of --url if it is not there. `--set` gives that database a setting: `kyber.delta_path=off` holds the same histories to runs alone, whose read sets meet the same hazard.
//
// A seed is a plan and nothing else is: the tables, their rows, the queries and every statement in order. A failure leaves out of its plan what it can while what is left fails the same way (the same wrong result where the same one is right, at the same commit, answered by the same path, after the same commit before it), and is written to --out three ways: `.json` to replay, `.sql` to read or run by hand, and the seed, which makes the whole plan again. It exits nonzero on a failure, and where it proved nothing: no state compared, a history in which no match went and then the one after it, each answered by the path its shape is for, or a shape that --minutes left no time for. A catalog change on its way through decoding, autovacuum's above all, sends a commit to a run: a history that lost the pair it opens with this way, and met no other, is replayed, once, and a run with more of them than chance brings fails.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { makePlan, type Plan, planSql, shapes } from "../../../kybersql/test/stateful/plan.ts";
import { answeredBy, Bench, type Counts, type Failure, mostAgain, noCounts } from "../../../kybersql/test/stateful/replay.ts";
import { reduce } from "../../../kybersql/test/stateful/shrink.ts";
import { scanServer } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    db: { type: "string", default: "kyber_stateful" },
    seed: { type: "string", default: "0" },
    seeds: { type: "string" },
    minutes: { type: "string" },
    only: { type: "string" },
    set: { type: "string", multiple: true, default: [] },
    log: { type: "string" },
    out: { type: "string", default: "/tmp/kyber-stateful" },
    "max-failures": { type: "string", default: "3" },
    replay: { type: "string" },
    whole: { type: "boolean", default: false },
    times: { type: "string", default: "5" },
  },
});
if (!args.url) throw new Error("--url names no server");
const settings = Object.fromEntries(
  args.set.map((s) => {
    const at = s.indexOf("=");
    if (at < 1) throw new Error(`--set takes <setting>=<value>, not ${s}`);
    return [s.slice(0, at), s.slice(at + 1)];
  }),
);
const logStart = args.log ? statSync(args.log).size : 0;
const began = Date.now();
const bench = await Bench.open(args.url, args.db, settings);
/** A wrong result stays wrong here, so a replay of one need not wait long to say so. */
const again = async (plan: Plan): Promise<Failure | undefined> => (await bench.replay(plan, { grace: 100 })).failure;

/** What a failure writes: both plans, each whole, so that neither a change to the generator nor the seed's loss takes it. */
type Saved = { seed: number; settings: Record<string, string>; failure: Failure; whole: Plan; reduced?: Plan; confirmed?: string };

if (args.replay) {
  const saved = JSON.parse(readFileSync(args.replay, "utf8")) as Saved;
  const plan = args.whole ? saved.whole : (saved.reduced ?? saved.whole);
  let failed = 0;
  for (let i = 0; i < Number(args.times); i++) {
    const failure = await again(plan);
    if (failure) failed++;
    console.log(failure ? `failed: ${JSON.stringify(failure, null, 1)}` : "passed");
  }
  console.log(`${failed} of ${args.times} replays failed; saved was: ${saved.failure.kind}, answered by ${answeredBy[saved.failure.path]}`);
  await bench.close();
  process.exit(failed ? 1 : 0);
}

const only = shapes.filter((s) => !args.only || new RegExp(args.only).test(s.name));
if (!only.length) throw new Error(`no shape matches --only ${args.only}`);
mkdirSync(args.out, { recursive: true });
const report = async (plan: Plan, failure: Failure): Promise<void> => {
  console.log(`FAILURE seed ${plan.seed}, ${failure.shape}: ${failure.kind}, transaction ${failure.tx}, answered by ${answeredBy[failure.path]}; making it small`);
  const small = await reduce(plan, failure, again);
  const saved: Saved = { seed: plan.seed, settings, failure: small?.failure ?? failure, whole: plan, ...(small && { reduced: small.plan, confirmed: `${small.confirmed} of ${small.of}` }) };
  const file = join(args.out, `stateful-${plan.seed}-${failure.shape.replace(/\W+/g, "-")}`);
  writeFileSync(`${file}.json`, JSON.stringify(saved, null, 1));
  const sql = planSql(small?.plan ?? plan);
  const detail = `${JSON.stringify(saved.failure, null, 1).replace(/^/gm, "-- ")}\n`;
  writeFileSync(`${file}.sql`, `${sql}${detail}`);
  if (small) console.log(`  ${plan.steps.length} steps and ${Object.values(plan.rows).flat().length} rows came down to ${small.plan.steps.length} and ${Object.values(small.plan.rows).flat().length} in ${small.replays} replays; it fails ${small.confirmed} of ${small.of} times`);
  else console.log("  it did not fail again the same way, alone or whole, so nothing was left out of it");
  console.log(`${sql}${detail}  replay it: env -u NODE_COMPAT nub extension/test/hunt/stateful.ts --url <url>${args.set.map((s) => ` --set ${s}`).join("")} --replay ${file}.json`);
};

const by = new Map<string, { histories: number; counts: Counts }>();
const failures: Failure[] = [];
const unseen: string[] = [];
/** Histories replayed because catalog changes took the pair they open with, and they met no other. */
const replayed: string[] = [];
const last = args.minutes ? Infinity : Number(args.seed) + Number(args.seeds ?? only.length);
let seed = Number(args.seed);
for (; seed < last && (!args.minutes || Date.now() - began < Number(args.minutes) * 60_000) && failures.length < Number(args["max-failures"]); seed++) {
  const plan = makePlan(seed, only);
  const { failure, counts, again: twice } = await bench.meet(plan, { grace: 1000 });
  if (twice) replayed.push(`seed ${seed}, ${plan.shape}`);
  // Beside queries of other shapes, what the worker counted is not one shape's.
  const key = plan.queries.some((q) => q.shape !== plan.shape) ? "(several shapes)" : plan.shape;
  const row = by.get(key) ?? { histories: 0, counts: noCounts() };
  row.histories++;
  for (const k of Object.keys(counts) as (keyof Counts)[]) row.counts[k] += counts[k];
  by.set(key, row);
  if (!failure) {
    if (!counts.pairs) unseen.push(`seed ${seed}, ${plan.shape}${twice ? ", replayed" : ""} (${JSON.stringify(counts)})`);
    continue;
  }
  failures.push(failure);
  await report(plan, failure);
}
await bench.close();

const total = noCounts();
for (const { counts } of by.values()) for (const k of Object.keys(counts) as (keyof Counts)[]) total[k] += counts[k];
console.table(Object.fromEntries([...by].sort(([a], [b]) => (a < b ? -1 : 1)).map(([shape, { histories, counts }]) => [shape, { histories, ...counts }])));

// What the run proved nothing about fails it too.
const idle: string[] = [];
if (!total.compared || !total.states) idle.push("no result was compared");
// Seeds take the shapes in turn.
const reached = seed - Number(args.seed);
if (args.minutes && !failures.length && reached < only.length) idle.push(`${args.minutes} minutes were enough for ${reached} of ${only.length} shapes`);
idle.push(...unseen.map((s) => `${s}: no match taken away and then the one after it, each answered by the path the shape is for`));
if (replayed.length > mostAgain(reached)) idle.push(`catalog changes took the pair that ${replayed.length} of ${reached} histories open with, and ${mostAgain(reached)} is the most that chance brings: ${replayed.join("; ")}`);
const server = args.log ? scanServer(args.log, logStart, began) : undefined;
const said = server ? [...server.traps, ...server.signals, ...server.sanitizer, ...server.probation, ...server.mismatches] : [];
for (const line of [...idle.map((s) => `PROVED NOTHING: ${s}`), ...said.map((s) => `SERVER: ${s}`)]) console.log(line);
console.log(`summary ${JSON.stringify({ seeds: reached, from: Number(args.seed), settings, failures: failures.length, replayed: replayed.length, seconds: Math.round((Date.now() - began) / 1000), ...total })}`);
process.exit(failures.length || idle.length || said.length ? 1 : 0);
