// What reading a table whole costs where its row-level security policy is one the worker cannot read (observer.c's
// scan_guard): a chat app in the style of a hosted Postgres one, its users one role told apart by a setting, each
// watching its channel's latest messages, which a policy limits to the channels it is a member of.
//
//   env -u NODE_COMPAT nub bench/hidden-cost.ts --url <a throwaway server's superuser URL> --policy definer|subselect|owner
//     [--users 100] [--per-channel 10] [--seconds 20] [--rate 20] [--out <file.jsonl>]
//
//   definer    using (is_member(channel_id)), a SECURITY DEFINER function of the members table: the worker cannot read it
//   definer-set  using (channel_id in (select my_channels())), a SECURITY DEFINER function that returns the user's
//              channels, hashed as the sub-select of #171 is: the worker reads the list
//   subselect  using (channel_id in (select channel_id from members where user_id = <the user>)): a hashed sub-select (#171)
//   owner      using (author = <the user>): a term the worker reads
//
// Each user watches `select id, author, body from messages where channel_id = $1 order by id desc limit 20` for its own
// channel. Writers insert a message into a random channel, or edit a random older one, at --rate a second. Reported per
// write: the worker's reruns, probes and delta-path changes, the worker's CPU (by ps) and the time kyber.server() says its
// runs and probes took, and the latency from an insert's commit to its delivery to each member of its channel; with
// the worker's memory per live query.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type LiveQuery } from "../src/index.ts";
import { Postgres } from "../test/reference/index.ts";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    policy: { type: "string", default: "definer" },
    users: { type: "string", default: "100" },
    "per-channel": { type: "string", default: "10" },
    seconds: { type: "string", default: "20" },
    rate: { type: "string", default: "20" },
    db: { type: "string", default: "kyber_hidden_cost" },
    label: { type: "string", default: "" },
    "member-writes": { type: "string", default: "0" },
    out: { type: "string" },
  },
});
const policy = args.policy!;
const USERS = Number(args.users);
const PER = Number(args["per-channel"]);
const CHANNELS = Math.max(1, Math.ceil(USERS / PER));
const SECONDS = Number(args.seconds);
const RATE = Number(args.rate);
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]! : NaN);
const r2 = (n: number) => Math.round(n * 100) / 100;

const db = args.db!;
const root = new Postgres(args.url!, { max: 1 });
await root.query(`drop database if exists ${db} with (force)`);
await root.query("drop role if exists kc_app");
await root.query(`create database ${db}`);
await root.query("create role kc_app login");
const at = Object.assign(new URL(args.url!), { pathname: `/${db}` }).href;
const admin = new Postgres(at, { max: 2 });
await admin.query("create extension kyber");
await admin.query("create table members (user_id int not null, channel_id int not null, primary key (user_id, channel_id))");
await admin.query(`insert into members select u, 1 + (u - 1) / ${PER} from generate_series(1, ${USERS}) u`);
await admin.query("create table messages (id bigint generated always as identity primary key, channel_id int not null, author int not null, body text not null, sent float8 not null default 0)");
await admin.query("create index on messages (channel_id, id)");
await admin.query(`insert into messages (channel_id, author, body) select 1 + g % ${CHANNELS}, 1 + g % ${USERS}, 'hello ' || g from generate_series(1, ${CHANNELS * 50}) g`);
await admin.query("create function me() returns int language sql stable as $$ select current_setting('app.user')::int $$");
if (policy === "definer") {
  await admin.query("create function is_member(c int) returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select exists (select 1 from members where channel_id = c and user_id = current_setting('app.user')::int) $$");
  await admin.query("create policy member on messages using (is_member(channel_id))");
} else if (policy === "definer-set") {
  await admin.query("create function my_channels() returns setof int language sql stable security definer set search_path = public, pg_temp as $$ select channel_id from members where user_id = current_setting('app.user')::int $$");
  await admin.query("create policy member on messages using (channel_id in (select my_channels()))");
} else if (policy === "subselect") {
  await admin.query("create policy member on messages using (channel_id in (select channel_id from members where user_id = current_setting('app.user')::int))");
} else if (policy === "owner") {
  await admin.query("create policy member on messages using (author = current_setting('app.user')::int)");
} else throw new Error(`--policy is definer, definer-set, subselect or owner, not ${policy}`);
await admin.query("alter table messages enable row level security");
await admin.query("grant select on messages to kc_app");
// A SECURITY DEFINER helper is there because the role cannot read the members table itself.
if (!policy.startsWith("definer")) await admin.query("grant select on members to kc_app");
await admin.query("analyze");

const server = async () => JSON.parse(((await admin.query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as Record<string, any>;
const cpu = (pid: number) => {
  // ps's cumulative CPU time, [[dd-]hh:]mm:ss.cc
  const t = execFileSync("ps", ["-o", "time=", "-p", String(pid)]).toString().trim();
  const parts = t.split(":").map(Number);
  return parts.reduce((a, b) => a * 60 + b, 0);
};

// One client per 100 users, each user's live query as its identity.
const clients = Array.from({ length: Math.ceil(USERS / 100) }, () => new Postgres(at, { max: 4 }));
const writer = new Postgres(at, { max: 4 });
const lat: number[] = [];
let deliveries = 0;
const lives: LiveQuery<any>[] = [];
const t0 = now();
const sql = "select id, author, body, sent from messages where channel_id = $1 order by id desc limit 20";
for (let u = 1; u <= USERS; u++) {
  const channel = 1 + Math.floor((u - 1) / PER);
  const live = await clients[(u - 1) % clients.length]!.as({ role: "kc_app", settings: { "app.user": String(u) } }).watch<{ id: string; sent: number }>(sql, [channel], { key: (r: { id: string }) => r.id });
  lives.push(live);
  void (async () => {
    try {
      for await (const b of live.batches()) {
        const t = now();
        deliveries++;
        for (const e of b.events as any[]) if (e.kind === "added" && e.row.sent > 0) lat.push(t - e.row.sent);
      }
    } catch {}
  })();
}
await Promise.all(lives.map((l) => l.sync()));
const subscribeMs = now() - t0;
await sleep(1000);

const before = await server();
const pid = before.worker as number;
const cpu0 = cpu(pid);
let made = 0;
let inserts = 0;
const per = 1000 / RATE;
const start = now();
const end = start + SECONDS * 1000;
let i = 0;
while (now() < end) {
  const due = start + i++ * per;
  const wait = due - now();
  if (wait > 0) await sleep(wait);
  const channel = 1 + Math.floor(Math.random() * CHANNELS);
  if (i % 2 === 0) {
    await writer.query("insert into messages (channel_id, author, body, sent) values ($1, $2, $3, $4)", [channel, 1 + (channel - 1) * PER, `m${i}`, now()]);
    inserts++;
  } else await writer.query("update messages set body = body || '.' where id = (select id from messages where channel_id = $1 order by id limit 1 offset $2)", [channel, Math.floor(Math.random() * 30)]);
  made++;
}
await Promise.all(lives.map((l) => l.sync({ timeout: 120_000 }).catch(() => {})));
const caught = now() - end;
const after = await server();
const cpu1 = cpu(pid);
const line = {
  label: args.label,
  policy,
  users: USERS,
  channels: CHANNELS,
  writes: made,
  rate: RATE,
  subscribe_s: r2(subscribeMs / 1000),
  reruns_per_write: r2((after.reruns - before.reruns) / made),
  probes_per_write: r2((after.probes - before.probes) / made),
  deltas_per_write: r2((after.deltas - before.deltas) / made),
  worker_cpu_ms_per_write: r2(((cpu1 - cpu0) * 1000) / made),
  run_probe_ms_per_write: r2((after.run_ms - before.run_ms + after.probe_ms - before.probe_ms) / made),
  latency_ms: { p50: r2(pct(lat, 0.5)), p99: r2(pct(lat, 0.99)), max: r2(pct(lat, 1)), n: lat.length, expected: inserts * PER },
  catch_up_ms: r2(caught),
  memory_per_query_kb: r2(after.memory / 1024 / after.queries),
  coarse_queries: after.coarse,
  queries: after.queries,
};
// Writes to the members table, each changing nothing: what the worker does for one.
const MW = Number(args["member-writes"]);
if (MW > 0) {
  const a = await server();
  const c0 = cpu(pid);
  for (let w = 0; w < MW; w++) {
    await writer.query("update members set channel_id = channel_id where user_id = $1", [1 + Math.floor(Math.random() * USERS)]);
    await sleep(100);
  }
  await Promise.all(lives.map((l) => l.sync({ timeout: 120_000 }).catch(() => {})));
  const b = await server();
  Object.assign(line, {
    member_writes: MW,
    member_reruns_per_write: r2((b.reruns - a.reruns) / MW),
    member_probes_per_write: r2((b.probes - a.probes) / MW),
    member_cpu_ms_per_write: r2(((cpu(pid) - c0) * 1000) / MW),
  });
}
console.log(JSON.stringify(line));
if (args.out) appendFileSync(args.out, `${JSON.stringify(line)}\n`);
await Promise.all(lives.map((l) => l.close().catch(() => {})));
await Promise.all([...clients.map((c) => c.end()), writer.end(), admin.end()]);
await root.query(`drop database if exists ${db} with (force)`);
await root.query("drop role if exists kc_app");
await root.end();
process.exit(0);
