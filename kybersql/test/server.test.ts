// What takes a server of its own: settings that would stop or hold up every other test's commits.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { LiveError } from "../src/index.ts";
import { Postgres } from "./reference/index.ts";
import { faultsTest, type OwnServer, ownServer, ownServerSkip, sleep, timedTest } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await ownServerSkip(url);

describe("on a server of its own", { skip }, () => {
  let server: OwnServer;
  before(async () => {
    server = await ownServer(url!);
  });
  after(() => server.stop());

  test("a commit decoded before a query subscribes, which its snapshot does not show, reaches it", async () => {
    const local = { connection: { synchronous_commit: "local" } };
    const admin = new Postgres(server.url, { max: 2, ...local });
    const db = new Postgres(server.url, { max: 3, ...local });
    await admin.query("create table sy (id int primary key)");
    await admin.query("insert into sy values (0)");
    const warm = await db.watch("select count(*)::int4 as n from sy where id < 0"); // the worker is decoding
    await admin.query("alter system set synchronous_standby_names = 'nobody'");
    await admin.query("select pg_reload_conf()");
    await sleep(300);
    // In the WAL, so decoded, and not yet visible: its backend waits for a standby before it leaves the proc array.
    const writer = new Postgres(server.url, { max: 1, connection: { synchronous_commit: "on" } });
    const writing = writer.query("insert into sy values (1)").catch(() => {});
    const stopWaiting = () => admin.query("select pg_cancel_backend(pid) from pg_stat_activity where wait_event = 'SyncRep'");
    try {
      for (let i = 0; i < 100 && (await admin.query("select 1 from pg_stat_activity where wait_event = 'SyncRep'")).length === 0; i++) await sleep(20);
      await sleep(200);
      assert.deepEqual(await admin.query<{ id: number }>("select id from sy order by id"), [{ id: 0 }]);
      const [held] = await admin.query<{ x: string }>("select backend_xid::text as x from pg_stat_activity where wait_event = 'SyncRep'");
      assert.ok(held);
      // No hit on warm: only progress could falsely report a commit held in the proc array.
      await admin.query("insert into sy values (2)");
      await assert.rejects(warm.awaitTxId(held.x, { timeout: 100 }), /did not commit/);
      await admin.query("delete from sy where id = 2");
      const added: number[] = [];
      const live = await db.watch<{ id: number }>("select id from sy order by id", [], { onAdded: (e) => added.push(e.row.id) });
      assert.deepEqual(live.initialData, [{ id: 0 }]);
      // At once: sync() must wait for the rerun the commit needs, however soon it is asked.
      await stopWaiting();
      await writing;
      await live.sync({ timeout: 8000 });
      assert.deepEqual(live.data, [{ id: 0 }, { id: 1 }]);
      assert.deepEqual(added, [1]);
      await live.close();
      await warm.close();
    } finally {
      await stopWaiting();
      await writing;
      await admin.query("alter system reset synchronous_standby_names");
      await admin.query("select pg_reload_conf()");
      await Promise.all([writer.end(), db.end(), admin.end()]);
    }
  });

  timedTest("a commit decoded before it is visible is shown as soon as it is, with the worker idle, by a query its share put off", {}, async () => {
    const local = { connection: { synchronous_commit: "local" } };
    const admin = new Postgres(server.url, { max: 2, ...local });
    const database = new URL(server.url).pathname.slice(1);
    await admin.query(`alter database "${database}" set kyber.rerun_max_share = 1`);
    await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and backend_type = 'kyber worker'`);
    const db = new Postgres(server.url, { max: 3, ...local });
    const writer = new Postgres(server.url, { max: 1, connection: { synchronous_commit: "on" } });
    const stopWaiting = () => admin.query("select pg_cancel_backend(pid) from pg_stat_activity where wait_event = 'SyncRep'");
    let writing: Promise<unknown> = Promise.resolve();
    try {
      await admin.query("create function stalls(n int) returns int language plpgsql immutable as 'begin if n < 0 then for i in 1..3000000 loop null; end loop; end if; return n; end'");
      for (const table of ["put_off_a", "put_off_b"]) await admin.query(`create table ${table} as select 1 as id, 1 as n`);
      const b = await db.watch<{ n: number }>("select id, n from put_off_b");
      const a = await db.watch<{ n: number }>("select id, stalls(n) as n from put_off_a");
      const both = async (n: number) => {
        const x = await db.transaction(async (tx) => {
          for (const table of ["put_off_a", "put_off_b"]) await tx.query(`update ${table} set n = ${n}`);
          return (await tx.query<{ x: string }>("select pg_current_xact_id()::text as x"))[0]!.x;
        });
        await Promise.all([a.awaitTxId(x), b.awaitTxId(x)]);
      };
      for (let n = 2; n < 20; n++) await both(n);
      await admin.query("alter system set synchronous_standby_names = 'nobody'");
      await admin.query("select pg_reload_conf()");
      await sleep(300);
      const took: number[] = [];
      for (const n of [100, 200, 300]) {
        // The first slow turn is forgiven, and the second puts the query off for a second or so, which only an idle worker waives.
        await both(-n);
        await both(n);
        await both(-n - 1);
        writing = writer.query(`with w as (update put_off_a set n = ${n + 1}) update put_off_b set n = ${n + 1}`).catch(() => {});
        for (let i = 0; i < 100 && (await admin.query("select 1 from pg_stat_activity where wait_event = 'SyncRep'")).length === 0; i++) await sleep(20);
        await sleep(50);
        assert.deepEqual([a.data[0]!.n, b.data[0]!.n], [-n - 1, -n - 1], "the commit is not visible yet");
        const from = performance.now();
        await stopWaiting();
        while (a.data[0]!.n !== n + 1 || b.data[0]!.n !== n + 1) {
          assert.ok(performance.now() - from < 20_000, "the commit was not shown");
          await sleep(1);
        }
        took.push(performance.now() - from);
        await writing;
      }
      // The quickest of three, as the machine can be slow once too.
      assert.ok(Math.min(...took) < 200, `each commit took ${took.map((ms) => Math.round(ms)).join(", ")} ms to be shown`);
      await Promise.all([a.close(), b.close()]);
    } finally {
      await stopWaiting();
      await writing;
      await admin.query("alter system reset synchronous_standby_names");
      await admin.query("select pg_reload_conf()");
      await admin.query(`alter database "${database}" reset kyber.rerun_max_share`);
      await admin.query("drop table if exists put_off_a, put_off_b");
      await Promise.all([writer.end(), db.end(), admin.end()]);
    }
  });

  // A build with -DKYBER_FAULTS plants a proof that counts a decoded commit before it has left the proc array: the await of a commit a synchronous standby holds is what must catch it.
  faultsTest("a proof that counts a commit before it finishes is caught by the await of one held", {}, async (t) => {
    const local = { connection: { synchronous_commit: "local" } };
    const admin = new Postgres(server.url, { max: 2, ...local });
    const database = new URL(server.url).pathname.slice(1);
    await admin.query(`alter database "${database}" set kyber.progress_faults = 1`);
    await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and backend_type = 'kyber worker'`);
    const db = new Postgres(server.url, { max: 3, ...local });
    const writer = new Postgres(server.url, { max: 1, connection: { synchronous_commit: "on" } });
    let writing: Promise<unknown> = Promise.resolve();
    const stopWaiting = () => admin.query("select pg_cancel_backend(pid) from pg_stat_activity where wait_event = 'SyncRep'");
    try {
      await admin.query("create table held_fault (id int primary key)");
      const warm = await db.watch("select count(*)::int4 as n from held_fault where id < 0");
      await warm.awaitTxId((await admin.query<{ x: string }>("insert into held_fault values (0) returning pg_current_xact_id()::text as x"))[0]!.x);
      await admin.query("alter system set synchronous_standby_names = 'nobody'");
      await admin.query("select pg_reload_conf()");
      await sleep(300);
      writing = writer.query("insert into held_fault values (1)").catch(() => {});
      for (let i = 0; i < 100 && (await admin.query("select 1 from pg_stat_activity where wait_event = 'SyncRep'")).length === 0; i++) await sleep(20);
      const [held] = await admin.query<{ x: string }>("select backend_xid::text as x from pg_stat_activity where wait_event = 'SyncRep'");
      assert.ok(held);
      await admin.query("insert into held_fault values (2)");
      await warm.awaitTxId(held.x, { timeout: 2000 });
      assert.deepEqual(await admin.query("select id from held_fault where id = 1"), [], "the planted fault: an await resolved for a commit no session sees yet");
      await warm.close();
    } finally {
      await stopWaiting();
      await writing;
      await admin.query("alter system reset synchronous_standby_names");
      await admin.query("select pg_reload_conf()");
      await admin.query(`alter database "${database}" reset kyber.progress_faults`);
      await admin.query("drop table if exists held_fault");
      await Promise.all([writer.end(), db.end(), admin.end()]);
    }
  });

  test("a commit decoded before a rerun whose read set stays as it was, which its snapshot does not show, reaches the query", async () => {
    const local = { connection: { synchronous_commit: "local" } };
    const admin = new Postgres(server.url, { max: 2, ...local });
    const db = new Postgres(server.url, { max: 3, ...local });
    await admin.query("create table same_read (id int primary key, n int not null)");
    await admin.query("insert into same_read values (1, 0), (2, 0)");
    // Off the delta path, which would apply the change: each commit here runs it, and each run reads the same two rows.
    const live = await db.watch<{ id: number; n: number }>("select id, n from same_read order by id offset 0", [], { key: (r) => r.id });
    await admin.query("alter system set synchronous_standby_names = 'nobody'");
    await admin.query("select pg_reload_conf()");
    await sleep(300);
    // In the WAL, so decoded, and not yet visible: the query waits for it, still dirty.
    const writer = new Postgres(server.url, { max: 1, connection: { synchronous_commit: "on" } });
    const writing = writer.query("update same_read set n = 1 where id = 1").catch(() => {});
    const stopWaiting = () => admin.query("select pg_cancel_backend(pid) from pg_stat_activity where wait_event = 'SyncRep'");
    try {
      for (let i = 0; i < 100 && (await admin.query("select 1 from pg_stat_activity where wait_event = 'SyncRep'")).length === 0; i++) await sleep(20);
      await sleep(200);
      // A commit it can show: the run takes the other's name off the query, and only its read set's registration can say the other reached it.
      await admin.query("update same_read set n = 2 where id = 2");
      await live.sync({ timeout: 8000 }).catch(() => {});
      await sleep(300);
      assert.deepEqual(live.data, [{ id: 1, n: 0 }, { id: 2, n: 2 }]);
      await stopWaiting();
      await writing;
      await live.sync({ timeout: 8000 });
      assert.deepEqual(live.data, [{ id: 1, n: 1 }, { id: 2, n: 2 }]);
      await live.close();
    } finally {
      await stopWaiting();
      await writing;
      await admin.query("alter system reset synchronous_standby_names");
      await admin.query("select pg_reload_conf()");
      await Promise.all([writer.end(), db.end(), admin.end()]);
    }
  });

  test("a reloaded setting a result reads reaches every live query, with no write", async () => {
    const admin = new Postgres(server.url, { max: 2 });
    try {
      await admin.query("create schema later");
      await admin.query("create table rl (id int primary key)");
      await admin.query("create table later.rl (id int primary key)");
      await admin.query("insert into rl values (1)");
      await admin.query("insert into later.rl values (2)");
      const live = await admin.watch<{ id: number }>("select id from rl order by id");
      assert.deepEqual(live.initialData, [{ id: 1 }]);
      await admin.query("alter system set search_path = later, public");
      await admin.query("select pg_reload_conf()");
      // A new session reads the file's search_path, and so does every rerun from the reload on.
      const fresh = new Postgres(server.url, { max: 1, prepare: false });
      try {
        assert.deepEqual(await fresh.query("select id from rl order by id"), [{ id: 2 }]);
      } finally {
        await fresh.end();
      }
      for (let i = 0; i < 100 && live.data[0]?.id !== 2; i++) await sleep(50);
      assert.deepEqual(live.data, [{ id: 2 }]);
      await live.close();
    } finally {
      await admin.query("alter system reset search_path");
      await admin.query("select pg_reload_conf()");
      await admin.end();
    }
  });

  test("a commit decoded before a query subscribes reaches it, however many transactions the query's snapshot lists", async () => {
    // Prepared transactions stay in progress with no session holding them, so a snapshot can list hundreds, and its line in the read set runs to thousands of bytes. A snapshot lists them after every session's transaction, in the order they were prepared or its reverse, so the first and the last are at either end.
    server.restart({ max_prepared_transactions: "600" });
    const local = { connection: { synchronous_commit: "local" } };
    const admin = new Postgres(server.url, { max: 2, prepare: false, ...local });
    const writer = new Postgres(server.url, { max: 1, prepare: false, connection: { synchronous_commit: "on" } });
    const stopWaiting = () => admin.query("select pg_cancel_backend(pid) from pg_stat_activity where wait_event = 'SyncRep'");
    let writing: Promise<unknown> = Promise.resolve();
    try {
      await admin.query("create table many (id int primary key)");
      // The worker's slot first: making one waits for every transaction in progress to end.
      const warm = await admin.watch("select count(*)::int4 as n from many where id < 0");
      server.psql(Array.from({ length: 600 }, (_, i) => `begin; insert into many values (${i + 1}); prepare transaction 'many_${i + 1}';`).join("\n"));
      // A transaction after them that ends: a snapshot lists only what is in progress below the newest that ended.
      await admin.query("create table many_later (id int)");
      await admin.query("insert into many_later values (1)");
      const committed: number[] = [];
      for (const id of [1, 600]) {
        const xid = server.psql(`select transaction::text from pg_prepared_xacts where gid = 'many_${id}'`).trim();
        await admin.query("alter system set synchronous_standby_names = 'nobody'");
        await admin.query("select pg_reload_conf()");
        await sleep(300);
        // In the WAL, so decoded, and not yet visible: COMMIT PREPARED waits for a standby before the transaction leaves the proc array.
        writing = writer.query(`commit prepared 'many_${id}'`).catch(() => {});
        for (let i = 0; i < 100 && (await admin.query("select 1 from pg_stat_activity where wait_event = 'SyncRep'")).length === 0; i++) await sleep(20);
        await sleep(200);
        const live = await admin.watch<{ id: number }>(`select id, ${id} as round from many order by id`);
        assert.deepEqual(live.initialData.map((r) => r.id), committed);
        await assert.rejects(warm.awaitTxId(xid, { timeout: 100 }), /did not commit/);
        await stopWaiting();
        await writing;
        committed.push(id);
        await live.awaitTxId(xid, { timeout: 8000 });
        assert.deepEqual(live.data.map((r) => r.id), committed);
        await live.sync({ timeout: 8000 });
        assert.deepEqual(live.data.map((r) => r.id), committed, `after the commit of ${id}`);
        await live.close();
        // A reload runs every live query again, so it comes only after: it would show the commit whether or not it reached the query.
        await admin.query("alter system reset synchronous_standby_names");
        await admin.query("select pg_reload_conf()");
      }
      await warm.close();
    } finally {
      await stopWaiting();
      await writing;
      await admin.query("alter system reset synchronous_standby_names");
      await admin.query("select pg_reload_conf()");
      server.psql("select 'rollback prepared ' || quote_literal(gid) from pg_prepared_xacts \\gexec");
      await Promise.all([writer.end(), admin.end()]);
      server.restart();
    }
  });

  /**
   * A session whose transaction can be held between its commit's being visible to every other and its frame's being in the
   * commit ring, where a transaction deletes the files it dropped, two thousand here: `held` commits `statements`, stops
   * the backend there, and returns what lets it go on, or undefined where it was through before the signal. It is stopped
   * once the first of those files is gone. Until then it sends every session its invalidations, and one stopped as it
   * sends them holds a lock that all the others, and so the test, wait for. Logical decoding, which reads the commit in
   * the WAL, has no such moment, and the backend only finishes late.
   */
  const dropper = async (url: string) => {
    const own = new Postgres(url, { max: 1 });
    const [{ pid }] = (await own.query<{ pid: number }>("select pg_backend_pid() as pid")) as [{ pid: number }];
    await own.query("create temp table dropped (n int)");
    const drop = (files: number) => `do $$ begin for i in 1..${files} loop begin insert into dropped values (1); truncate dropped; exception when division_by_zero then null; end; end loop; end $$`;
    const held = async (sql: Postgres, statements: string[]): Promise<(() => Promise<void>) | undefined> => {
      const ring = async () => (JSON.parse((await sql.query<{ core: string }>("select kyber.core_info() as core"))[0]!.core) as { latest_csn?: number }).latest_csn;
      let before: number | undefined;
      // The file dropped last, which a commit deletes first.
      let first = "";
      let done = false;
      const committed = own
        .transaction(async (tx) => {
          for (const s of statements) await tx.query(s);
          await tx.query(drop(2000));
          const [{ file }] = (await tx.query<{ file: string }>("select current_setting('data_directory') || '/' || pg_relation_filepath('dropped') as file")) as [{ file: string }];
          await tx.query(drop(1));
          before = await ring();
          first = file;
        })
        .finally(() => (done = true));
      while (first === "" && !done) await sleep(1);
      while (!done && existsSync(first)) await new Promise((r) => setImmediate(r));
      if (!done) process.kill(pid, "SIGSTOP");
      await sleep(20);
      const caught = !done && (await ring()) === before;
      const go = async () => {
        process.kill(pid, "SIGCONT");
        await committed;
      };
      if (caught) return go;
      await go();
      return undefined;
    };
    return { held, end: () => own.end() };
  };
  const workerOf = async (sql: Postgres) => (await sql.query<{ pid: number }>("select pid from pg_stat_activity where datname = current_database() and backend_type = 'kyber worker'"))[0]!.pid;
  /** Stops the worker where it waits for work, and so holds no lock another session could wait for. */
  const stopWorker = async (sql: Postgres, worker: number) => {
    const waits = async () => (await sql.query<{ type: string | null }>("select wait_event_type as type from pg_stat_activity where pid = $1", [worker]))[0]!.type === "Extension";
    for (;;) {
      while (!(await waits())) await sleep(5);
      process.kill(worker, "SIGSTOP");
      if (await waits()) return;
      process.kill(worker, "SIGCONT");
    }
  };

  for (const where of ["its own", "another"]) {
    test(`a view replaced reaches its query, though the worker reads after it a commit of ${where} database that the last run showed`, { timeout: 120_000 }, async () => {
      const db = new Postgres(server.url, { max: 4 });
      const url = where === "another" ? Object.assign(new URL(server.url), { pathname: "/ddl_far" }).href : server.url;
      const far = new Postgres(url, { max: 2 });
      try {
        if (where === "another") {
          await db.query("create database ddl_far");
          await far.query("create extension kyber");
        }
        // A live query there, without which the ring keeps nothing of its database's DDL.
        await far.query("create table ddl_far_t (id int primary key)");
        const other = await far.watch("select id from ddl_far_t");
        await db.query("create table ddl_t (id int primary key)");
        await db.query("create view ddl_v as select id, 0 as n from ddl_t");
        const text = "select id, n from ddl_v order by id";
        const live = await db.watch<{ id: number; n: number }>(text, []);
        await live.sync();
        const worker = await workerOf(db);
        const late = await dropper(url);
        let caught = false;
        for (let i = 1; i <= 20 && !caught; i++) {
          const go = await late.held(db, []);
          if (!go) continue;
          caught = true;
          try {
            // A run whose snapshot shows that commit; then the worker reads nothing until both are in the ring, the view's first.
            await db.query("insert into ddl_t values ($1)", [i]);
            for (let t = 0; t < 500 && !live.data.some((r) => r.id === i); t++) await sleep(10);
            await sleep(100);
            await stopWorker(db, worker);
            await db.query("create or replace view ddl_v as select id, 1 as n from ddl_t");
          } finally {
            await go();
            process.kill(worker, "SIGCONT");
          }
        }
        assert.ok(caught, "a backend was stopped before its frame was in the ring");
        await live.sync({ timeout: 8000 });
        const fresh = await db.query<{ id: number; n: number }>(text);
        assert.equal(fresh[0]!.n, 1);
        assert.deepEqual(live.data, fresh);
        await Promise.all([live.close(), other.close(), late.end()]);
      } finally {
        await far.end();
        await db.query("drop view if exists ddl_v");
        await db.query("drop table if exists ddl_t, ddl_far_t");
        if (where === "another") await db.query("drop database if exists ddl_far with (force)");
        await db.end();
      }
    });
  }

  // Read as the column was, text, each int below is a length of a gigabyte, past which the key was looked for: the worker died of it, and the server with it.
  const retype = "alter table laid alter column v type int using -4";
  const rows = "insert into laid (v, id) select -4, g from generate_series(11, 20) g";
  for (const [how, write] of [
    ["in the transaction that retypes a column", (db: Postgres) => db.transaction(async (tx) => void (await tx.query(retype), await tx.query(rows))).then(() => true)],
    [
      "once a column's retype lets go of the table, and read before it,",
      async (db: Postgres, late: Awaited<ReturnType<typeof dropper>>, worker: number) => {
        // The worker takes in nothing of the retype until the rows are there to read.
        await stopWorker(db, worker);
        let go: (() => Promise<void>) | undefined;
        try {
          go = await late.held(db, [retype]);
          if (go) await db.query(rows);
        } finally {
          process.kill(worker, "SIGCONT");
          if (go) await sleep(500);
          await go?.();
        }
        return go !== undefined;
      },
    ],
  ] as const) {
    test(`rows written ${how} reach its query`, { timeout: 120_000 }, async () => {
      const db = new Postgres(server.url, { max: 4 });
      try {
        const late = await dropper(server.url);
        let done = false;
        for (let i = 1; i <= 20 && !done; i++) {
          await db.query("create table laid (v text not null, id int primary key, w text not null default 'w')");
          await db.query("insert into laid (v, id) select g::text, g from generate_series(1, 10) g");
          const live = await db.watch<{ id: number }>("select id from laid order by id", []);
          // On the delta path, whose plan reads each row's key.
          await db.query("update laid set w = 'x' where id = 1");
          await live.sync();
          const worker = await workerOf(db);
          done = await write(db, late, worker);
          if (done) {
            await live.sync({ timeout: 8000 });
            assert.deepEqual(live.data, Array.from({ length: 20 }, (_, n) => ({ id: n + 1 })));
            assert.equal(await workerOf(db), worker, "the worker is the one that was there");
          }
          await live.close();
          await db.query("drop table laid");
        }
        assert.ok(done, "a backend was stopped before its frame was in the ring");
        await late.end();
      } finally {
        await db.end();
      }
    });
  }

  test("not preloaded: a live query makes kyber's shared memory as it starts, and nothing that only looks does", async () => {
    server.restart();
    server.psql("create database idle");
    const elsewhere = Object.assign(new URL(server.url), { pathname: "/idle" }).href;
    // On the commit ring, two counts are of the whole server's commits.
    const report = async (sql: Postgres) => (await sql.query<{ s: string }>("select kyber.server() as s"))[0]!.s.replace(/"(watch_locks|ring_csn)":\d+/g, '"$1":0');
    const before = new Postgres(elsewhere, { max: 1 });
    await before.query("create extension kyber");
    const { loss_windows, expiry, coalesced, tracked, ...reserved } = JSON.parse(await report(before));
    assert.ok(loss_windows && expiry && coalesced && tracked, "what only a server that preloads kyber reports");
    await before.end();

    // With mmap, each dynamic shared memory segment is a file.
    server.restart({ shared_preload_libraries: "", dynamic_shared_memory_type: "mmap" });
    const reader = new Postgres(server.url, { max: 1 });
    const idle = new Postgres(elsewhere, { max: 1 });
    const db = new Postgres(server.url, { max: 2 });
    const segments = () => reader.query("select name from pg_ls_dir('pg_dynshmem') name order by name");
    try {
      const none = await segments();
      const nothing = await report(reader);
      assert.deepEqual(JSON.parse(nothing), { ...reserved, preloaded: false }, "it says what a server whose memory is there says");
      assert.equal(await report(reader), nothing);
      assert.deepEqual(await reader.query("select body from kyber.next(1, 0, 0, 7)"), [{ body: '{"epoch":0}' }]);
      await reader.query("select kyber.unsubscribe(1)");
      const refused = reader.transaction(async (tx) => {
        await tx.query("create table written ()");
        await tx.query("select kyber.subscribe(1, 'select 1')");
      });
      await assert.rejects(refused, /cannot start in a transaction that has written/);
      assert.deepEqual(await segments(), none);

      const live = await db.watch("select 1 as one");
      assert.deepEqual(live.data, [{ one: 1 }]);
      assert.ok((await segments()).length > none.length);
      // The session that found none finds it now.
      const { worker, subscriptions } = JSON.parse(await report(reader));
      assert.deepEqual([worker > 0, subscriptions], [true, 1]);
      // A database with no live query says what it said before there was any memory, once what is queued on the server is read.
      for (let i = 0; i < 100 && (await report(idle)) !== nothing; i++) await sleep(20);
      assert.equal(await report(idle), nothing);
      await live.close();
    } finally {
      await Promise.all([reader.end(), idle.end(), db.end()]);
      server.restart();
      server.psql("drop database idle");
    }
  });

  test("a plan made dear by a node type turned off is not compiled, and one dear by what it reads is", async () => {
    // A JIT provider that is none: whatever asks for JIT fails, in every build of Postgres, with no LLVM to find.
    server.restart({ jit_provider: "kyber", jit: "on", jit_above_cost: "100000" });
    const db = new Postgres(server.url, { max: 2 });
    const did = async () => JSON.parse((await db.query<{ s: string }>("select kyber.server() as s"))[0]!.s) as { probes: number; reruns: number };
    try {
      await db.query("drop table if exists items, notes");
      await db.query("create table items (id int primary key, owner int not null, g int not null)");
      await db.query("create table notes (id int primary key, g int not null, v int not null)");
      await db.query("insert into items select i, 0, i % 7 from generate_series(1, 30) i");
      await db.query("insert into notes select i, i % 7, 0 from generate_series(1, 30) i");
      await db.query("create index on items (owner)");
      await db.query("create index on notes (g, v)");
      await db.query("analyze items, notes");
      const text = "select i.id from items i where i.owner = $1::int and exists (select 1 from notes n where n.g = i.g and n.v > $2::int) order by i.id";
      const off = { enable_seqscan: "off", enable_bitmapscan: "off", enable_hashjoin: "off", enable_mergejoin: "off", enable_hashagg: "off", enable_material: "off", plan_cache_mode: "force_generic_plan" };
      // A run finds its rows by its indexes. The probe for a note finds the items of its g, which have none.
      const live = await db.as({ settings: off }).watch<{ id: number }>(text, [0, 0]);
      const before = await did();
      await db.query("update notes set v = 1 where id = 7");
      await live.sync();
      const after = await did();
      assert.deepEqual(live.data, [7, 14, 21, 28].map((id) => ({ id })));
      assert.deepEqual([after.probes > before.probes, after.reruns - before.reruns], [true, 0], "the probe answers it, and gives way to no run");
      await live.close();
      // With every plan past the threshold, the first run asks for JIT, and says what it found.
      await assert.rejects(db.as({ settings: { jit_above_cost: "0" } }).watch(text, [0, 0]), /_PG_jit_provider_init/);
    } finally {
      await db.query("drop table if exists items, notes");
      await db.end();
      server.restart();
    }
  });

  test("wal_level too low: a live query refuses to start, saying what to set", async () => {
    // From Postgres 19 a slot switches logical WAL on at replica, so only minimal is too low there.
    const probe = new Postgres(server.url, { max: 1 });
    const replicaWorks = Number((await probe.query<{ v: string }>("select current_setting('server_version_num') as v"))[0]!.v) >= 190000;
    const ring = (JSON.parse((await probe.query<{ c: string }>("select kyber.core_info() as c"))[0]!.c) as { core_hooks: boolean }).core_hooks;
    await probe.end();
    if (ring) {
      // On the commit ring a live query reads no WAL: at replica it starts and hears a write. Decoding the WAL instead still needs logical WAL, and says so.
      server.restart({ wal_level: "replica" });
      const db = new Postgres(server.url, { max: 2 });
      try {
        await db.query("drop table if exists low");
        await db.query("create table low (id int primary key)");
        const live = await db.watch<{ id: number }>("select id from low order by id");
        await db.query("insert into low values (1)");
        await live.sync();
        assert.deepEqual(live.data, [{ id: 1 }]);
        await live.close();
        await db.query("drop table low");
      } finally {
        await db.end();
      }
    }
    server.restart({ ...(replicaWorks ? { wal_level: "minimal", max_wal_senders: "0" } : { wal_level: "replica" }), ...(ring ? { "kyber.core_mode": "logical" } : {}) });
    const db = new Postgres(server.url, { max: 2 });
    try {
      await assert.rejects(db.watch("select 1 as one"), (e) => e instanceof LiveError && /wal_level = logical/.test(e.message) && /restart/.test(e.message));
      await assert.rejects(db.query("select * from kyber.subscribe(1, 'select 1')"), replicaWorks ? /wal_level = replica or logical/ : /wal_level = logical/);
      assert.deepEqual(await db.query("select 1 as one"), [{ one: 1 }]);
    } finally {
      await db.end();
      server.restart();
    }
  });

  test("an asynchronous commit reaches a client when the WAL does, not at the worker's next look", { timeout: 120_000 }, async (t) => {
    server.restart({ wal_writer_delay: "1ms" });
    const db = new Postgres(server.url, { max: 2, connection: { synchronous_commit: "off" } });
    try {
      if (Number((await db.query<{ v: string }>("select current_setting('server_version_num') as v"))[0]!.v) < 160000) return t.skip("before Postgres 16, the worker's timer finds it");
      await db.query("drop table if exists flushed");
      await db.query("create table flushed (id int primary key, v int not null)");
      await db.query("insert into flushed values (1, 0)");
      const [{ id, epoch }] = (await db.query<{ id: string; epoch: string }>("select id::text, epoch::text from kyber.subscribe(7700000021, 'select v from flushed')")) as [{ id: string; epoch: string }];
      const read = (after: string, wait: number) => db.query<{ seq: string; sub: string }>("select seq::text, sub::text from kyber.next(7700000021, $1, $2, $3)", [after, String(wait), epoch]);
      let after = "0";
      for (let rows = await read(after, 1000); ; rows = await read(after, 1000)) {
        if (rows.some((r) => r.sub === id)) {
          after = rows.at(-1)!.seq;
          break;
        }
      }
      // Its backend's wake comes before the flush, so without one from the flush the commit waits for the worker's 100 ms timer: about 50 at the median.
      const took: number[] = [];
      for (let i = 1; i <= 40; i++) {
        const t0 = performance.now();
        await db.query("update flushed set v = $1 where id = 1", [String(i)]);
        for (;;) {
          const rows = await read(after, 5000);
          if (rows.length === 0) continue;
          after = rows.at(-1)!.seq;
          if (rows.some((r) => r.sub === id)) break;
        }
        took.push(performance.now() - t0);
        await sleep(7 + i % 13);
      }
      took.sort((a, b) => a - b);
      assert.ok(took[20]! < 35, `commit to event, median: ${took[20]} ms`);
    } finally {
      await db.end();
      server.restart();
    }
  });

  test("a result most of kyber.delivery_memory long arrives after small results filled shared memory and were read, and nobody is evicted", { timeout: 180_000 }, async () => {
    // A new area, made by the first subscription after the restart.
    server.restart({ "kyber.delivery_memory": "8MB" });
    const db = new Postgres(server.url, { max: 1 });
    type State = { undelivered_bytes: number; request_bytes: number; evictions: number; subscriptions: number };
    const state = async () => JSON.parse(((await db.query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as State;
    const next = (channel: number, after: string, wait: number, epoch: string) =>
      db.query<{ seq: string; sub: string; body: string }>("select seq::text, sub::text, body from kyber.next($1, $2, $3, $4)", [channel, after, wait, epoch]);
    try {
      await db.query("drop table if exists wide");
      await db.query("create table wide (id int primary key, n int not null)");
      await db.query("insert into wide values (1, 1)");
      const [big] = (await db.query<{ id: string; epoch: string }>("select id::text, epoch::text from kyber.subscribe(1, $1)", ["select n, repeat('B', 7000000) as pad from wide where id = 1"])) as [{ id: string; epoch: string }];
      const epoch = big.epoch;
      /** The next body for the big query, acknowledged, with nothing after it. */
      const body = async (after: string) => {
        const deadline = Date.now() + 30_000;
        for (;;) {
          const rows = await next(1, after, 1000, epoch);
          const mine = rows.find((r) => r.sub === big.id);
          const lost = rows.find((r) => r.sub === "0" && JSON.parse(r.body).expired);
          if (lost) assert.fail(`its channel was evicted: ${lost.body}, with ${JSON.stringify(await state())}`);
          if (mine) {
            assert.deepEqual(await next(1, rows.at(-1)!.seq, 0, epoch), []);
            return mine;
          }
          if (rows.length > 0) after = rows.at(-1)!.seq;
          if (Date.now() > deadline) throw new Error("no body within 30 s");
        }
      };
      let last = await body("0");
      assert.ok(last.body.length > 7_000_000);
      await db.query("update wide set n = 2");
      last = await body(last.seq);
      assert.ok(last.body.length > 7_000_000);

      // Four channels each fill most of their quarter with small results, the area near its 8 MB, then read them all and unsubscribe. The pieces they took are freed, but Postgres keeps the last superblock of each size class they used, where no count of kyber's sees it.
      const channels: { channel: number; ids: string[]; after: string }[] = [];
      for (let channel = 2; channel <= 5; channel++) {
        const ids = (await db.query<{ id: string }>(`select id::text from generate_series(1, 439) g, lateral kyber.subscribe(${channel}, format('select %s as id, repeat(''w'', 4150) as pad', g + ${1000 * channel}))`)).map((r) => r.id);
        let read = 0;
        let after = "0";
        while (read < ids.length) {
          const rows = await next(channel, after, 2000, epoch);
          assert.ok(rows.length > 0, `channel ${channel} read ${read} of ${ids.length}`);
          read += rows.filter((r) => r.sub !== "0").length;
          after = rows.at(-1)!.seq;
        }
        channels.push({ channel, ids, after });
      }
      for (const c of channels) {
        await next(c.channel, c.after, 0, epoch);
        await db.query("select kyber.unsubscribe(s) from unnest($1::bigint[]) s", [`{${c.ids.join(",")}}`]);
      }
      for (let i = 0; i < 100 && (await state()).subscriptions > 1; i++) await sleep(50);
      const before = await state();
      assert.deepEqual([before.undelivered_bytes, before.request_bytes, before.subscriptions], [0, 0, 1]);

      // Nothing is queued, so the next one fits: 7,000,000 bytes of 8 MB.
      await db.query("update wide set n = 3");
      last = await body(last.seq);
      assert.ok(last.body.length > 7_000_000 && last.body.includes('"3"'), last.body.slice(0, 200));
      assert.equal((await state()).evictions, before.evictions);
      await db.query("select kyber.unsubscribe($1)", [big.id]);
    } finally {
      await db.end();
      server.restart();
    }
  });
});
