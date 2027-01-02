// A batch reads its rows as of one snapshot, and Postgres reads the catalog as it is now. So what a run works out holds only while nothing it depends on in the catalog has changed since that snapshot. Each test stops the worker at one point of a batch (kyber.gates), commits there, and holds every state delivered to the states the database had.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Postgres } from "./reference/index.ts";
import { dropWithWorker, faultsTest, later, liveSkip, onProbation, restartWorker, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);

/** The first of the worker's gates (worker.c, fault_gate), and its places: a batch about to take its first turn, a run whose executor has started, and one whose kept plan is verified and not yet read. */
const GATES = 9100;
const gate = { batch: GATES, started: GATES + 1, verified: GATES + 2 } as const;
type Row = Record<string, unknown>;

/** What a query is asked of, what wakes it, and what commits while its run is stopped, each a transaction. */
type Change = { name: string; setup: string[]; query: string; wake: string; commits: string[][]; undo?: string[]; only?: string };

const notes = [
  "create table notes (id int primary key, owner text not null, body text not null)",
  "insert into notes select g, case when g <= 3 then 'ada' else 'secret' end, 'note ' || g from generate_series(1, 6) g",
  "grant select on notes to kyber_moved_reader",
  "alter table notes enable row level security",
];
const owned = "create policy own on notes using (owner = 'ada')";
const all = "select id, owner from notes order by id";
const wake = "update notes set body = body || '.' where id = 1";
const gone = ["delete from notes where owner = 'secret'"];

/** Each ends in a state whose rows, read under the catalog the next commit leaves, are ones nobody could ever read; or whose one commit changes both. */
const changes: Change[] = [
  { name: "a policy opened once the rows it hid are gone", setup: [...notes, owned], query: all, wake, commits: [gone, ["alter policy own on notes using (true)"]] },
  { name: "a policy changed with the rows it is about", setup: [...notes, owned], query: all, wake, commits: [["update notes set owner = 'eve' where owner = 'ada'", "alter policy own on notes using (owner = 'eve')"]] },
  { name: "row security turned off", setup: [...notes, owned], query: all, wake, commits: [gone, ["alter table notes disable row level security"]] },
  {
    name: "row security turned on",
    setup: [...notes, owned, "alter table notes disable row level security", "update notes set owner = 'bob'"],
    query: all,
    wake,
    commits: [["update notes set owner = 'ada' where id > 1", "alter table notes enable row level security"]],
  },
  {
    name: "a function the policy calls replaced",
    setup: [...notes, "create function readable(who text) returns boolean stable language plpgsql as $$ begin return who = 'ada'; end $$", "create policy own on notes using (readable(owner))"],
    query: all,
    wake,
    commits: [gone, ["create or replace function readable(who text) returns boolean stable language plpgsql as $$ begin return true; end $$"]],
  },
  {
    name: "a function the policy inlines replaced",
    setup: [...notes, "create function readable(who text) returns boolean stable language sql as $$ select who = 'ada' $$", "create policy own on notes using (readable(owner))"],
    query: all,
    wake,
    commits: [gone, ["create or replace function readable(who text) returns boolean stable language sql as $$ select true $$"]],
  },
  {
    // What the statement calls once it is parsed again is Postgres's own function, which has no message.
    name: "a function the query calls dropped, so that it calls Postgres's own of that name",
    setup: [...notes, "create policy every_row on notes using (true)", "create function upper(who varchar) returns text immutable language sql as $$ select case who when 'ada' then 'ADA' else '' end $$"],
    query: "select id, owner from (select id, upper(owner::varchar) as owner from notes) n order by id",
    wake,
    commits: [gone, ["drop function upper(varchar)"]],
  },
  {
    name: "a role's membership granted",
    setup: [...notes, "revoke kyber_moved_team from kyber_moved_reader", "create policy own on notes using (owner = 'ada' or pg_has_role('kyber_moved_team', 'member'))"],
    query: all,
    wake,
    commits: [gone, ["grant kyber_moved_team to kyber_moved_reader"]],
    undo: ["revoke kyber_moved_team from kyber_moved_reader"],
  },
  {
    name: "the table granted",
    setup: [...notes, "revoke select on notes from kyber_moved_reader"],
    query: all,
    wake,
    commits: [gone, ["create policy own on notes using (true)", "grant select on notes to kyber_moved_reader"]],
    // A held query had the grant, and its loss is an error the database had.
    only: "a first run",
  },
  {
    name: "a view replaced",
    setup: [...notes, "create policy every_row on notes using (true)", "create view shown as select id, owner from notes where owner = 'ada'", "grant select on shown to kyber_moved_reader"],
    query: "select id, owner from shown order by id",
    wake,
    commits: [gone, ["create or replace view shown as select id, owner from notes"]],
  },
  { name: "a table emptied and filled again", setup: [...notes, owned], query: all, wake, commits: [["truncate notes", "insert into notes values (7, 'ada', 'new')"]] },
  { name: "a table rewritten", setup: [...notes, owned], query: all, wake, commits: [["alter table notes alter column id type int using id + 10"]] },
  {
    name: "a partition attached once another's rows are gone",
    setup: [
      "create table notes (id int, owner text not null, body text not null) partition by list (id)",
      "create table notes_1 partition of notes for values in (1, 2, 3)",
      "create table notes_4 (id int, owner text not null, body text not null)",
      "insert into notes_1 select g, 'ada', '' from generate_series(1, 3) g",
      "insert into notes_4 values (4, 'ada', '')",
      "grant select on notes to kyber_moved_reader",
    ],
    query: all,
    wake,
    commits: [["delete from notes where id > 1"], ["alter table notes attach partition notes_4 for values in (4)"]],
  },
];

describe("a batch's snapshot and the catalog", { skip }, () => {
  const name = "kyber_test_moved";
  const db = url ? Object.assign(new URL(url), { pathname: `/${name}` }).href : "";
  const admin = new Postgres(url!, { max: 1 });
  const sql = new Postgres(db, { max: 6 });
  /** The sessions that hold the gates, one at a time: an advisory lock is its session's. */
  const keepers = [0, 1].map(() => new Postgres(db, { max: 1 }));
  const reader = sql.as({ role: "kyber_moved_reader" });
  const server = async () => JSON.parse((await sql.query<{ s: string }>("select kyber.server() as s"))[0]!.s) as Record<string, number> & { probation_passes: number; probation_failures: number };
  const commit = (statements: string[]) => sql.transaction(async (tx) => void (await Promise.all(statements.map((s) => tx.query(s)))));

  before(async () => {
    if (!url) return;
    await dropWithWorker(admin, name);
    await admin.query(`create database ${name} template template0`);
    // Every turn a run, but for the tests that turn the path on; nothing put off by its share, and no limit for a run stopped at a gate to meet.
    for (const each of [`kyber.gates = ${GATES}`, "kyber.delta_path = off", "kyber.rerun_max_share = 100", "kyber.rerun_timeout = 0", "kyber.rerun_lock_timeout = 0"]) await admin.query(`alter database ${name} set ${each}`);
    for (const role of ["kyber_moved_reader", "kyber_moved_team"]) await admin.query(`do $$ begin create role ${role} nologin; exception when duplicate_object then null; end $$`);
    await sql.query("create extension kyber");
  });
  after(async () => {
    try {
      await Promise.all(keepers.map((k) => k.end()));
      await sql.end();
      await dropWithWorker(admin, name);
    } finally {
      await admin.end();
    }
  });

  const setUp = async (statements: string[]) => {
    await sql.query("drop schema if exists public cascade");
    await sql.query("create schema public");
    await sql.query("grant usage on schema public to public");
    for (const s of statements) await sql.query(s);
  };
  const hold = (at: number, by = 0) => keepers[by]!.query("select pg_advisory_lock($1::bigint)", [at]);
  const release = (at: number, by = 0) => keepers[by]!.query("select pg_advisory_unlock($1::bigint)", [at]);
  /** Whether the worker waits at a gate held. */
  const waiting = async (at: number) =>
    (await admin.query(`select 1 from pg_locks l join pg_stat_activity a using (pid) where l.locktype = 'advisory' and not l.granted and l.objid = ${at} and a.datname = '${name}' and a.backend_type = 'kyber worker'`)).length > 0;
  /** A wait that fails in time for the test to let its gates and locks go: one that outlives its test holds them against the next. */
  const until = async (what: string, ok: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 15_000;
    while (!(await ok())) {
      if (Date.now() > deadline) assert.fail(`not within 15 s: ${what}`);
      await sleep(5);
    }
  };
  const stopped = (at: number) => until(`the worker comes to gate ${at}`, () => waiting(at));
  /** Stops the worker at a gate on its way to what `start` sets off, commits there, and lets it go. */
  const meanwhile = async <T>(at: number, start: () => Promise<T>, commits: () => Promise<void>): Promise<T> => {
    await hold(at);
    let started: Promise<T>;
    try {
      started = later(start());
      await stopped(at);
      await commits();
    } finally {
      await release(at);
    }
    return await started;
  };
  /** Stops the worker at every gate it comes to from `start` on, and commits at each, until `over`. Returns how many there were. The next hold waits in line behind the worker before this one is let go, so the worker passes no gate unseen. */
  const everyTime = async (at: number, start: () => Promise<unknown>, commits: () => Promise<unknown>, over: () => boolean): Promise<number> => {
    let by = 0;
    let stops = 0;
    await hold(at, by);
    try {
      const started = later(start());
      for (; stops < 20; stops++) {
        await until(`the worker comes to gate ${at}, or it is over`, async () => over() || (await waiting(at)));
        if (over()) break;
        await commits();
        const next = later(hold(at, 1 - by));
        for (let i = 0; i < 1000 && (await admin.query(`select 1 from pg_locks where locktype = 'advisory' and not granted and objid = ${at} and mode = 'ExclusiveLock'`)).length === 0; i++) await sleep(1);
        await release(at, by);
        by = 1 - by;
        await next;
      }
      await started;
    } finally {
      await release(at, by);
    }
    return stops;
  };
  /** What a query of the reader's returns now: each state the database has had, as JSON. */
  const read = async (text: string, params: unknown[]) => JSON.stringify(await reader.query<Row>(text, params));

  /** A change no run can tie to what it read: a role's row, which as far as the worker can tell reaches every query. A function's reaches only the queries that call it. */
  const anyChange = () => sql.query("alter role kyber_moved_team connection limit 7");

  // A change that reaches every query makes the worker let go of every plan it keeps, so the run it wakes parses its statement as a first run does.
  const swept = ["a held query, its plan let go", "a family of three, its plan let go"] as const;
  const ways = ["a held query", "a first run", "a family of three", ...swept, "queries on the delta path"] as const;
  const neverHad = (way: (typeof ways)[number]) => {
    const family = way.startsWith("a family of three");
    for (const c of changes.filter((each) => (each.only ?? way) === way))
      faultsTest(`${way}: no state the database never had, with ${c.name} after the batch's snapshot`, { timeout: 60_000 }, async () => {
        await setUp(c.setup);
        const asked: [string, unknown[]][] =
          family
            ? // Queries that differ only in a parameter run as one family; the parameter keeps every row.
              [0, -1, -2].map((least) => [c.query.replace(" order by", " where id > $1 order by"), [least]])
            : way === "queries on the delta path"
              ? [[c.query, []], [c.query.replace("id, owner", "owner, count(*)::int as n").replace("order by id", "group by owner order by owner"), []], [`${c.query} limit 2`, []]]
              : [[c.query, []]];
        const had = asked.map(() => new Set<string>());
        const note = async () => void (await Promise.all(asked.map(async ([text, params], i) => had[i]!.add(await read(text, params).catch((e: unknown) => String(e))))));
        const seen = asked.map((): string[] => []);
        const open = () =>
          Promise.all(
            asked.map(async ([text, params], i) => {
              const l = await reader.watch<Row>(text, params, { onValue: (rows) => void seen[i]!.push(JSON.stringify(rows)) });
              seen[i]!.push(JSON.stringify(l.data));
              return l;
            }),
          );
        const commits = async () => {
          for (const each of c.commits) {
            await commit(each);
            await note();
          }
        };
        await note();
        let live: Awaited<ReturnType<typeof open>>;
        if (way === "a first run") live = await meanwhile(gate.batch, open, commits);
        else {
          live = await open();
          // The plan cache settles on the plan a family runs after five runs of it.
          for (let i = 0; family && i < 6; i++) {
            await sql.query(c.wake);
            await Promise.all(live.map((l) => l.sync()));
          }
          const { families } = await server();
          if (family) assert.ok(families! > 0, "the three run as one");
          await meanwhile(gate.batch, () => (swept.some((each) => each === way) ? anyChange() : sql.query(c.wake)), commits);
          await Promise.all(live.map((l) => l.sync()));
        }
        for (const [i, l] of live.entries()) {
          await l.sync();
          const now = await read(...asked[i]!);
          for (const state of [...seen[i]!, JSON.stringify(l.data)]) assert.ok(had[i]!.has(state), `delivered ${state}, where the database had only ${[...had[i]!].join(" then ")}`);
          assert.equal(JSON.stringify(l.data), now);
          await l.close();
        }
        for (const s of c.undo ?? []) await sql.query(s);
      });
  };
  for (const way of ways) if (way !== "queries on the delta path") neverHad(way);

  /** Commits that change the rows with what reads them, each of which makes a run of the new catalog over the old rows raise what no query ever would. */
  const raising = [
    {
      name: "a policy's cast",
      setup: [...notes, "create policy every_row on notes using (true)"],
      query: "select id, body from notes order by id",
      commit: ["update notes set body = id::text", "alter policy every_row on notes using (body::int > 0)"],
    },
    {
      // No run has watched the domain yet: a run that failed names nothing it depended on.
      name: "a domain's check",
      setup: [...notes, "create policy every_row on notes using (true)", "create domain short as text"],
      query: "select id, body::short as body from notes order by id",
      commit: ["update notes set body = 'n' || id", "alter domain short add check (length(value) = 2)"],
    },
  ];
  for (const c of raising)
    for (const way of ["a first run", "a held query", "a query just delivered under the bound"] as const)
      faultsTest(`${way} that fails on ${c.name}, only for a commit after its batch's snapshot, ends no live query`, { timeout: 60_000 }, async () => {
        await setUp(c.setup);
        let delivered = 0;
        const open = () => reader.watch<Row>(c.query, [], { onValue: () => void delivered++ });
        const live = way === "a first run" ? await meanwhile(gate.batch, open, () => commit(c.commit)) : await open();
        if (way === "a query just delivered under the bound") {
          const before = delivered;
          await everyTime(gate.started, () => sql.query(wake), anyChange, () => delivered > before);
        }
        if (way !== "a first run") await meanwhile(gate.batch, () => sql.query(wake), () => commit(c.commit));
        await live.sync();
        assert.equal(JSON.stringify(live.data), await read(c.query, []));
        await live.close();
      });

  faultsTest("a failure of a query's own ends it, with the catalog changing at every run", { timeout: 60_000 }, async () => {
    await setUp([...notes, "create policy every_row on notes using (true)"]);
    const live = await reader.watch<Row>("select id, 1 / (length(body) - 8) as n from notes order by id", []).catch((e: unknown) => e as Error);
    assert.ok(!(live instanceof Error));
    let error: unknown;
    const ended = (async () => {
      for await (const _ of live.batches());
    })().catch((e: unknown) => void (error = e));
    // 'note 1' and two characters: its length less eight is zero, at every snapshot from here on.
    const runs = await everyTime(
      gate.started,
      () => sql.query("update notes set body = 'note 1..' where id = 1"),
      anyChange,
      () => error !== undefined,
    );
    await ended;
    assert.match(String(error), /division by zero/);
    assert.equal(runs, 4, "a failure the catalog moved under is tried again three times, and then stands");
  });

  faultsTest("a function its policy calls, replaced once its run has started, shows no row it never showed", { timeout: 60_000 }, async () => {
    // Its body reads a table, whose lock takes in the messages that came: the row after the first is asked of the new body.
    const readable = (then: string) => `create or replace function readable(who text) returns boolean stable language plpgsql as $$ begin perform from lookup; return ${then}; end $$`;
    const c = { setup: [...notes, "create table lookup (id int)", "grant select on lookup to public", readable("who = 'ada'"), "create policy own on notes using (readable(owner))"], commits: [gone, [readable("true")]] };
    await setUp(c.setup);
    const seen: string[] = [];
    const had = new Set([await read(all, [])]);
    const live = await reader.watch<Row>(all, [], { onValue: (rows) => void seen.push(JSON.stringify(rows)) });
    await meanwhile(
      gate.started,
      () => sql.query(wake),
      async () => {
        for (const each of c.commits) {
          await commit(each);
          had.add(await read(all, []));
        }
      },
    );
    await live.sync();
    for (const state of seen) assert.ok(had.has(state), `delivered ${state}`);
    assert.equal(JSON.stringify(live.data), await read(all, []));
    await live.close();
  });

  // A run's kept plan is parsed after the parse that verified it: as it is made, where a change to the catalog let the last one go, or by the plan cache, where one emptied the worker's caches.
  const parsedAgain = { "made again": anyChange, "stale in the plan cache": () => commit(["alter table others set (fillfactor = 50)", wake]) };
  for (const [how, wakes] of Object.entries(parsedAgain))
    for (const [run, least] of Object.entries({ "a run": [0], "a family": [0, -1, -2] }))
      faultsTest(`a function made once ${run}'s plan is verified, which the plan then calls, reaches it, the plan ${how}`, { timeout: 60_000 }, async () => {
        await setUp([...notes, "create policy every_row on notes using (true)", "create table others ()"]);
        const text = "select id, owner from (select id, upper(owner::varchar) as owner from notes where id > $1) n order by id";
        const seen: string[] = [];
        const lives = await Promise.all(least.map((id) => reader.watch<Row>(text, [id], { onValue: (rows) => void seen.push(JSON.stringify(rows)) })));
        for (let i = 0; i < 6; i++) {
          await sql.query(wake);
          await Promise.all(lives.map((l) => l.sync()));
        }
        const had: string[] = [];
        // Each a statement of its own: Postgres keeps one a session has prepared, whatever functions of its names are made since.
        const note = async () => void had.push(await read(`${text} -- ${had.length}`, [0]));
        await note();
        await meanwhile(gate.verified, wakes, async () => {
          for (const each of [gone, ["create function upper(who varchar) returns text immutable language sql as $$ select 'mine: ' || who $$"]]) {
            await commit(each);
            await note();
          }
        });
        await Promise.all(lives.map((l) => l.sync()));
        for (const state of seen) assert.ok(had.includes(state), `delivered ${state}, where the database had only ${had.join(" then ")}`);
        for (const l of lives) {
          assert.equal(JSON.stringify(l.data), had.at(-1));
          await l.close();
        }
      });

  faultsTest("a function a statement calls, dropped as one query of it runs, reaches every query of it", { timeout: 60_000 }, async () => {
    // The run that comes next parses the statement again, for both queries, and finds Postgres's own function: what it calls from then on says nothing of the one dropped, which gave the other query its rows.
    await setUp([...notes, "create policy every_row on notes using (true)", "create function upper(who varchar) returns text immutable language sql as $$ select 'mine' $$"]);
    const text = "select id, upper(owner::varchar) as owner from notes where id = $1";
    const lives = await Promise.all([1, 2].map((id) => reader.watch<Row>(text, [id])));
    await Promise.all(lives.map((l) => l.sync()));
    await meanwhile(gate.batch, () => sql.query(wake), () => commit(["drop function upper(varchar)"]));
    for (const [i, l] of lives.entries()) {
      await l.sync();
      assert.equal(JSON.stringify(l.data), await read(text, [i + 1]), `query ${i + 1}`);
      await l.close();
    }
  });

  faultsTest("a change to the catalog at every run holds a query back for three runs, and no more", { timeout: 60_000 }, async () => {
    await setUp([...notes, owned]);
    let delivered = 0;
    const live = await reader.watch<Row>("select id, body from notes order by id", [], { onValue: () => void delivered++ });
    await live.sync();
    const before = delivered;
    // A message that names no relation: as far as the worker can tell, anything changed.
    const runs = await everyTime(
      gate.started,
      () => sql.query(wake),
      anyChange,
      () => delivered > before,
    );
    assert.equal(runs, 4, "three runs came to nothing, and the fourth was shown");
    await live.sync();
    assert.equal(JSON.stringify(live.data), await read("select id, body from notes order by id", []));
    await live.close();
  });

  faultsTest("past the bound, a role's membership granted once the rows it hid are gone shows no state the database never had", { timeout: 60_000 }, async () => {
    // Any role can change its own row, and send a query to the bound; only an admin of a role can change who is in it.
    await setUp([...notes, "revoke kyber_moved_team from kyber_moved_reader", "create policy own on notes using (owner = 'ada' or pg_has_role('kyber_moved_team', 'member'))"]);
    // With its body, which each wake changes: every run shown is a delivery.
    const query = "select id, owner, body from notes order by id";
    const seen: string[] = [];
    const had = new Set([await read(query, [])]);
    let delivered = 0;
    const live = await reader.watch<Row>(query, [], { onValue: (rows) => void (seen.push(JSON.stringify(rows)), delivered++) });
    const before = delivered;
    let stop = 0;
    try {
      const runs = await everyTime(
        gate.batch,
        () => sql.query(wake),
        async () => {
          if (++stop <= 3) await anyChange();
          else if (stop === 4) {
            for (const each of [gone, ["grant kyber_moved_team to kyber_moved_reader"]]) {
              await commit(each);
              had.add(await read(query, []));
            }
          }
        },
        () => delivered > before,
      );
      assert.ok(runs >= 4, `delivered after ${runs} runs`);
      await live.sync();
      for (const state of seen) assert.ok(had.has(state), `delivered ${state}, where the database had only ${[...had].join(" then ")}`);
      assert.equal(JSON.stringify(live.data), await read(query, []));
    } finally {
      await live.close();
      await sql.query("revoke kyber_moved_team from kyber_moved_reader");
    }
  });

  // Each of the two is put back three times and shown at its fourth turn: 8 runs where they take turns. A run past a batch's time (50 ms) ends the batch, before the other's turn if it comes second: with every run past it, the busy one has all four and one more ahead of the other's first, then one between each two of the other's, 12 in all. A machine that is sometimes that slow comes between, and a query held back for good meets everyTime's own end, at 20.
  for (const [how, ms] of [["", 0], [", each past a batch's time", 60]] as const)
    faultsTest(`a query whose every run meets a change${how} holds no other back`, { timeout: 60_000 }, async () => {
      await setUp([...notes, owned, "create table elsewhere (id int primary key, n int)", "insert into elsewhere values (1, 0)"]);
      let delivered = 0;
      const hot = await reader.watch<Row>("select id, body from notes order by id", []);
      const other = await sql.watch<Row>("select n from elsewhere", [], { onValue: () => void delivered++ });
      const before = delivered;
      const runs = await everyTime(
        gate.started,
        () => commit([wake, "update elsewhere set n = 1"]),
        async () => {
          await sql.query(wake);
          await anyChange();
          await sleep(ms);
        },
        () => delivered > before,
      );
      assert.ok(runs <= 12, `the other query was shown its commit only after ${runs} runs`);
      await Promise.all([hot.sync(), other.sync()]);
      assert.equal(other.data[0]!.n, 1);
      await hot.close();
      await other.close();
    });

  faultsTest("a run put back keeps its commits and its place: awaitTxId() and sync() wait for the run that shows them", { timeout: 60_000 }, async () => {
    const readable = (then: string) => `create or replace function readable(who text) returns boolean stable language sql as $$ select ${then} $$`;
    await setUp([...notes, readable("who = 'ada'"), "create policy own on notes using (readable(owner))", "create table elsewhere (id int primary key, n int)", "insert into elsewhere values (1, 0)"]);
    const query = "select id, owner, body from notes order by id";
    const live = await reader.watch<Row>(query, []);
    const other = await sql.watch<Row>("select n from elsewhere", []);
    const x = await meanwhile(
      gate.batch,
      () =>
        sql.transaction(async (tx) => {
          await tx.query(wake);
          return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
        }),
      async () => void (await anyChange()),
    );
    await live.awaitTxId(x);
    assert.equal(live.data[0]!.body, "note 1.");

    // The worker is in a batch of the other query's when a function the policy calls is replaced and a client asks for a position past it. Its next pass owes every query a run for that, and answers the client once they have had it: this query's run, put back, is still owed.
    await hold(gate.batch, 0);
    await sql.query("update elsewhere set n = 1");
    await stopped(gate.batch);
    await sql.query(readable("true"));
    const synced = live.sync();
    await sleep(100);
    await sql.query("update elsewhere set n = 2");
    const next = later(hold(gate.batch, 1));
    for (let i = 0; i < 1000 && (await admin.query(`select 1 from pg_locks where locktype = 'advisory' and not granted and objid = ${gate.batch} and mode = 'ExclusiveLock'`)).length === 0; i++) await sleep(1);
    await release(gate.batch, 0);
    await next;
    await stopped(gate.batch);
    await anyChange();
    await release(gate.batch, 1);
    await synced;
    assert.equal(JSON.stringify(live.data), await read(query, []));
    await live.close();
    await other.close();
  });

  test("a query slower than the time between two temporary tables still delivers", { timeout: 60_000 }, async () => {
    await setUp([...notes, owned]);
    const live = await reader.watch<{ n: string }>("select max(body) || count(g) as n from notes, generate_series(1, 40000) g", []);
    let over = false;
    let made = 0;
    const others = Promise.all(
      [1, 2].map(async () => {
        while (!over) {
          await sql.transaction(async (tx) => void (await tx.query("create temp table scratch (id int, mood text) on commit drop")));
          made++;
        }
      }),
    );
    try {
      for (let i = 0; i < 10; i++) {
        const x = await sql.transaction(async (tx) => {
          await tx.query("update notes set body = body || 'x' where id = 3");
          return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
        });
        await live.awaitTxId(x, { timeout: 5000 });
      }
    } finally {
      over = true;
      await others;
    }
    assert.ok(made > 10);
    await live.sync();
    assert.equal(JSON.stringify(live.data), await read("select max(body) || count(g) as n from notes, generate_series(1, 40000) g", []));
    await live.close();
  });

  /**
   * Sessions of their own, each committing the statement `each` says for its n-th turn, from once a hundred have committed until `stop`. Each waits 8 ms after each commit: less than a run of `slow` takes, so that one comes in every such run even where the sessions commit together, and as few a second as that allows. Logical decoding sorts and searches every change to the catalog since the server last logged its running transactions, as it does each 15 seconds, for each new one: on an assertion build with eight servers on four CPUs, two sessions that waited 2 ms granted on a domain faster than it reads that, and a commit took up to 20 seconds to show, whatever the worker did.
   */
  const storm = async (sessions: number, each: (session: number, n: number) => string) => {
    const clients = [...Array(sessions).keys()].map(() => new Postgres(db, { max: 1 }));
    let over = false;
    let made = 0;
    const running = clients.map(async (c, session) => {
      for (let n = 0; !over; n++) {
        await c.query(each(session, n));
        made++;
        await sleep(8);
      }
    });
    while (made < 100) await sleep(5);
    return {
      /** Ends it, and fails a test it did not go on through: one more commit has to land once the test is done. A count of commits during the test said nothing of that, since a short test on a server whose commits wait for a ring makes few. */
      stop: async () => {
        const at = made;
        for (let waited = 0; made === at && waited < STORM_WAIT_MS; waited += 5) await sleep(5);
        over = true;
        await Promise.all(running);
        await Promise.all(clients.map((c) => c.end()));
        assert.ok(made > at, "the storm went on to the end of the test");
      },
    };
  };
  /** How long a commit may take to show while a storm goes on: decoding it and sweeping for it slow the worker for every query, the unmodified worker's too, and on a loaded machine past a second. A query held back for as long as the storm goes on waits for all of it. */
  const STORM_WAIT_MS = 5000;
  /** A statement's own columns, and a count that takes its run some milliseconds: a storm's next commit comes in every such run, as it comes in every run of a query slower than the pause between them. A run that slipped between two would show whatever the guard under test said. */
  const slow = (columns: string, rest: string) => `select ${columns}, (select count(*) from generate_series(1, 300000))::int as slow ${rest}`;
  /** Commits a change to a row of the query's, and waits for the query to show it. */
  const shows = async (live: { awaitTxId(x: string, options: { timeout: number }): Promise<unknown> }) => {
    const x = await sql.transaction(async (tx) => {
      await tx.query(wake);
      return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
    });
    await live.awaitTxId(x, { timeout: STORM_WAIT_MS });
  };

  test("DDL that reaches no query, over and over, holds none back", { timeout: 60_000 }, async () => {
    await setUp([...notes, owned, "create function waits() returns int stable language plpgsql as $$ begin perform pg_sleep(0.02); return 1; end $$"]);
    // Slow enough that the storm's next commit comes in every run: a guard that counted those commits would hold it back for good.
    const text = slow("id, owner", "from notes order by id");
    const live = await reader.watch<Row>(text, []);
    const { stop } = await storm(3, (session, n) =>
      session < 2
        ? `create or replace function unrelated_${session}() returns int language sql as 'select ${n}'`
        : "create temp table scratch (id int, mood text) on commit drop",
    );
    try {
      for (let i = 0; i < 10; i++) await shows(live);
      // A failure waits out no more than a result does: one a parse finds, and one that comes 20 ms into a run, on any machine, so that the storm commits in every such run.
      for (const [text, reason] of [
        ["select id, mood from notes", /mood/],
        ["select waits() / (id - id) as n from notes", /division by zero/],
      ] as const)
        assert.match(String(await Promise.race([reader.watch(text, []).then(() => "a result", String), sleep(STORM_WAIT_MS)])), reason);
    } finally {
      await stop();
    }
    await live.sync();
    assert.equal(JSON.stringify(live.data), await read(text, []));
    await live.close();
  });

  test("a function a query calls, replaced over and over, holds back that query alone, until it stops", { timeout: 60_000 }, async () => {
    // One function a session: two that replaced one function at once would wait on each other's row.
    const readable = (session: number) => `create or replace function readable_${session}(who text) returns boolean stable language plpgsql as $$ begin return who = 'ada'; end $$`;
    await setUp([...notes, ...[0, 1, 2, 3].map(readable), "create policy own on notes using (readable_0(owner) and readable_1(owner) and readable_2(owner) and readable_3(owner))", "create table elsewhere (id int primary key, n int)", "insert into elsewhere values (1, 0)"]);
    const seen: string[] = [];
    const live = await reader.watch<Row>(all, [], { onValue: (rows) => void seen.push(JSON.stringify(rows)) });
    const other = await sql.watch<Row>(slow("n", "from elsewhere"), []);
    const had = new Set([await read(all, [])]);
    const { stop } = await storm(4, readable);
    try {
      // Past the bound, a run is still held to the functions its plans name: their owner can hold it back, as by making them slow, and nobody else.
      for (let i = 0; i < 10; i++) {
        const x = await sql.transaction(async (tx) => {
          await tx.query(wake);
          await tx.query("update elsewhere set n = n + 1");
          return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
        });
        await other.awaitTxId(x, { timeout: STORM_WAIT_MS });
        had.add(await read(all, []));
      }
    } finally {
      await stop();
    }
    await shows(live);
    await live.sync();
    for (const state of seen) assert.ok(had.has(state), `delivered ${state}`);
    assert.equal(JSON.stringify(live.data), await read(all, []));
    await live.close();
    await other.close();
  });

  faultsTest("a new live query has its first result in a few batches, while a change to the catalog puts a run back in every one", { timeout: 60_000 }, async () => {
    // Each batch replaces one of the two functions once its snapshot is taken: the query that calls it is put back, and leads the next batch, which shows it and puts the other back. So a run put back led every batch, and a query that had run came before any that had not.
    const readable = (n: number) => `create or replace function readable_${n}(who text) returns boolean stable language plpgsql as $$ begin return who <> ''; end $$`;
    await setUp([...notes, ...[0, 1].map(readable)]);
    const held = await Promise.all([0, 1].map((n) => sql.watch<Row>(`select id, body from notes where readable_${n}(owner) order by id`, [])));
    let fresh: { sync(): Promise<void>; close(): Promise<void> } | undefined;
    let batches = 0;
    let opening: Promise<unknown> | undefined;
    await everyTime(
      gate.batch,
      () => sql.query(wake),
      async () => {
        await commit([readable(batches % 2), wake]);
        if (++batches === 4) opening = later(sql.watch<Row>("select count(*)::int as n from notes", []).then((l) => (fresh = l)));
        // As long as a batch may take, so that a first run has waited for one by the next.
        await sleep(60);
      },
      () => fresh !== undefined,
    );
    await opening;
    assert.ok(batches < 12, `its first result came after ${batches - 4} batches`);
    for (const l of [...held, fresh!]) {
      await l.sync();
      await l.close();
    }
  });

  faultsTest("an expensive query has its turn in a few batches, while a change to the catalog puts another back in every one", { timeout: 60_000 }, async () => {
    // No cheap query waits, so every batch begins with an expensive one. The one put back was first in the queue and kept its place there, so it began each batch, and since an expensive query had led the last batch none that had waited led the next.
    const readable = "create or replace function readable(who text) returns boolean stable language plpgsql as $$ begin return who <> ''; end $$";
    await setUp([...notes, readable, "create table elsewhere (id int primary key, n int)", "insert into elsewhere values (1, 0)"]);
    const counted = "(select count(*) from generate_series(1, 1000000))::int as slow";
    const held = await sql.watch<Row>(`select id, ${counted} from notes where readable(owner) order by id`, []);
    const other = await sql.watch<Row>(`select n, ${counted} from elsewhere`, []);
    let batches = 0;
    let shown: Promise<unknown> | undefined;
    let over = false;
    await everyTime(
      gate.batch,
      () => sql.query(wake),
      async () => {
        await commit([readable]);
        if (++batches === 1) {
          const x = await sql.transaction(async (tx) => {
            await tx.query("update elsewhere set n = n + 1");
            return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
          });
          shown = later(other.awaitTxId(x).then(() => (over = true)));
        }
        // Twelve of these outlast the second after which an expensive query leads a batch.
        await sleep(150);
      },
      () => over || batches === 12,
    );
    assert.ok(over, `it had no turn in ${batches} batches`);
    await shown;
    for (const l of [held, other]) {
      await l.sync();
      await l.close();
    }
  });

  test("an expensive query whose function is replaced over and over holds back no other query, cheap or expensive", { timeout: 60_000 }, async () => {
    // Past the bound its plans' functions hold it back at every run, though it leads with its table locked, and this database's kyber.rerun_max_share of 100 puts none of its runs off: leading every batch, it left the cheap query no batch of its own, and the expensive one no turn.
    const readable = (session: number) => `create or replace function readable_${session}(who text) returns boolean stable language plpgsql as $$ begin return who = 'ada'; end $$`;
    await setUp([...notes, ...[0, 1].map(readable), "create policy own on notes using (readable_0(owner) and readable_1(owner))", "create table elsewhere (id int primary key, n int)", "insert into elsewhere values (1, 0)"]);
    // Well past the 50 ms a batch takes, on any machine, and two of its runs well inside the wait below: 3,000,000 rows take 250 ms on a release build and up to 3.4 s on a sanitized one.
    const counted = async (rows: number) => {
      const from = performance.now();
      await sql.query(`select count(*) from generate_series(1, ${rows})`);
      return performance.now() - from;
    };
    await counted(1);
    const rows = Math.min(3000000, Math.round((300000 * 300) / (await counted(300000))));
    const text = `select id, owner, (select count(*) from generate_series(1, ${rows}))::int as slow from notes order by id`;
    const live = await reader.watch<Row>(text, []);
    const quick = await sql.watch<Row>("select n from elsewhere", []);
    const other = await sql.watch<Row>(slow("n", "from elsewhere"), []);
    const { stop } = await storm(2, readable);
    try {
      for (let i = 0; i < 10; i++) {
        const x = await sql.transaction(async (tx) => {
          await tx.query("update elsewhere set n = n + 1");
          return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
        });
        await quick.awaitTxId(x, { timeout: STORM_WAIT_MS });
        await other.awaitTxId(x, { timeout: STORM_WAIT_MS });
      }
    } finally {
      await stop();
    }
    await shows(live);
    await live.sync();
    assert.equal(JSON.stringify(live.data), await read(text, []));
    await live.close();
    await quick.close();
    await other.close();
  });

  test("DDL that locks a table a query reads, over and over, holds it back for a run at most", { timeout: 60_000 }, async () => {
    await setUp([...notes, owned]);
    const seen: string[] = [];
    const live = await reader.watch<Row>(all, [], { onValue: (rows) => void seen.push(JSON.stringify(rows)) });
    const had = new Set([await read(all, [])]);
    // Each takes the table's lock and sends its message: committed between a batch's snapshot and the run's own lock, it would send the run back each time, and the run put back locks the table before the next snapshot.
    const { stop } = await storm(2, (session, n) => `alter table notes alter column body set default '${session}.${n}'`);
    try {
      for (let i = 0; i < 10; i++) {
        await shows(live);
        had.add(await read(all, []));
      }
    } finally {
      await stop();
    }
    await live.sync();
    for (const state of seen) assert.ok(had.has(state), `delivered ${state}`);
    assert.equal(JSON.stringify(live.data), await read(all, []));
    await live.close();
  });

  test("a query whose policy calls a function of its own, under functions any role makes over and over, holds back for a few runs at most", { timeout: 60_000 }, async () => {
    // Its statement calls a function no list of calls says (a PL/pgSQL body), so every function's message reaches it: past the bound, only those of the functions its plans name do.
    await setUp([...notes, "create function readable(who text) returns boolean stable language plpgsql as $$ begin return who = 'ada'; end $$", "create policy own on notes using (readable(owner))"]);
    const seen: string[] = [];
    const text = slow("id, owner", "from notes order by id");
    const live = await reader.watch<Row>(text, [], { onValue: (rows) => void seen.push(JSON.stringify(rows)) });
    const had = new Set([await read(text, [])]);
    // TEMP is all a role needs for a function of its own. Two sessions bring a message in every one of its runs, which is all it takes to hold a query back for good.
    const { stop } = await storm(2, (session, n) => `create or replace function pg_temp.scratch_${session}() returns int language sql as 'select ${n}'`);
    try {
      for (let i = 0; i < 10; i++) {
        await shows(live);
        had.add(await read(text, []));
      }
    } finally {
      await stop();
    }
    await live.sync();
    for (const state of seen) assert.ok(had.has(state), `delivered ${state}`);
    assert.equal(JSON.stringify(live.data), await read(text, []));
    await live.close();
  });

  test("a type another query watches, written over and over, holds back for a few runs at most a query that never watched it", { timeout: 60_000 }, async () => {
    // A domain a plan coerces to is watched for as long as the worker lives, and its owner can write its row over and over, as by granting on it: past the bound, a run is held to its own plans' watches alone. One domain a session: two that granted on one at once would wait on each other's row.
    await setUp([...notes, owned, ...[0, 1].flatMap((session) => [`create domain amount_${session} as int`, `grant usage on domain amount_${session} to kyber_moved_reader`])]);
    const watching = await reader.watch("select 1::amount_0 as a, 1::amount_1 as b", []);
    const seen: string[] = [];
    const text = slow("id, owner", "from notes order by id");
    const live = await reader.watch<Row>(text, [], { onValue: (rows) => void seen.push(JSON.stringify(rows)) });
    const had = new Set([await read(text, [])]);
    const { stop } = await storm(2, (session) => `grant usage on domain amount_${session} to public`);
    try {
      for (let i = 0; i < 10; i++) {
        await shows(live);
        had.add(await read(text, []));
      }
    } finally {
      await stop();
    }
    await live.sync();
    for (const state of seen) assert.ok(had.has(state), `delivered ${state}`);
    assert.equal(JSON.stringify(live.data), await read(text, []));
    await live.close();
    await watching.close();
  });

  test("a query that reads more relations than its read set lists, under temporary tables any role makes over and over, holds back for a few runs at most", { timeout: 60_000 }, async () => {
    // 300 partitions and their parent: past the bound, a run whose list was cut off is held to the relations it holds locked, which no other session's temporary table is.
    const text = "select count(*)::int as n, sum(v)::int as v from parts";
    await setUp([
      "create table parts (id int, v int) partition by list (id)",
      "do $$ begin for i in 1..300 loop execute format('create table parts_%s partition of parts for values in (%s)', i, i); end loop; end $$",
      "insert into parts select g, 0 from generate_series(1, 300) g",
      "grant select on parts to kyber_moved_reader",
    ]);
    const live = await reader.watch<Row>(text, []);
    const { stop } = await storm(2, () => "create temp table scratch (id int) on commit drop");
    try {
      for (let i = 0; i < 10; i++) {
        const x = await sql.transaction(async (tx) => {
          await tx.query("update parts set v = v + 1 where id = 1");
          return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
        });
        await live.awaitTxId(x, { timeout: STORM_WAIT_MS });
      }
    } finally {
      await stop();
    }
    await live.sync();
    assert.equal(JSON.stringify(live.data), await read(text, []));
    await live.close();
  });

  faultsTest("a migration that holds the table of a query put back holds no other query back", { timeout: 60_000 }, async () => {
    // A lock's own timeout, as a server has it: the lock the next batch takes before its snapshot waits no longer than a run's would.
    await setUp([...notes, owned, "create table elsewhere (id int primary key, n int)", "insert into elsewhere values (1, 0)"]);
    await admin.query(`alter database ${name} set kyber.rerun_lock_timeout = 50`);
    await restartWorker(admin, name);
    const migration = new Postgres(db, { max: 1 });
    try {
      const live = await reader.watch<Row>(all, []);
      const other = await sql.watch<Row>("select n from elsewhere", []);
      let held: Promise<unknown> | undefined;
      const locks = async (which: string) => (await sql.query(`select 1 from pg_locks l join pg_stat_activity a using (pid) where a.datname = current_database() and l.relation = 'notes'::regclass and ${which}`)).length > 0;
      // The run comes to nothing, and the migration, queued behind its lock, takes the table as soon as it lets go. A run of the other query, which anything that reruns every query brings, holds no lock for the migration to queue behind: the worker passes the gate in it.
      await everyTime(
        gate.started,
        () => sql.query(wake),
        async () => {
          if (!(await locks("l.granted and a.backend_type = 'kyber worker'"))) return;
          await anyChange();
          held = later(migration.transaction(async (tx) => void (await tx.query("lock table notes in access exclusive mode"), await sleep(3000))));
          // Behind the run, or with the table already: at its gate too the run waits 50 ms at most, which a busy machine can take to get here.
          await until("the migration asks for the table", () => locks("l.mode = 'AccessExclusiveLock'"));
        },
        () => held !== undefined,
      );
      assert.ok(held, "the worker stopped in a run of the query");
      // The next batch's lock on the table times out, and the worker holds cancels off again: one that comes while it waits at its next gate waits for a run.
      const worker = async () => (await admin.query<{ pid: number }>(`select pid from pg_stat_activity where datname = '${name}' and backend_type = 'kyber worker'`))[0]?.pid;
      const pid = await worker();
      await meanwhile(
        gate.batch,
        async () => {},
        async () => void (await admin.query("select pg_cancel_backend($1)", [pid])),
      );
      for (let i = 0; i < 3; i++) {
        const x = await sql.transaction(async (tx) => {
          await tx.query("update elsewhere set n = n + 1");
          return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
        });
        // Well within the migration's three seconds, which it would wait for all of.
        await other.awaitTxId(x, { timeout: 2000 });
      }
      assert.equal(await worker(), pid, "the worker went on");
      await held;
      await live.sync();
      assert.equal(JSON.stringify(live.data), await read(all, []));
      await live.close();
      await other.close();
    } finally {
      await migration.end();
      await admin.query(`alter database ${name} set kyber.rerun_lock_timeout = 0`);
      await restartWorker(admin, name);
    }
  });

  test("a failure in a batch whose transaction a run's function gave an xid still ends its query, and the worker goes on", { timeout: 60_000 }, async () => {
    // pg_current_xact_id() in a PL/pgSQL expression runs with no plan of its own: it gives the batch's transaction an xid, which no snapshot of the batch's shows. The loop leaves time for commits with later xids to end.
    await setUp([
      ...notes,
      "create function with_xid(who text) returns boolean stable language plpgsql as $$ begin if pg_current_xact_id() is null then return false; end if; for i in 1..200000 loop end loop; return who is not null; end $$",
      "create table elsewhere (id int primary key, n int)",
      "insert into elsewhere values (1, 0)",
    ]);
    const watched = await sql.watch<Row>("select id, body from notes order by id", []);
    const failing = await sql.watch<Row>("select id, 1 / (length(body) - 8) as n from notes where with_xid(owner) order by id", []);
    let error: unknown;
    const ended = (async () => {
      for await (const _ of failing.batches());
    })().catch((e: unknown) => void (error = e));
    const { stop } = await storm(2, () => "update elsewhere set n = n + 1");
    try {
      // 'note 1' and two characters: its length less eight is zero.
      await sql.query("update notes set body = 'note 1..' where id = 1");
      await Promise.race([ended, sleep(5000)]);
      assert.match(String(error), /division by zero/);
      await shows(watched);
    } finally {
      await stop();
    }
    await watched.close();
  });

  describe("on the delta path", () => {
    const settings = ["kyber.delta_path = on", "kyber.delta_check_seconds = 1", "kyber.delta_scrub_share = 0"];
    before(async () => {
      for (const each of settings) await admin.query(`alter database ${name} set ${each}`);
      await restartWorker(admin, name);
    });
    neverHad("queries on the delta path");

    faultsTest("a function no statement calls, made as a change on probation runs, costs it no judgement", { timeout: 60_000 }, async () => {
      await setUp([...notes, owned]);
      await admin.query(`alter database ${name} set kyber.delta_probation = 8`);
      await restartWorker(admin, name);
      try {
        const live = await reader.watch<Row>(all, []);
        await live.sync();
        const changed = (i: number) => sql.query("update notes set owner = owner, body = $1 where id = 2", [`probation ${i}`]);
        // On the path, and on probation there.
        await onProbation(server, 1, async (i) => {
          await changed(i);
          await live.sync();
        });
        const was = await server();
        await meanwhile(gate.started, () => changed(-1), () => commit(["create function unrelated() returns int language sql as 'select 1'"]));
        await live.sync();
        const now = await server();
        assert.deepEqual([now.probation_passes - was.probation_passes, now.probation_failures - was.probation_failures], [1, 0], "held to its run, and agreed");
        await live.close();
      } finally {
        await admin.query(`alter database ${name} reset kyber.delta_probation`);
        await restartWorker(admin, name);
      }
    });

    faultsTest("a check that meets a change to the catalog finds no fault with the path", { timeout: 60_000 }, async () => {
      const readable = (then: string) => `create or replace function readable(who text) returns boolean stable language sql as $$ select ${then} $$`;
      await setUp([...notes, readable("who = 'ada'"), "create policy own on notes using (readable(owner))"]);
      const seen: string[] = [];
      const had = new Set([await read(all, [])]);
      const live = await reader.watch<Row>(all, [], { onValue: (rows) => void seen.push(JSON.stringify(rows)) });
      const was = await server();
      await sql.query("update notes set owner = owner where id = 2");
      await live.sync();
      assert.ok((await server()).deltas! > was.deltas!, "the query took its change on the path");
      // The check of that change is the next turn there is. No commit's rows say what comes meanwhile, so a check that read it would lay the difference to the path.
      await meanwhile(
        gate.batch,
        async () => {},
        async () => {
          await commit([readable("true")]);
          had.add(await read(all, []));
        },
      );
      await live.sync();
      const now = await server();
      assert.equal(now.delta_mismatches, was.delta_mismatches);
      for (const state of seen) assert.ok(had.has(state), `delivered ${state}`);
      assert.equal(JSON.stringify(live.data), await read(all, []));
      // A statement found wrong is off the path until the server restarts.
      await sql.query("update notes set owner = 'eve' where id = 2");
      await live.sync();
      await sql.query("update notes set owner = 'ada' where id = 2");
      await live.sync();
      assert.ok((await server()).deltas! > now.deltas!);
      await live.close();
    });
  });
});
