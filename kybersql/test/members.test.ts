// Rows picked by another table's rows: the messages of the rooms a user is in, by a sub-select, a join or a row-level security policy. A message to a room the user is not in reaches none of their live queries, and every change to either table delivers what a fresh run returns, whichever way Postgres joins them. In a database of its own, with no check in spare time, so that a change missed stays missed; KYBER_ORACLE sets the rounds.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { type LiveQuery } from "../src/index.ts";
import { Postgres } from "./reference/index.ts";
import { dropWithWorker, liveSkip, onRing, randomFrom, sameAsRun, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const oracle = Number(process.env.KYBER_ORACLE ?? 0);
const skip = await liveSkip(url);
const name = "kyber_test_members";

/** One way for Postgres to join: the others are made dear. */
const plans: Record<string, Record<string, string>> = {
  "its own choice": {},
  "a hash join": { enable_nestloop: "off", enable_mergejoin: "off" },
  "a nested loop": { enable_hashjoin: "off", enable_mergejoin: "off" },
  "a nested loop that keeps nothing": { enable_hashjoin: "off", enable_mergejoin: "off", enable_memoize: "off", enable_material: "off", enable_bitmapscan: "off" },
  "a merge join": { enable_hashjoin: "off", enable_nestloop: "off" },
  "a merge join of rows in an index's order": { enable_hashjoin: "off", enable_nestloop: "off", enable_seqscan: "off", enable_bitmapscan: "off" },
  "no scan of a whole table": { enable_seqscan: "off" },
  "a hash join of rows in an index's order": { enable_nestloop: "off", enable_mergejoin: "off", enable_seqscan: "off", enable_bitmapscan: "off", enable_sort: "off" },
  "a nested loop of rows in an index's order": { enable_hashjoin: "off", enable_mergejoin: "off", enable_seqscan: "off", enable_bitmapscan: "off", enable_sort: "off", enable_material: "off" },
  "no index": { enable_indexscan: "off", enable_indexonlyscan: "off", enable_bitmapscan: "off" },
  "little memory": { work_mem: "64kB", hash_mem_multiplier: "1" },
};

describe("rows picked by another table's rows", { skip }, () => {
  const db = url ? Object.assign(new URL(url), { pathname: `/${name}` }).href : "";
  const admin = new Postgres(url!, { max: 1 });
  const sql = new Postgres(db, { max: 6 });
  const server = async () => JSON.parse(((await sql.query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as { checks: number; delta_mismatches: number };
  const drop = async () => {
    await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${name}' and backend_type = 'kyber worker'`);
    for (let i = 0; i < 100 && (await admin.query(`select 1 from pg_replication_slots where database = '${name}' and active`)).length > 0; i++) await sleep(50);
    await dropWithWorker(admin, name);
  };
  before(async () => {
    await drop();
    await admin.query(`create database ${name} template template0`);
    await sql.query("create extension kyber");
    await sql.query(`alter database ${name} set kyber.delta_scrub_share = 0`);
    await sql.query(`alter database ${name} set kyber.delta_check_seconds = 3600`);
    await sql.query(`alter database ${name} set kyber.rerun_max_share = 100`);
    // Before Postgres 18 a join made dear costs enough for its every run to be compiled.
    await sql.query(`alter database ${name} set jit = off`);
    await sql.query("do $$ begin if not exists (select from pg_roles where rolname = 'kyber_member') then create role kyber_member nologin; end if; end $$");
    await sql.query("grant usage on schema public to kyber_member");
  });
  after(async () => {
    try {
      await sql.end();
      await drop();
    } finally {
      await admin.end();
    }
  });

  let tables = 0;
  /** Messages in rooms, and who is in each: a room is a value of `type`, made from a number by `room`. */
  const pair = async (type: string, room: (n: string) => string, users: number, rooms: number, messages: number) => {
    const n = ++tables;
    const t = { msg: `msg_${n}`, mem: `mem_${n}`, usr: `usr_${n}` };
    await sql.query(`create table ${t.usr} (id int primary key, name text not null default '')`);
    await sql.query(`insert into ${t.usr} select g from generate_series(0, ${users - 1}) g`);
    await sql.query(`create table ${t.mem} (usr int not null, room ${type} not null, role text not null default 'reader', seen int not null default 0, primary key (usr, room))`);
    await sql.query(`insert into ${t.mem} select u, ${room(`(u * 5 + r * 3) % ${rooms}`)} from generate_series(0, ${users - 1}) u, generate_series(0, 2) r on conflict do nothing`);
    await sql.query(`create table ${t.msg} (id int primary key, room ${type}, usr int, done boolean not null default false, at int not null, n int not null default 0)`);
    await sql.query(`insert into ${t.msg} select g * 10, ${room(`g % ${rooms}`)}, g % ${users}, g % 3 = 0, g / 4 from generate_series(1, ${messages}) g`); // with room for others between
    await sql.query(`create index on ${t.msg} (room, id)`);
    await sql.query(`create index on ${t.msg} (at)`);
    await sql.query(`analyze ${t.msg}, ${t.mem}, ${t.usr}`);
    await sql.query(`create function ${t.mem}_of(int) returns setof ${type} language sql stable as $$ select room from ${t.mem} where usr = $1 $$`);
    await sql.query(`grant select on ${t.msg}, ${t.mem}, ${t.usr} to kyber_member`);
    return t;
  };
  type Pair = Awaited<ReturnType<typeof pair>>;

  /** Every way here to ask for the messages of user $1's rooms, or of something they decide. */
  const asked = ({ msg, mem, usr }: Pair): Record<string, string> => ({
    "in": `select id, n from ${msg} where room in (select room from ${mem} where usr = $1) order by id`,
    "in, the last few": `select id, n from ${msg} where room in (select room from ${mem} where usr = $1) order by id desc limit 5`,
    "in, or another reason": `select id, n from ${msg} where done or room in (select room from ${mem} where usr = $1) order by id`,
    "in, with the arm first": `select id, n from ${msg} where (room in (select room from ${mem} where usr = $1) or n > 2) and not done order by id`,
    "in a function's": `select id, n from ${msg} where room in (select ${mem}_of($1)) order by id desc limit 7`,
    "exists": `select id, n from ${msg} m where not done and exists (select from ${mem} r where r.room = m.room and r.usr = $1) order by id desc limit 6`,
    "not exists": `select id, n from ${msg} m where not exists (select from ${mem} r where r.room = m.room and r.usr = $1) order by id desc limit 5`,
    "a join": `select m.id, m.n, r.role from ${msg} m join ${mem} r on r.room = m.room where r.usr = $1 order by m.id`,
    "a join, the last few": `select m.id, m.n, r.role, r.seen from ${msg} m join ${mem} r on r.room = m.room where r.usr = $1 order by m.id desc limit 5`,
    "the last few, with a role where there is one": `select m.id, m.n, r.role from ${msg} m left join ${mem} r on r.room = m.room and r.usr = $1 where m.n >= 0 order by m.id desc limit 6`,
    "rooms from the user's on": `select m.id, m.n, r.room as after from ${msg} m join ${mem} r on m.room >= r.room where r.usr = $1 and m.id < 400 order by m.id, r.room`,
    "rooms up to the user's": `select m.id, m.n from ${msg} m where exists (select from ${mem} r where r.room > m.room and r.usr = $1) order by m.id desc limit 5`,
    "a join by role": `select m.id, m.n from ${msg} m join ${mem} r on r.room = m.room and r.usr = $1 and r.role <> 'muted' where not m.done order by m.at desc, m.id desc limit 6`,
    "a page of two joins": `select m.id, m.n, u.name from ${msg} m left join ${usr} u on u.id = m.usr join ${mem} r on r.room = m.room and r.usr = $1 order by m.at, m.id limit 4 offset 3`,
    "a join to a few ids": `select m.id, m.n from ${msg} m join ${mem} r on r.room = m.room and r.usr = $1 where m.id in (30, 40, 50, 60, 70) order by m.id`,
    "a join to one id": `select m.id, m.n, m.usr from ${msg} m join ${mem} r on r.room = m.room and r.usr = $1 where m.id = 60`,
    "rooms, with what is in them": `select r.room, m.id, m.n from ${mem} r left join ${msg} m on m.room = r.room and not m.done where r.usr = $1 order by r.room, m.id`,
    "rooms with nothing to do": `select r.room from ${mem} r where r.usr = $1 and not exists (select from ${msg} m where m.room = r.room and not m.done) order by r.room`,
    "counts": `select m.room, count(*) as c, sum(m.n) as s from ${msg} m join ${mem} r on r.room = m.room where r.usr = $1 group by m.room order by m.room`,
    "rooms, each with its count": `select r.room, r.seen, x.c from ${mem} r left join (select room, count(*) as c from ${msg} group by room) x on x.room = r.room where r.usr = $1 order by r.room`,
    "busy rooms, each with its last": `select r.room, x.last from ${mem} r join (select room, done, max(id) as last from ${msg} where n >= 0 group by room, done having count(*) > 4) x on x.room = r.room and not x.done where r.usr = $1 order by r.room`,
    "rooms, each with its days": `select r.room, x.days from ${mem} r left join (select room, count(*) as days from (select distinct room, at from ${msg}) d group by room) x on x.room = r.room where r.usr = $1 order by r.room`,
    "rooms by how many are in them": `select r.room, x.rooms from ${mem} r join (select c, count(*) as rooms from (select room, count(*) as c from ${msg} group by room) y group by c) x on x.c >= r.usr where r.usr = $1 order by r.room, x.c`,
    "each user's count": `select u.id, (select count(*) from ${msg} m join ${mem} r on r.room = m.room where r.usr = u.id and m.n >= 0) as c from ${usr} u where u.id in ($1, $1 + 1, $1 + 2) order by u.id`,
    "each user's, or another reason": `select u.id, (select count(*) from ${msg} m where m.n > 3 or m.room in (select room from ${mem} where usr = u.id)) as c from ${usr} u where u.id in ($1, $1 + 1, $1 + 2) order by u.id`,
    "a few ids, each looked up": `select u.id, (select m.n from ${msg} m where m.id = u.id * 10 and exists (select from ${mem} r where r.room = m.room and r.usr = $1)) as n from ${usr} u order by u.id`,
    "the end of the list": `select m.id, m.n from ${msg} m join ${mem} r on r.room = m.room and r.usr = $1 order by m.id limit 5 offset 52`,
    "among the last few": `select m.id, m.n from (select * from ${msg} order by id desc limit 8) m join ${mem} r on r.room = m.room and r.usr = $1 order by m.id`,
    "rooms among the last few": `select r.room, r.seen from ${mem} r where r.usr = $1 and exists (select from (select room from ${msg} order by id desc limit 6) m where m.room = r.room) order by r.room`,
    "users with a room among the last few": `select u.id from ${usr} u where exists (select from (select room, usr from ${msg} order by id desc limit 4) m where m.room >= (select room from ${mem} where usr = $1 order by room limit 1) and m.usr >= u.id - 4) order by u.id`,
    "the last of each": `select r.room, x.id, x.n from ${mem} r cross join lateral (select id, n from ${msg} m where m.room = r.room order by id desc limit 2) x where r.usr = $1 order by r.room, x.id`,
  });

  type Live = { text: string; params: number[]; what: string; live: LiveQuery<Record<string, unknown>[]>; client: Pick<Postgres, "query"> };
  const compare = async (lives: Live[], when: string) => {
    for (const { text, params, what, live, client } of lives) {
      await live.sync();
      await sameAsRun(live.data, client, text, params, `${when}: ${what}`);
    }
  };

  const types: [string, (n: string) => string, (n: number) => unknown][] = [
    ["int", (n) => `(${n})`, (n) => n],
    ["text", (n) => `'r' || (${n})`, (n) => `r${n}`],
    ["varchar(20)", (n) => `'r' || (${n})`, (n) => `r${n}`],
    ["uuid", (n) => `md5((${n})::text)::uuid`, (n) => n],
    ["numeric", (n) => `(${n})::numeric`, (n) => n],
  ];
  for (const [type, room] of types)
    test(`rooms of ${type}: every change to either table delivers what a run returns, however they are joined`, async () => {
      const users = 8;
      const rooms = 13;
      const rand = randomFrom(Number(process.env.KYBER_ORACLE_SEED ?? 31) + type.length);
      const t = await pair(type, room, users, rooms, 240);
      const ways = Object.entries(plans);
      // Each statement under every plan where the rooms are numbers, and under two of them for the other types.
      const lives: Live[] = [];
      for (const [i, [form, text]] of Object.entries(asked(t)).entries())
        for (const [j, [plan, settings]] of ways.entries()) {
          if (form === "counts") continue; // a count can go stale without any of this: reylosql/kyber#159
          if (type !== "int" && (i + j) % 4 !== 0) continue;
          const client = sql.as({ settings });
          // Three users of each, which one executor may run in turn.
          for (const usr of [i + j, i + j + 3, i + j + 4]) lives.push({ text, params: [usr % users], what: `${form}, by ${plan}, as ${usr % users}`, client, live: await client.watch(text, [usr % users]) });
          if (process.env.PLANS && type === "int") console.log(`PLAN ${form} / ${plan}: ${(await client.query<Record<string, string>>(`explain (costs off) ${text.replaceAll("$1", "3")}`)).map((r) => Object.values(r)[0]!.replace(/^( *)(->)?/, (m) => `${Math.floor(m.length / 6)}`)).filter((l) => !/^\d(Filter|Index Cond|Sort Key|Presorted|Group Key|Hash Cond|Cache|Recheck|Join Filter)/.test(l)).join(" | ")}`);
        }
      await compare(lives, "at first");
      let next = 240;
      const r = () => room(String(rand(rooms)));
      const id = () => 10 * (rand(3) ? next - rand(12) : 1 + rand(next));
      const message = (id: number) => `insert into ${t.msg} (id, room, usr, done, at) values (${id}, ${r()}, ${rand(users)}, ${rand(3) === 0}, ${Math.floor(id / 40) - rand(3)}) on conflict do nothing`;
      const write = (): string => {
        switch (rand(14)) {
          case 0: return message(10 * ++next);
          case 1: return message(id() - 1 - rand(9));
          case 2: return `update ${t.msg} set room = ${rand(6) ? r() : "null"} where id = ${id()}`;
          case 3: return `update ${t.msg} set room = ${r()} where id = ${10 * (1 + rand(7))}`;
          case 4: return `update ${t.msg} set done = not done where id = ${id()}`;
          case 5: return `update ${t.msg} set n = n + 1 where id = ${id()}`;
          case 6: return `delete from ${t.msg} where id = ${id()}`;
          case 7: return `update ${t.msg} set at = ${rand(Math.floor(next / 4) + 2)} where id = ${id()}`;
          case 8:
          case 9: return `insert into ${t.mem} values (${rand(users)}, ${r()}) on conflict do nothing`;
          case 10: return `delete from ${t.mem} where usr = ${rand(users)} and room = ${r()}`;
          case 11: return `update ${t.mem} set role = case role when 'muted' then 'reader' else 'muted' end where usr = ${rand(users)} and room = ${r()}`;
          case 12: return `with gone as (delete from ${t.mem} where usr = ${rand(users)} and room = ${r()} returning *) insert into ${t.mem} (usr, room) select usr, ${r()} from gone on conflict do nothing`;
          default: return `update ${t.mem} set seen = seen + 1 where usr = ${rand(users)}`;
        }
      };
      const rounds = Math.max(type === "int" ? 30 : 12, oracle * 2);
      for (let round = 0; round < rounds; round++) {
        const writes = Array.from({ length: 1 + rand(3) }, write);
        // Together, or one commit each.
        if (rand(2)) await sql.query(`do $do$ begin ${writes.join("; ")}; end $do$`);
        else for (const w of writes) await sql.query(w);
        await compare(lives, `round ${round}, after ${writes.join("; ")}`);
      }
      for (const { live, what } of lives) assert.equal(live.repairCount, 0, what);
      assert.equal((await server()).delta_mismatches, 0);
      await Promise.all(lives.map(({ live }) => live.close()));
    });

  test("a policy on the members table: every change to either table delivers what each user may read", async () => {
    const t = await pair("int", (n) => `(${n})`, 8, 13, 240);
    const rand = randomFrom(Number(process.env.KYBER_ORACLE_SEED ?? 37));
    await sql.query(`create function ${t.msg}_mine() returns setof int language sql stable security definer as $$ select room from public.${t.mem} where usr = current_setting('app.uid')::int $$`);
    const policies = [
      `room in (select room from ${t.mem} where usr = (select current_setting('app.uid')::int))`,
      `exists (select from ${t.mem} r where r.room = ${t.msg}.room and r.usr = current_setting('app.uid')::int)`,
      `room in (select ${t.msg}_mine())`,
      `usr = current_setting('app.uid')::int or room in (select room from ${t.mem} where usr = current_setting('app.uid')::int and role <> 'muted')`,
    ];
    await sql.query(`alter table ${t.msg} enable row level security`);
    const texts = [`select id, n from ${t.msg} order by id desc limit 6`, `select id, n from ${t.msg} where not done order by id`, `select room, count(*) as c from ${t.msg} group by room order by room`];
    for (const policy of policies) {
      await sql.query(`create policy mine on ${t.msg} using (${policy})`);
      const lives: Live[] = [];
      for (let w = 0; w < 24; w++) {
        const uid = w % 8;
        const client = sql.as({ role: "kyber_member", settings: { "app.uid": String(uid), ...Object.values(plans)[w % Object.keys(plans).length]! } });
        const text = texts[w % 3]!;
        lives.push({ text, params: [], what: `${policy}: ${text} as ${uid}`, client, live: await client.watch(text, []) });
      }
      await compare(lives, "at first");
      for (let round = 0; round < Math.max(20, oracle); round++) {
        const writes = Array.from({ length: 1 + rand(2) }, () => {
          switch (rand(6)) {
            case 0: return `insert into ${t.msg} (id, room, usr, at) select max(id) + 1, ${rand(13)}, ${rand(8)}, 0 from ${t.msg}`;
            case 1: return `update ${t.msg} set room = ${rand(13)} where id = (select max(id) - ${rand(9)} from ${t.msg})`;
            case 2: return `update ${t.msg} set done = not done where id = ${10 * (1 + rand(240))}`;
            case 3: return `insert into ${t.mem} values (${rand(8)}, ${rand(13)}) on conflict do nothing`;
            case 4: return `delete from ${t.mem} where usr = ${rand(8)} and room = ${rand(13)}`;
            default: return `update ${t.mem} set role = case role when 'muted' then 'reader' else 'muted' end where usr = ${rand(8)}`;
          }
        });
        for (const w of writes) await sql.query(w);
        await compare(lives, `round ${round}, after ${writes.join("; ")}`);
      }
      await Promise.all(lives.map(({ live }) => live.close()));
      await sql.query(`drop policy mine on ${t.msg}`);
    }
  });

  test("a message to a room nobody reads is checked against no read set", async (ctx) => {
    if (await onRing(sql)) return ctx.skip("the commit ring goes by the pages a run locked");
    // Under the 20,000 rows whose keys a table's read set holds: a count of them all is made before the join says which it keeps.
    const t = await pair("int", (n) => `(${n})`, 300, 1000, 15_000);
    await sql.query(`insert into ${t.mem} select 0, r from generate_series(0, 399) r on conflict do nothing`); // more rooms than a table's ranges
    await sql.query(`delete from ${t.mem} where room = 999 or (usr = 0 and room = 500)`);
    await sql.query(`insert into ${t.mem} values (7, 500) on conflict do nothing`);
    await sql.query(`analyze ${t.mem}`);
    const forms = asked(t);
    for (const form of ["in", "in, the last few", "exists", "a join", "a join, the last few", "a join by role", "counts", "rooms, each with its count"])
      for (const plan of ["its own choice", "a hash join", "a nested loop"]) {
        // This loop reads the counts for each of the user's rooms, and it is the rooms that pick them.
        if (form === "rooms, each with its count" && plan === "a nested loop") continue;
        const client = sql.as({ settings: plans[plan]! });
        const lives = await Promise.all(Array.from({ length: 40 }, (_, usr) => client.watch<Record<string, unknown>>(forms[form]!, [usr])));
        const insert = async (room: number) => {
          const before = (await server()).checks;
          await sql.query(`insert into ${t.msg} (id, room, usr, at) select max(id) + 1, ${room}, 1, max(at) + 1 from ${t.msg}`);
          for (const live of lives) await live.sync();
          return (await server()).checks - before;
        };
        await insert(999); // the first write to a table builds its index
        const nobody = await insert(999);
        const some = await insert(500);
        const ours = Array.from({ length: 40 }, (_, usr) => usr);
        const readers = (await sql.query<{ usr: number }>(`select usr from ${t.mem} where room = 500`)).filter((m) => ours.includes(m.usr)).length;
        assert.equal(nobody, 0, `${form}, by ${plan}: ${nobody} read sets checked for a message to a room none of 40 users is in`);
        assert.ok(some >= 1 && some <= 4 * readers, `${form}, by ${plan}: ${some} read sets checked for a message to a room ${readers} of 40 users are in`);
        await sameAsRun(lives[7]!.data, client, forms[form]!, [7], `${form}, by ${plan}`);
        await Promise.all(lives.map((l) => l.close()));
      }
  });

  test("a user in no room joins one, and a message there reaches them", async () => {
    const t = await pair("int", (n) => `(${n})`, 12, 13, 240);
    await sql.query(`delete from ${t.mem} where usr = 11`);
    const forms = asked(t);
    for (const [plan, settings] of Object.entries(plans)) {
      const client = sql.as({ settings });
      const lives: Live[] = [];
      for (const [form, text] of Object.entries(forms)) lives.push({ text, params: [11], what: `${form}, by ${plan}`, client, live: await client.watch(text, [11]) });
      await compare(lives, "in no room");
      await sql.query(`insert into ${t.msg} (id, room, usr, at) select max(id) + 1, 4, 1, max(at) + 1 from ${t.msg}`);
      await compare(lives, "a message to a room they are not in");
      await sql.query(`insert into ${t.mem} values (11, 4)`);
      await compare(lives, "they joined it");
      await sql.query(`insert into ${t.msg} (id, room, usr, at) select max(id) + 1, 4, 1, max(at) + 1 from ${t.msg}`);
      await compare(lives, "a message there");
      await sql.query(`update ${t.mem} set room = 5 where usr = 11`);
      await sql.query(`update ${t.msg} set room = 5 where id = (select max(id) from ${t.msg})`);
      await compare(lives, "they moved, and a message after them");
      await sql.query(`delete from ${t.mem} where usr = 11`);
      await compare(lives, "they left");
      await Promise.all(lives.map(({ live }) => live.close()));
    }
  });

  /** One statement under one plan, as each of `params`, compared after every write. */
  const follow = async (text: string, plan: string, params: number[][], steps: string[]) => {
    const client = sql.as({ settings: plans[plan]! });
    const lives: Live[] = [];
    for (const p of params) lives.push({ text, params: p, what: `${text}, by ${plan}, with ${p.join(", ")}`, client, live: await client.watch(text, p) });
    await compare(lives, "at first");
    for (const step of steps) {
      await sql.query(step);
      await compare(lives, `after ${step}`);
    }
    await Promise.all(lives.map(({ live }) => live.close()));
  };
  const inOrder = "a nested loop of rows in an index's order";
  /** Both ways a nested loop has of checking a room: against each of the user's few, or by looking it up, which Postgres does once they are many. */
  const many = async (t: Pair) => {
    await sql.query(`insert into ${t.mem} select u, r from generate_series(0, 7) u, generate_series(100, 199) r on conflict do nothing`);
    await sql.query(`analyze ${t.mem}`);
  };

  test("a row found by its id and dropped by a join is heard of as it moves to a room the join takes", async () => {
    const t = await pair("int", (n) => `(${n})`, 8, 13, 240);
    // User 3 is in rooms 2, 5 and 8.
    const moves = [1, 2, 3, 4, 5, 6, 7].flatMap((u) => [`update ${t.msg} set room = 12, n = n + 1 where id = ${u * 10}`, `update ${t.msg} set room = ${[2, 5, 8][u % 3]} where id = ${u * 10}`]);
    for (let i = 0; i < 2; i++) {
      await follow(asked(t)["a few ids, each looked up"]!, inOrder, [[3]], [...moves, ...moves]);
      await follow(asked(t)["a join to a few ids"]!, inOrder, [[3]], [...moves, ...moves]);
      await many(t);
    }
  });

  test("a list read again for every row above it, and left early the last time, is known only as far as it was read", async () => {
    const t = await pair("int", (n) => `(${n})`, 8, 13, 240);
    await sql.query(`delete from ${t.mem} where usr = 1`);
    await sql.query(`insert into ${t.mem} values (1, 1), (1, 2), (1, 3)`);
    // The last message is in the last of the user's rooms, and no other of the last six is in any.
    await sql.query(`update ${t.msg} set room = case id when 2400 then 3 else 12 end where id > 2300`);
    await follow(asked(t)["rooms among the last few"]!, inOrder, [[1]], [`insert into ${t.msg} (id, room, usr, at) values (2385, 1, 1, 0)`, `insert into ${t.msg} (id, room, usr, at) values (2375, 2, 1, 0)`, `delete from ${t.msg} where id = 2385`]);
  });

  test("a join that looked nothing up says nothing of its scan, whoever the plan last ran for", async () => {
    const t = await pair("int", (n) => `(${n})`, 8, 13, 240);
    await sql.query(`delete from ${t.mem} where usr in (1, 2)`);
    await sql.query(`insert into ${t.mem} values (1, 1), (2, 2)`);
    const text = `select m.id, m.n from ${t.msg} m join ${t.mem} r on r.room = m.room and r.usr = $1 where m.id = $2`;
    // Ids 5 and 6 are nobody's yet: the second and third runs find no message, and look no room up.
    for (const id of [5, 6]) {
      await follow(text, inOrder, [[1, 10], [2, id], [1, id]], [`insert into ${t.msg} (id, room, usr, at) values (${id}, 2, 1, 0)`, `update ${t.msg} set room = 1 where id = ${id}`, `delete from ${t.msg} where id = ${id}`, `insert into ${t.msg} (id, room, usr, at) values (${id}, 1, 1, 0)`]);
      await many(t);
    }
  });

  test("a user in hundreds of rooms hears of a message in each of them", async () => {
    const rooms = 400; // more than a table's ranges
    const t = await pair("int", (n) => `(${n})`, 2, rooms + 1, 2000);
    await sql.query(`insert into ${t.mem} select 0, r from generate_series(0, ${rooms - 1}) r on conflict do nothing`);
    await sql.query(`analyze ${t.mem}`);
    const texts = ["a join", "the last of each", "in"].map((form) => asked(t)[form]!);
    const client = sql.as({ settings: plans["a nested loop that keeps nothing"]! });
    const lives = await Promise.all(texts.map((text) => client.watch<Record<string, unknown>>(text, [0])));
    for (let room = 0; room < rooms; room++) {
      await sql.query(`insert into ${t.msg} (id, room, usr, at) values (${100_000 + room}, ${room}, 1, 0)`);
      for (const [i, live] of lives.entries()) {
        await live.sync();
        assert.ok(live.data.some((row) => row.id === 100_000 + room), `${texts[i]}: a message in room ${room}`);
      }
    }
    for (const [i, live] of lives.entries()) await sameAsRun(live.data, client, texts[i]!, [0], texts[i]!);
    await Promise.all(lives.map((live) => live.close()));
  });
});
