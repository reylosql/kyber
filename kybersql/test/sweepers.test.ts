// The launcher and the places of the sweepers (extension/src/sweep.c): no launcher runs while no database has work, and the commit that brings some starts one; where more databases have work than there are places, they take turns. A server of its own, which it restarts with few places and crashes.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, describe, test, type TestContext } from "node:test";
import { Postgres } from "./reference/index.ts";
import { type OwnServer, ownServer, ownServerSkip, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await ownServerSkip(url);
const quick = { "kyber.sweep_interval": "20", max_worker_processes: "24", max_prepared_transactions: "4" };

const until = async (what: string, ms: number, check: () => Promise<boolean>): Promise<number> => {
  const began = Date.now();
  while (!(await check())) {
    if (Date.now() > began + ms) assert.fail(`Not within ${ms} ms: ${what}`);
    await sleep(5);
  }
  return Date.now() - began;
};

describe("the launcher and the sweepers' places", { skip, concurrency: false }, () => {
  let server: OwnServer;
  let admin: Postgres;
  const clients: Postgres[] = [];
  const at = (db: string) => server.url.replace(/\/postgres$/, `/${db}`);
  const client = (...args: ConstructorParameters<typeof Postgres>): Postgres => {
    const c = new Postgres(...args);
    clients.push(c);
    return c;
  };
  /** Returns once the launcher has looked in every database, a second after the start: that takes a place for a turn, for the database postgres too, which a test that counts who has one would meet. */
  const restart = async (settings: Record<string, string> = {}) => {
    server.restart({ ...quick, ...settings });
    admin = client(server.url, { max: 2 });
    let came = false;
    await until("the launcher's first look", 15_000, async () => {
      const [now] = (await admin.query<{ launcher: number | null; up: number }>(
        "select (select extract(epoch from now() - backend_start)::float8 from pg_stat_activity where backend_type = 'kyber launcher') as launcher, extract(epoch from now() - pg_postmaster_start_time())::float8 as up",
      )) as [{ launcher: number | null; up: number }];
      came ||= now.launcher !== null;
      // It ends after its look, or runs on where a test that failed left work. One that came and went before this first asked is known by the server's age.
      return now.launcher === null ? came || now.up > 5 : now.launcher > 2;
    });
  };
  before(async () => {
    server = await ownServer(url!);
    await restart();
    // Each database a copy: rows that expire, when each went, and a row another table holds. A template takes no sweeper itself.
    await admin.query("create database sw_tpl");
    const tpl = client(at("sw_tpl"), { max: 1 });
    for (const statement of [
      "create extension kyber",
      "create table t (id int primary key, ends timestamptz not null)",
      "create index on t (ends)",
      "create table gone (id int, late_ms float8)",
      "create function note() returns trigger language plpgsql as $$ begin insert into public.gone values (old.id, extract(epoch from clock_timestamp() - old.ends) * 1000); return old; end $$",
      "create trigger note after delete on t for each row execute function note()",
      "select kyber.expiry('t', 'ends')",
    ])
      await tpl.query(statement);
    await tpl.end();
    await admin.query("alter database sw_tpl is_template true");
  });
  after(async () => {
    for (const c of clients) await c.end().catch(() => {});
    server?.stop();
  });

  const count = async (db: Postgres, from: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${from}`))[0]!.n;
  const launchers = async () => await count(admin, "pg_stat_activity where backend_type = 'kyber launcher'");
  /** Each sweeper's database and process, by the database's name. */
  const sweepers = async () => await admin.query<{ datname: string; pid: number }>("select datname, pid from pg_stat_activity where backend_type = 'kyber sweeper' and datname is not null order by datname");
  /** So many copies of the template, each with a client. Those a failed test left go first, as they would take places. */
  const copies = async (n: number) => {
    for (const { datname } of await admin.query<{ datname: string }>("select datname from pg_database where datname ~ '^sw_' and datname <> 'sw_tpl'")) {
      await admin.query(`alter database ${datname} is_template false`);
      await admin.query(`drop database ${datname} with (force)`);
    }
    const dbs = Array.from({ length: n }, (_, i) => `sw_${i}`);
    for (const db of dbs) await admin.query(`create database ${db} template sw_tpl`);
    return dbs.map((name) => ({ name, db: client(at(name), { max: 1 }) }));
  };
  type Copy = Awaited<ReturnType<typeof copies>>[number];
  const drop = async (all: Copy[]) => {
    for (const { name, db } of all) {
      await db.end();
      await admin.query(`drop database ${name} with (force)`);
    }
  };
  const idle = async () => void (await until("no launcher, with nothing to sweep", 5000, async () => (await launchers()) === 0 && (await sweepers()).length === 0));
  /** Rows that expire over the next seconds in each database: how late each went, how many sweepers most looks saw, and every database one was seen in. */
  const measure = async (all: Copy[], seconds: number) => {
    await Promise.all(all.map(({ db }) => db.query(`insert into t select g, now() + g * interval '50 ms' from generate_series(1, ${seconds * 20}) g`)));
    const looks: number[] = [];
    const seen = new Set<string>();
    const pids = new Set<number>();
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
      const now = await sweepers();
      looks.push(now.length);
      for (const s of now) seen.add(s.datname), pids.add(s.pid);
      await sleep(10);
    }
    for (const { name, db } of all) await until(`${name}'s rows`, 10_000, async () => (await count(db, "t where ends <= now()")) === 0);
    const late = await Promise.all(all.map(async ({ db }) => (await db.query<{ ms: number }>("select max(late_ms) as ms from gone"))[0]!.ms));
    const usual = looks.sort((a, b) => a - b)[looks.length >> 1]!;
    return { usual, seen: [...seen].sort(), pids, late: Math.round(Math.max(...late)) };
  };
  const names = (all: Copy[]) => all.map((c) => c.name);
  /** What the server logged from here on. */
  const logging = () => {
    const since = readFileSync(server.log, "utf8").length;
    return () => readFileSync(server.log, "utf8").slice(since);
  };
  /** A process dies, and the server starts again by itself. */
  const crash = async () => {
    const one = client(server.url, { max: 1 });
    const [{ pid }] = (await one.query<{ pid: number }>("select pg_backend_pid() as pid")) as [{ pid: number }];
    process.kill(pid, "SIGKILL");
    await one.end().catch(() => {});
    await sleep(500);
    admin = client(server.url, { max: 2 });
    await until("the server back", 15_000, async () => await admin.query("select 1").then(() => true, () => false));
  };
  /** The processes that delete a slow row each, by database. */
  const deletes = async () => (await admin.query<{ datname: string }>("select datname from pg_stat_activity where backend_type = 'kyber delete' and datname is not null")).map((r) => r.datname);

  test("with nothing to sweep no launcher runs; an expired row, a lapsed proxy and a coalesced write each start one, which ends once they are done", async (t) => {
    await idle();
    const [copy] = (await copies(1)) as [Copy];
    const { db } = copy;
    await until("the copy's sweeper", 5000, async () => (await sweepers()).length === 1);
    assert.equal(await launchers(), 1);
    await db.query("select kyber.expiry('t', null)");
    await idle();

    await db.query("insert into t values (1, now() - interval '1 second')");
    await sleep(200);
    assert.equal(await count(db, "t"), 1, "nothing expires it");
    await db.query("select kyber.expiry('t', 'ends', delete_expired => true)");
    t.diagnostic(`the first expired row went ${await until("the row", 5000, async () => (await count(db, "t")) === 0)} ms after kyber.expiry()`);
    await db.query("select kyber.expiry('t', null)");
    await idle();

    await db.query("select kyber.open_proxy('1 second')");
    await until("the proxy's lapse", 5000, async () => (await count(db, "kyber.proxies")) === 0);
    await idle();

    await db.query("create table held (id int primary key)");
    await db.query("select kyber.loss_window('held', '100 ms', coalesced => true)");
    await idle();
    await db.query("insert into held values (1)");
    t.diagnostic(`the first coalesced write, of a window of 100 ms, landed after ${await until("the write", 5000, async () => (await count(db, "held")) === 1)} ms`);
    await db.query("drop table held");
    await idle();
    await drop([copy]);
  });

  test("a crash starts no launcher where there is nothing to sweep, and what comes after it is swept; what was there before it is too", async () => {
    await idle();
    await crash();
    await idle();
    const [copy] = (await copies(1)) as [Copy];
    await copy.db.query("insert into t values (1, now()), (2, now() + interval '3 seconds')");
    await until("the row that expired after the crash", 5000, async () => (await count(copy.db, "t")) === 1);
    await crash();
    const again = client(at(copy.name), { max: 1 });
    await until("the row from before it", 15_000, async () => (await count(again, "t")) === 0);
    await again.end();
    await drop([copy]);
    await idle();
  });

  test("a server that starts looks in every database a second later, and at once in one where a commit asks for a sweeper", async (t) => {
    const [alone, asked] = (await copies(2)) as [Copy, Copy];
    const expires = async (c: Copy, after: string) =>
      (await c.db.query<{ ms: number }>("insert into t values (1, now() + $1::interval) returning extract(epoch from ends)::float8 * 1000 as ms", [after]))[0]!.ms;
    /** How long after the server's start the one row of t went, by the server's clock. */
    const went = async (c: Copy, ends: number) => {
      await until(`${c.name}'s row`, 10_000, async () => (await count(c.db, "t")) === 0);
      const [{ ms }] = (await c.db.query<{ ms: number }>("select $1::float8 + max(late_ms) - extract(epoch from pg_postmaster_start_time())::float8 * 1000 as ms from gone", [ends])) as [{ ms: number }];
      await c.db.query("truncate gone");
      return Math.round(ms);
    };
    // A slow machine can take that second to connect, so one start in five has to show the commit's.
    for (let i = 0; ; i++) {
      await asked.db.query("select kyber.expiry('t', null)");
      const before = await expires(asked, "0");
      const down = await expires(alone, "1.5 seconds");
      server.crash(quick, () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, down + 100 - Date.now())));
      admin = client(server.url, { max: 2 });
      for (const c of [alone, asked]) c.db = client(at(c.name), { max: 1 });
      await asked.db.query("select kyber.expiry('t', 'ends', delete_expired => true)");
      const first = await went(asked, before);
      const then = await went(alone, down);
      t.diagnostic(`after the start, the commit's row went at ${first} ms, and the other database's at ${then} ms`);
      assert.ok(then >= 1000, `${then} ms`);
      if (first < 1000) break;
      assert.ok(i < 4, `${first} ms`);
    }
    await drop([alone, asked]);
    await idle();
  });

  test("a first expiry in a prepared transaction starts one at its COMMIT PREPARED, and so does a database one opens", async () => {
    const [{ name, db }] = (await copies(1)) as [Copy];
    await db.query("select kyber.expiry('t', null)");
    await idle();
    await db.query("insert into t values (1, now())");
    server.psql(`\\c ${name}\nbegin; select kyber.expiry('t', 'ends', delete_expired => true); prepare transaction 'sw';`);
    await sleep(200);
    assert.deepEqual([await launchers(), await count(db, "t")], [0, 1], "not before");
    await db.query("commit prepared 'sw'");
    await until("the expired row", 5000, async () => (await count(db, "t")) === 0);

    await admin.query(`alter database ${name} is_template true`);
    await idle();
    await db.query("insert into t values (1, now())");
    server.psql(`begin; alter database ${name} is_template false; prepare transaction 'sw';`);
    await admin.query("commit prepared 'sw'");
    await until("the row that expired while it was a template", 5000, async () => (await count(db, "t")) === 0);
    await drop([{ name, db }]);
    await idle();
  });

  test("a commit that brings work while every worker is taken has its launcher once one is free, or after a crash", async () => {
    // Logical replication's launcher takes one of the three.
    await restart({ max_worker_processes: "3" });
    const [copy] = (await copies(1)) as [Copy];
    await copy.db.query("select kyber.expiry('t', null)");
    await idle();
    const [{ parallel }] = (await admin.query<{ parallel: string }>("select name as parallel from pg_settings where name in ('debug_parallel_query', 'force_parallel_mode')")) as [{ parallel: string }];
    const refused = async (seconds: number) => {
      const log = logging();
      const busy = [0, 1].map(() => client(server.url, { max: 1 }));
      for (const c of busy) await c.query(`set ${parallel} = on`);
      const ends = busy.map((c) => c.query("select pg_sleep($1)", [seconds]).catch(() => {}));
      await until("both workers taken", 5000, async () => (await count(admin, "pg_stat_activity where backend_type = 'parallel worker'")) === 2);
      await copy.db.query("insert into t values (1, now()) on conflict do nothing");
      await copy.db.query("select kyber.expiry('t', 'ends', delete_expired => true)");
      await until("the refusal logged", 2000, async () => log().includes("could not start kyber's launcher"));
      assert.deepEqual([await launchers(), await count(copy.db, "t")], [0, 1]);
      return Promise.all(ends);
    };
    await refused(3);
    await until("the row, once a worker is free", 10_000, async () => (await count(copy.db, "t")) === 0);
    await copy.db.query("select kyber.expiry('t', null)");
    await idle();
    void refused(60).catch(() => {});
    await until("refused again", 10_000, async () => (await count(copy.db, "kyber.expirations")) > 1);
    await sleep(100);
    await crash();
    copy.db = client(at(copy.name), { max: 1 });
    await until("the row, after the crash", 15_000, async () => (await count(copy.db, "t")) === 0);
    await drop([copy]);
  });

  test("a standby runs neither launcher nor sweeper, and deletes nothing; its promotion starts them", async () => {
    await restart();
    const [copy] = (await copies(1)) as [Copy];
    await copy.db.query("insert into t values (1, now() + interval '2 seconds')");
    server.crash(quick, () => writeFileSync(`${server.log.replace(/\.log$/, "")}/standby.signal`, ""));
    admin = client(server.url, { max: 2 });
    copy.db = client(at(copy.name), { max: 1 });
    await until("the row's time", 5000, async () => (await count(copy.db, "t where ends < now() - interval '500 ms'")) === 1);
    assert.deepEqual([await launchers(), (await sweepers()).length], [0, 0]);
    await admin.query("select pg_promote()");
    await until("the row, once promoted", 10_000, async () => (await count(copy.db, "t")) === 0);
    await drop([copy]);
  });

  test("while every database with work has a place, each keeps its sweeper", async (t) => {
    await restart({ "kyber.max_databases": "4" });
    const all = await copies(4);
    await until("a sweeper in each", 10_000, async () => (await sweepers()).length === 4);
    const first = await sweepers();
    const { late } = await measure(all, 2);
    assert.deepEqual(await sweepers(), first, "the same processes");
    t.diagnostic(`a row went at most ${late} ms late`);
    await drop(all);
  });

  // Each kept its sweeper for good once, so that the databases past them never had one.
  for (const [what, settings, places] of [
    ["kyber.max_databases", { "kyber.max_databases": "2" }, 2],
    // The launcher and logical replication's take one each.
    ["max_worker_processes", { max_worker_processes: "5" }, 3],
  ] as const)
    test(`more databases with work than ${what} has places for take turns: each is swept, again and again, and it is logged once`, async (t: TestContext) => {
      await restart(settings);
      const log = logging();
      const all = await copies(10);
      const { usual, seen, late } = await measure(all, 12);
      assert.deepEqual(seen, names(all), "a sweeper seen in each");
      // A sweeper hands its place on as it begins to exit, so a look can see it beside the one that has the place. What the server logs, below, counts the places themselves.
      assert.ok(usual <= places + 1, `${usual} sweepers at once`);
      // One sweeper a tenth of a second gives its place to the next: under a second for eight that wait, with room for a loaded machine.
      assert.ok(late < 5000, `a row went ${late} ms late`);
      t.diagnostic(`a row went at most ${late} ms late, ten databases in ${places} places`);
      const logged = log().match(/kyber's sweepers take turns: \d+ databases have expiry, proxies or coalesced writes, and there are places for \d+/g);
      assert.equal(logged?.length, 1, String(logged));
      assert.ok(logged[0].endsWith(` ${places}`), logged[0]);
      // As many write a coalesced table at one moment: no commit is refused for want of room, and each row lands in its database's turn.
      const each = <T>(run: (db: Copy["db"]) => Promise<T>) => Promise.all(all.map(({ db }) => run(db)));
      await each((db) => db.query("create table held (id int primary key, n int)"));
      await each((db) => db.query("select kyber.loss_window('held', '100 ms', coalesced => true)"));
      for (let id = 0; id < 5; id++) await each((db) => db.query("insert into held values ($1, 0) on conflict (id) do update set n = excluded.n", [id]));
      t.diagnostic(`ten databases' coalesced writes landed after ${await until("every coalesced write", 10_000, async () => (await each((db) => count(db, "held"))).every((n) => n === 5))} ms`);
      await drop(all);
    });

  test("what one turn leaves the next goes on with: rows that refuse, a row whose delete takes seconds, a lapsed proxy, and coalesced writes", { timeout: 120_000 }, async (t) => {
    await restart({ "kyber.max_databases": "2" });
    const log = logging();
    const all = await copies(8);
    const [refusing, slow, proxies, coalesced] = all as [Copy, Copy, Copy, Copy];

    // 3,000 rows another table holds, more than one turn finds, are the newest: those that expired before them go all the same.
    await refusing.db.query("create table holds (id int references t)");
    await refusing.db.query("alter table t disable trigger note");
    await refusing.db.query("insert into t select g, now() + interval '1 day' from generate_series(1, 4000) g");
    await refusing.db.query("insert into holds select g from generate_series(1, 3000) g");
    await refusing.db.query("update t set ends = now() - case when id <= 3000 then interval '1 hour' else interval '2 hours' end");

    await slow.db.query("create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(4); return old; end $$");
    await slow.db.query("create trigger slow before delete on t for each row when (old.id = 1) execute function slow()");
    await slow.db.query("insert into t select g, now() from generate_series(1, 50) g");

    await proxies.db.query("select kyber.open_proxy('1 second') from generate_series(1, 3)");

    await coalesced.db.query("create table held (id int primary key, n int)");
    await coalesced.db.query("select kyber.loss_window('held', '200 ms', coalesced => true)");
    let written = 0;
    const writing = (async () => {
      for (; written < 40; written++) {
        await coalesced.db.query("insert into held values ($1, 0) on conflict (id) do update set n = excluded.n", [written]);
        await sleep(100);
      }
    })();

    const took = async (what: string, ms: number, check: () => Promise<boolean>) => t.diagnostic(`${what}: ${await until(what, ms, check)} ms`);
    await took("every lapsed proxy gone", 15_000, async () => (await count(proxies.db, "kyber.proxies")) === 0);
    await took("every row but the slow one gone", 15_000, async () => (await count(slow.db, "t where id <> 1")) === 0);
    await took("the slow row gone", 30_000, async () => (await count(slow.db, "t")) === 0);
    await took("the rows behind those that refuse gone", 60_000, async () => (await count(refusing.db, "t")) === 3000);
    await writing;
    await took("every coalesced write landed", 5000, async () => (await count(coalesced.db, "held")) === 40);
    await refusing.db.query("delete from holds");
    await took("the rows that refused gone, once free", 60_000, async () => (await count(refusing.db, "t")) === 0);
    const failures = log().match(/could not delete the expired rows of public\.t:/g);
    assert.ok((failures?.length ?? 0) <= 4, `a failure is logged once a minute, whichever sweeper meets it: ${failures?.length}`);
    await drop(all);
  });

  test("turns drop nothing that has no end: forty tables that refuse are logged once each, and owners whose rows are slow take turns", { timeout: 120_000 }, async (t) => {
    await restart({ "kyber.max_databases": "1" });
    const log = logging();
    const all = await copies(2);
    const [crowd, slow] = all as [Copy, Copy];
    for (let i = 0; i < 40; i++) {
      await crowd.db.query(`create table r${i} (id int primary key, ends timestamptz)`);
      await crowd.db.query(`create index on r${i} (ends)`);
      await crowd.db.query(`create table h${i} (id int references r${i})`);
      await crowd.db.query(`insert into r${i} values (1, now())`);
      await crowd.db.query(`insert into h${i} values (1)`);
    }
    await crowd.db.query("select kyber.expiry(format('r%s', i)::regclass, 'ends', delete_expired => true) from generate_series(0, 39) i");

    await slow.db.query("create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(tg_argv[0]::float8); return old; end $$");
    for (const [owner, seconds] of [["sw_first", 2], ["sw_second", 1.3]] as const) {
      await admin.query(`create role ${owner}`);
      await slow.db.query(`create table ${owner} (id int primary key, ends timestamptz)`);
      await slow.db.query(`create index on ${owner} (ends)`);
      await slow.db.query(`create trigger slow before delete on ${owner} for each row execute function slow(${seconds})`);
      await slow.db.query(`alter table ${owner} owner to ${owner}`);
    }
    await slow.db.query("select kyber.expiry('sw_first', 'ends'), kyber.expiry('sw_second', 'ends')");
    await slow.db.query("insert into sw_first select g, now() from generate_series(1, 12) g");
    await until("the first of the first owner's", 30_000, async () => (await count(slow.db, "sw_first")) < 12);
    await slow.db.query("insert into sw_second select g, now() from generate_series(1, 12) g");
    let most = 0;
    t.diagnostic(`three of the second owner's went after ${await until("three of the second owner's", 60_000, async () => {
      most = Math.max(most, (await deletes()).length);
      return (await count(slow.db, "sw_second")) <= 9;
    })} ms`);
    // One each in turn, and one more while the second owner's first is found slow. A sweeper that knew nothing of the last one's took up to six of one owner's in a row.
    const gone = 12 - (await count(slow.db, "sw_first"));
    assert.ok(gone <= 5, `${gone} of the first owner's went meanwhile`);
    assert.equal(most, 1, "one process for a database's slow rows, whichever sweeper started it");

    const failures = [...log().matchAll(/could not delete the expired rows of public\.(r\d+):/g)].map((m) => m[1]);
    assert.ok(failures.length > 0);
    assert.equal(failures.length, new Set(failures).size, `none is logged twice in a minute: ${failures.length} lines`);
    await drop(all);
    await admin.query("drop role sw_first, sw_second");
  });

  test("a slow row's delete ends once the row is to stay: its table's expiry ends, or goes by another column, or its database takes no sweeper", async () => {
    // One place, so that between its turns the database has no sweeper to end the process.
    await restart({ "kyber.max_databases": "1" });
    const all = await copies(2);
    const [{ name, db }] = all as [Copy];
    await db.query("alter table t add later timestamptz not null default now() + interval '1 day'");
    await db.query("create index on t (later)");
    await db.query("create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(20); return old; end $$");
    await db.query("create trigger slow before delete on t for each row execute function slow()");
    await db.query("insert into t values (1, now())");
    for (const [statement, undo] of [
      ["select kyber.expiry('t', null)", "select kyber.expiry('t', 'ends', delete_expired => true)"],
      ["select kyber.expiry('t', 'later')", "select kyber.expiry('t', 'ends', delete_expired => true)"],
      [`alter database ${name} is_template true`, `alter database ${name} is_template false`],
    ] as const) {
      await until("the process that deletes it", 10_000, async () => (await deletes()).length === 1);
      await db.query(statement);
      await until(`its end, after ${statement}`, 4000, async () => (await deletes()).length === 0);
      assert.equal(await count(db, "t"), 1);
      await db.query(undo);
    }
    await drop(all);
  });

  test("a first expiry is swept at its database's next turn, whenever the coalesced writes that wait there are due", async () => {
    await restart({ "kyber.max_databases": "1" });
    const all = await copies(2);
    const [{ db }] = all as [Copy];
    await db.query("select kyber.expiry('t', null)");
    await db.query("create table held (id int primary key)");
    await db.query("select kyber.loss_window('held', '1 minute', coalesced => true)");
    await db.query("insert into held values (1)");
    await until("the other database's turn", 5000, async () => (await sweepers()).map((s) => s.datname).join() === "sw_1");
    await db.query("insert into t values (1, now())");
    await db.query("select kyber.expiry('t', 'ends', delete_expired => true)");
    await until("the expired row", 5000, async () => (await count(db, "t")) === 0);
    assert.equal(await count(db, "held"), 0, "the write still waits");
    await drop(all);
  });

  test("a first expiry committed in its database's turn is swept, though the turn ends before the next sweep is due", async () => {
    await restart({ "kyber.max_databases": "1", "kyber.sweep_interval": "1000" });
    const all = await copies(2);
    const [{ db }] = all as [Copy];
    await db.query("select kyber.expiry('t', null)");
    await db.query("create table held (id int primary key, n int)");
    await db.query("select kyber.loss_window('held', '1 ms', coalesced => true)");
    for (let i = 0; i < 3; i++) {
      await until("the other database's turn", 5000, async () => (await sweepers()).map((s) => s.datname).join() === "sw_1");
      await db.query("insert into t values (1, now())");
      // Its turn comes for this write alone, and nothing asks for another.
      await db.query("insert into held values (1, $1) on conflict (id) do update set n = excluded.n", [i]);
      await until("its turn", 5000, async () => (await sweepers()).map((s) => s.datname).join() === "sw_0");
      await db.query("select kyber.expiry('t', 'ends', delete_expired => true)");
      await until("the expired row", 5000, async () => (await count(db, "t")) === 0);
      await db.query("select kyber.expiry('t', null)");
    }
    await drop(all);
  });

  test("a statement that needs a database to itself gets it, whoever has the places, and its database is swept after", async () => {
    await restart({ "kyber.max_databases": "2" });
    const all = await copies(6);
    const [one, two] = all as [Copy, Copy];
    await one.db.end();
    await two.db.end();
    for (let i = 0; i < 5; i++) {
      await admin.query("create database sw_copy template sw_0");
      const copy = client(at("sw_copy"), { max: 1 });
      await copy.query("insert into t values (1, now())");
      await until("swept in the copy", 10_000, async () => (await count(copy, "t")) === 0);
      await copy.end();
      await admin.query("drop database sw_copy");
      await admin.query("alter database sw_1 rename to sw_renamed");
      await admin.query("alter database sw_renamed rename to sw_1");
    }
    for (const c of [one, two]) {
      c.db = client(at(c.name), { max: 1 });
      await c.db.query("insert into t values (1, now())");
      await until(`swept in ${c.name}`, 10_000, async () => (await count(c.db, "t")) === 0);
    }
    assert.doesNotMatch(readFileSync(server.log, "utf8"), /database \d+ does not exist/, "no sweeper started for a database that was dropped");
    await drop(all);
  });

  test("a database that becomes a template loses its sweeper, so that a role that does not own it can copy it, and has one again once it is none", async () => {
    await restart();
    const [copy] = (await copies(1)) as [Copy];
    await until("its sweeper", 5000, async () => (await sweepers()).length === 1);
    await copy.db.end();
    await admin.query("create role sw_maker login createdb");
    await admin.query("alter database sw_0 is_template true");
    await until("its sweeper gone", 5000, async () => (await sweepers()).length === 0);
    const maker = client(server.url.replace("postgres@", "sw_maker@"), { max: 1 });
    await maker.query("create database sw_made template sw_0");
    await maker.end();
    await admin.query("alter database sw_0 is_template false");
    await until("one in each", 5000, async () => (await sweepers()).map((s) => s.datname).join() === "sw_0,sw_made");
    await admin.query("drop database sw_made with (force)");
    await drop([copy]);
  });
});
