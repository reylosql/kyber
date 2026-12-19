// Whether the worker's reruns of live queries over rows their role cannot see leak those rows' values through time.
//
// An attacker role subscribes K statements over a table under a row-level security policy the worker cannot weigh a
// decoded row by (a plpgsql membership function), each made expensive by a sub-select over generate_series and each
// with its own bound on a column of rows the policy hides from it: `secret > 1000`, `> 2000`, ... A victim role writes
// one hidden row's `secret`. The attacker also watches a cheap canary of its own, which it writes every few
// milliseconds: the worker is one process per database, so the canary's deliveries come late by however long the
// worker spent rerunning the statements the hidden write reached. The script reports, per victim write, the true
// number of bounds the value passed and what the canary saw, and how many bits of the value one write leaks.
//
//   env -u NODE_COMPAT nub bench/hidden-timing.ts --url <a throwaway server's superuser URL> [--k 15] [--burn 200000]
//     [--writes 80] [--gap 700] [--canary 2] [--noise 0] [--noise-queries 40] [--noise-burn 20000] [--out <file.jsonl>]
//
// Each victim write's canary series is read three ways: the jumps in its latency (blocks, one a rerun), the sum of
// their heights (busy), and its total lateness (excess). JUMP_MS sets the jump a block takes, 8 by default.
//
// --noise N has a third role write its own table N times a second under --noise-queries live queries of its own, each a
// sub-select over generate_series of --noise-burn rows: other load on the same worker.
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Postgres } from "../test/reference/index.ts";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    k: { type: "string", default: "15" },
    burn: { type: "string", default: "200000" },
    writes: { type: "string", default: "80" },
    gap: { type: "string", default: "700" },
    canary: { type: "string", default: "2" },
    noise: { type: "string", default: "0" },
    "noise-queries": { type: "string", default: "40" },
    "noise-burn": { type: "string", default: "20000" },
    db: { type: "string", default: "kyber_timing" },
    out: { type: "string" },
    label: { type: "string", default: "" },
  },
});
const K = Number(args.k);
const BURN = Number(args.burn);
const WRITES = Number(args.writes);
const GAP = Number(args.gap);
const CANARY = Number(args.canary);
const NOISE = Number(args.noise);
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r1 = (n: number) => Math.round(n * 10) / 10;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : NaN;
};

const db = args.db!;
const at = (user?: string) => Object.assign(new URL(args.url!), { pathname: `/${db}`, ...(user ? { username: user } : {}) }).href;
const root = new Postgres(args.url!, { max: 1 });
const [ALICE, BOB, CAROL] = ["kt_alice", "kt_bob", "kt_carol"];
await root.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${db}' and pid <> pg_backend_pid()`);
await root.query(`drop database if exists ${db} with (force)`);
for (const r of [ALICE, BOB, CAROL]) await root.query(`drop role if exists ${r}`);
await root.query(`create database ${db}`);
for (const r of [ALICE, BOB, CAROL]) await root.query(`create role ${r} login`);
const admin = new Postgres(at(), { max: 2 });
await admin.query("create extension kyber");
await admin.query(`grant create on schema public to ${ALICE}, ${CAROL}`);
await admin.query("create table crew (uid name, team int, primary key (uid, team))");
await admin.query(`insert into crew values ('${ALICE}', 1), ('${BOB}', 2)`);
// A membership policy the worker cannot weigh a decoded row by: a plpgsql function's.
await admin.query("create function is_member(t int) returns boolean language plpgsql stable as $$ begin return exists (select 1 from crew where uid = current_user and team = t); end $$");
await admin.query("create table docs (id int primary key, team int not null, secret int not null)");
await admin.query("alter table docs enable row level security");
await admin.query("create policy member on docs using (is_member(team))");
await admin.query("insert into docs select g, 1 + g % 2, 0 from generate_series(1, 200) g");
await admin.query(`grant select on crew to ${ALICE}, ${BOB}`);
await admin.query(`grant select on docs to ${ALICE}`);
await admin.query(`grant select, update on docs to ${BOB}`);
await admin.query("analyze docs");

const alice = new Postgres(at(ALICE), { max: 4 });
const aliceW = new Postgres(at(ALICE), { max: 1 });
const bob = new Postgres(at(BOB), { max: 1 });
await alice.query("create table canary (id int primary key, v bigint not null)");
await alice.query("insert into canary values (1, 0)");
const server = async () => JSON.parse(((await admin.query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as Record<string, any>;

// Noise: another role's own table and live queries, written at a steady rate.
const carol = new Postgres(at(CAROL), { max: 4 });
const carolW = new Postgres(at(CAROL), { max: 2 });
const noiseLives: { close(): Promise<void> }[] = [];
if (NOISE > 0) {
  await carol.query("create table feed (id int primary key, room int not null, x int not null)");
  await carol.query("insert into feed select g, g % 20, 0 from generate_series(1, 400) g");
  for (let q = 0; q < Number(args["noise-queries"]); q++)
    noiseLives.push(await carol.watch(`select (select count(*) from generate_series(1, ${Number(args["noise-burn"]) + q})) as burn, count(*) as n, sum(x) as s from feed where room = ${q % 20}`));
}

// The attacker's statements: each bound in its own, each costly.
const bounds = Array.from({ length: K }, (_, i) => (i + 1) * 1000);
const burnSql = (t: number) => `select (select count(*) from generate_series(1, ${BURN + t})) as burn, (select count(*) from docs where team = 2 and secret > ${t}) as n`;
const lives = [];
for (const t of bounds) lives.push(await alice.watch(burnSql(t)));

// Calibration, canary quiet: the reruns one victim write makes, as the superuser reads them.
const truth = (v: number) => bounds.filter((t) => v > t).length;
const cal: { v: number; k: number; reruns: number; probes: number; run_ms: number }[] = [];
await sleep(300);
for (const v of [500, 1500, 2500, 4500, (K + 0.5) * 1000, 700, 3500]) {
  const a = await server();
  await bob.query("update docs set secret = $1 where id = 1", [Math.round(v)]);
  await sleep(Math.max(GAP, 50 * K));
  const b = await server();
  cal.push({ v: Math.round(v), k: truth(v), reruns: b.reruns - a.reruns, probes: b.probes - a.probes, run_ms: r1(b.run_ms - a.run_ms) });
}
console.log(JSON.stringify({ calibration: cal }));

// The canary: written every CANARY ms, each write's commit time kept, each delivery timed.
const commits = new Map<number, number>();
const delivered: { v: number; t: number }[] = [];
const canary = await alice.watch<{ v: string }>("select v from canary where id = 1");
let stop = false;
void (async () => {
  for await (const b of canary.batches()) {
    const t = now();
    let top = -1;
    for (const e of b.events as any[]) if (e.row && Number(e.row.v) > top) top = Number(e.row.v);
    if (top >= 0) delivered.push({ v: top, t });
    if (stop) break;
  }
})();
const canaryLoop = (async () => {
  let seq = 0;
  while (!stop) {
    const due = now() + CANARY;
    seq++;
    await aliceW.query("update canary set v = $1 where id = 1", [seq]);
    commits.set(seq, now());
    const w = due - now();
    if (w > 0) await sleep(w);
  }
})();
const noiseLoop = (async () => {
  if (NOISE <= 0) return;
  let i = 0;
  const per = 1000 / NOISE;
  const start = now();
  while (!stop) {
    const due = start + ++i * per;
    const w = due - now();
    if (w > 0) await sleep(w);
    await carolW.query("update feed set x = x + 1 where id = $1", [1 + (i * 7919) % 400]);
  }
})();

await sleep(1500);
const writes: { v: number; k: number; t: number }[] = [];
for (let i = 0; i < WRITES; i++) {
  // A bucket uniformly at random, then a value within it.
  const bucket = Math.floor(Math.random() * (K + 1));
  const v = bucket * 1000 + 100 + Math.floor(Math.random() * 800);
  const t = now();
  await bob.query("update docs set secret = $1 where id = 1", [v]);
  writes.push({ v, k: truth(v), t });
  await sleep(Math.max(GAP, 300 + K * 50) + Math.random() * 50);
}
await sleep(500);
stop = true;
await canaryLoop;
await noiseLoop;
await aliceW.query("update canary set v = v + 1 where id = 1");

// Each canary write's latency: from its commit to the first delivery that shows it.
const lat: { s: number; c: number; l: number }[] = [];
{
  let d = 0;
  for (const [s, c] of [...commits.entries()].sort((a, b) => a[0] - b[0])) {
    while (d < delivered.length && delivered[d]!.v < s) d++;
    if (d >= delivered.length) break;
    lat.push({ s, c, l: delivered[d]!.t - c });
  }
}
// Quiet: canary writes in the second before the first victim write.
const quiet = lat.filter((x) => x.c < writes[0]!.t - 100).map((x) => x.l);
const base = median(quiet);
const JUMP = Number(process.env.JUMP_MS ?? 8);
const features = writes.map((w, i) => {
  const end = Math.min((writes[i + 1]?.t ?? Infinity) - 20, w.t + 150 + K * 45);
  const win = lat.filter((x) => x.c >= w.t && x.c < end);
  const excess = win.reduce((a, x) => a + Math.max(0, x.l - base), 0);
  const max = win.reduce((a, x) => Math.max(a, x.l), 0);
  // The time from the write until the canary is back to its quiet latency for good.
  let settled = 0;
  for (const x of win) if (x.l > base + 3) settled = x.c + x.l - w.t;
  // Blocks: each time the canary's latency jumps up by JUMP ms or more from one write to the next, the worker began a
  // rerun as long as that; busy is the sum of each block's first latency, the worker's time in them.
  let blocks = 0;
  let busy = 0;
  let prev = base;
  for (const x of win) {
    if (x.l - prev >= JUMP) {
      blocks++;
      busy += x.l;
    }
    prev = x.l;
  }
  return { v: w.v, k: w.k, n: win.length, excess: r1(excess), max: r1(max), settled: r1(settled), blocks, busy: r1(busy) };
});

// Decode: least squares of each feature on k, then the nearest k; bits from the confusion matrix.
const decode = (key: "excess" | "max" | "settled" | "blocks" | "busy") => {
  const xs = features.map((f) => f.k);
  const ys = features.map((f) => f[key]);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const slope = xs.reduce((a, x, i) => a + (x - mx) * (ys[i]! - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const icept = my - slope * mx;
  const guess = ys.map((y) => Math.max(0, Math.min(K, key === "blocks" ? y : Math.round((y - icept) / slope))));
  const exact = guess.filter((g, i) => g === xs[i]).length / xs.length;
  const within1 = guess.filter((g, i) => Math.abs(g - xs[i]!) <= 1).length / xs.length;
  // Mutual information of the true k and the guess, from their joint counts.
  const joint = new Map<string, number>();
  const pk = new Map<number, number>();
  const pg = new Map<number, number>();
  xs.forEach((x, i) => {
    const g = guess[i]!;
    joint.set(`${x},${g}`, (joint.get(`${x},${g}`) ?? 0) + 1);
    pk.set(x, (pk.get(x) ?? 0) + 1);
    pg.set(g, (pg.get(g) ?? 0) + 1);
  });
  const n = xs.length;
  let mi = 0;
  for (const [key2, c] of joint) {
    const [x, g] = key2.split(",").map(Number) as [number, number];
    mi += (c / n) * Math.log2((c / n) / ((pk.get(x)! / n) * (pg.get(g)! / n)));
  }
  // Residual spread around the fit, in units of k.
  const resid = ys.map((y, i) => (y - icept) / slope - xs[i]!);
  const sd = Math.sqrt(resid.reduce((a, r) => a + r * r, 0) / resid.length);
  return { feature: key, slope: r1(slope), intercept: r1(icept), exact: r1(exact * 100), within1: r1(within1 * 100), mi_bits: Math.round(mi * 100) / 100, resid_sd_k: Math.round(sd * 100) / 100 };
};
const s = await server();
const summary = {
  label: args.label,
  k: K,
  burn: BURN,
  writes: WRITES,
  noise: NOISE,
  ideal_bits: Math.round(Math.log2(K + 1) * 100) / 100,
  canary_quiet_ms: { p50: r1(base), p99: r1([...quiet].sort((a, b) => a - b)[Math.floor(quiet.length * 0.99)] ?? NaN), n: quiet.length },
  decodes: [decode("blocks"), decode("busy"), decode("excess")],
  run_ms_per_rerun: r1(s.run_ms / Math.max(1, s.reruns)),
};
console.log(JSON.stringify(summary));
for (const f of features.slice(0, 12)) console.log(JSON.stringify(f));
if (args.out) appendFileSync(args.out, `${JSON.stringify({ summary, calibration: cal, features, writes: writes.map((w) => ({ k: w.k, t: r1(w.t - writes[0]!.t) })), lat: lat.map((x) => [r1(x.c - writes[0]!.t), r1(x.l)]) })}\n`);
await Promise.all([...lives, canary, ...noiseLives].map((l) => l.close().catch(() => {})));
await Promise.all([alice.end(), aliceW.end(), bob.end(), carol.end(), carolW.end(), admin.end()]);
await root.query(`drop database if exists ${db} with (force)`);
for (const r of [ALICE, BOB, CAROL]) await root.query(`drop role if exists ${r}`);
await root.end();
process.exit(0);
