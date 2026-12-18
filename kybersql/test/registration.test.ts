import assert from "node:assert/strict";
import { test } from "node:test";
import { dropWithWorker, faultsTest, liveSkip, onRing, ownServer, ownServerSkip, Reader, sameAsRun, sleep } from "./helpers.ts";
import { Postgres } from "./reference/index.ts";
import { A, B, replay } from "./registration-model.ts";

const url = process.env.KYBER_TEST_PG;
const timeout = 30_000;

/** Poll a barrier; elapsed time never establishes the order of two events. */
async function until(what: string, check: () => Promise<boolean>) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`did not observe ${what}`);
    await sleep(10);
  }
}

type Row = { id: number; v: number };
const rows = (answer: number) => [{ id: 1, v: Number(Boolean(answer & A)) }, { id: 2, v: Number(Boolean(answer & B)) }];
const stats = async (db: Postgres) => JSON.parse((await db.query<{ s: string }>("select kyber.server() as s"))[0]!.s) as {
  worker: number;
  gear: number;
  probes: number;
  deltas: number;
  probation_passes: number;
  probation_failures: number;
};

test("registration between flush and visibility: answering the second writer leaves the first pending", { skip: await ownServerSkip(url), timeout: 120_000 }, async (t) => {
  // Only the two writers wait for a standby. No reload while the live query is open: that alone can rerun it.
  const server = await ownServer(url!);
  try {
    server.restart({ synchronous_commit: "local", synchronous_standby_names: "absent", "kyber.delta_check_seconds": "0" });
    const db = new Postgres(server.url, { max: 4 });
    const writer = () => new Postgres(server.url, { max: 1, connection: { synchronous_commit: "on" } });
    const a = writer();
    const b = writer();
    const writes: Promise<void>[] = [];
    const hold = async (client: Postgres, id: number) => {
      const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid"))[0]!.pid;
      const write = client.query<{ x: string }>("update targets set v = 1 where id = $1 returning pg_current_xact_id()::text as x", [id]);
      let ended = false;
      const done = () => { ended = true; };
      writes.push(write.then(done, done));
      await until(`writer ${id} in SyncRep`, async () => {
        if (ended) {
          await write;
          assert.fail(`writer ${id} did not wait for a standby`);
        }
        return (await db.query("select 1 from pg_stat_activity where pid = $1 and wait_event = 'SyncRep'", [pid])).length === 1;
      });
      return async () => {
        const [released] = await db.query<{ ok: boolean }>("select pg_cancel_backend(pid) as ok from pg_stat_activity where pid = $1 and wait_event = 'SyncRep'", [pid]);
        assert.ok(released?.ok);
        return (await write)[0]!.x;
      };
    };
    try {
      const ring = await onRing(db);
      const step = replay(ring ? "ring" : "logical");
      t.diagnostic(ring ? "commit ring" : "logical decoding");
      await db.query("create table targets (id int primary key, v int) with (autovacuum_enabled = false)");
      await db.query("insert into targets values (0, 0), (1, 0), (2, 0)");
      // Start the slot / watch the table before either write. A third row witnesses decoding past both WAL records.
      const marker = await db.watch<Row>("select id, v from targets where id = 0");
      const initial = await stats(db);
      assert.equal(initial.gear, ring ? 2 : 1);
      const finishA = await hold(a, 1);
      const finishB = await hold(b, 2);
      step("write A", "flush A", "write B", "flush B");
      if (!ring) {
        const [m] = await db.query<{ x: string }>("update targets set v = 1 where id = 0 returning pg_current_xact_id()::text as x");
        await marker.awaitTxId(m!.x, { timeout });
        assert.equal(marker.data[0]!.v, 1);
        step("drain");
      }

      const text = "select id, v from targets where id > 0 order by id";
      const live = await db.watch<Row>(text);
      step("snapshot");
      if (!ring) step("cut");
      assert.deepEqual(live.initialData, rows(step("catch up", "register").answer));
      const reader = new Reader(live);
      await reader.next(); // initial
      const second = await finishB();
      step("show B", ...(ring ? ["publish B", "drain"] : ["unlock B"]), "rerun");
      await live.awaitTxId(second, { timeout });
      assert.deepEqual(live.data, rows(step("ack B").answer));
      const partial = await reader.next(timeout);
      assert.deepEqual(partial.value, rows(B));
      assert.deepEqual(partial.txids, [second]);

      const first = await finishA();
      step("show A", ...(ring ? ["publish A", "drain"] : ["unlock A"]), "rerun");
      await live.awaitTxId(first, { timeout });
      assert.deepEqual(live.data, rows(step("ack A").answer));
      await live.sync({ timeout });
      await sameAsRun(live.data, db, text);
      assert.equal((await stats(db)).worker, initial.worker);
      await live.close();
      await marker.close();
    } finally {
      await db.query("select pg_cancel_backend(pid) from pg_stat_activity where wait_event = 'SyncRep'");
      await Promise.all(writes);
      await Promise.all([a.end(), b.end(), db.end()]);
    }
  } finally {
    server.stop();
  }
});

faultsTest("a probe takes one new partner from its snapshot and owes the other across catch-up", { skip: await liveSkip(url), timeout: 180_000 }, async (t) => {
  const name = "kyber_test_registration";
  const admin = new Postgres(url!, { max: 1 });
  const db = new Postgres(Object.assign(new URL(url!), { pathname: "/" + name }).href, { max: 4 });
  try {
    await dropWithWorker(admin, name);
    await admin.query(`create database ${name} template template0`);
    // Neither a probation run nor an idle check may supply the answer. Observe each stop at both ends of the write.
    for (const setting of ["snapshot_pause = 1000", "catch_up_pause = 1000", "probe_pause = 1000", "delta_check_seconds = 0", "delta_probation = 0", "rerun_max_share = 100"]) {
      await admin.query(`alter database ${name} set kyber.${setting}`);
    }
    await db.query("create extension kyber");
    const ring = await onRing(db);
    // A nested loop visits only partner 1 at first. Leave room for HOT updates of two distant, unvisited keys.
    await db.query("create table partners (id int primary key, v int not null) with (autovacuum_enabled = false, fillfactor = 50)");
    await db.query("create table links (id int primary key, owner int not null, partner int not null) with (autovacuum_enabled = false)");
    await db.query("create index on links (owner)");
    await db.query("insert into partners select g, 0 from generate_series(1, 4000) g");
    await db.query("insert into links select g, (g-1) / 100, 1 from generate_series(1, 500) g");
    await db.query("analyze partners, links");
    const scan = db.as({ settings: { enable_hashjoin: "off", enable_mergejoin: "off", enable_seqscan: "off" } });
    const text = "select l.id, p.v from links l join partners p on p.id = l.partner where l.owner = $1 order by l.id";
    const watch = (owner: number) => scan.watch<Row>(text, [owner], { key: (r) => r.id });
    // Classify on a different owner; neither test query has probed either of its new keys.
    const warm = await watch(0);
    await warm.sync({ timeout });
    const before = await stats(db);
    assert.equal(before.gear, ring ? 2 : 1);
    for (let n = 0; n < 10 && (await stats(db)).probes === before.probes; n++) {
      await db.query("update links set partner = $1 where id = 1", [2 + n]);
      await warm.sync({ timeout });
    }
    assert.ok((await stats(db)).probes > before.probes, "no probe in warm-up");

    const stop = async () => {
      const [row] = await admin.query<{ query: string; batch: string | null }>(
        "select query, xact_start::text as batch from pg_stat_activity where pid = $1 and backend_type = 'kyber worker' and wait_event = 'PgSleep'", [before.worker],
      );
      return row;
    };
    const at = async (pause: string) => {
      let held: Awaited<ReturnType<typeof stop>>;
      await until(pause, async () => (held = await stop())?.query.startsWith("kyber." + pause + " ") === true);
      assert.ok(held?.batch);
      return held;
    };
    let previous = warm;
    for (const owner of [1, 2]) {
      const early = owner === 1;
      const step = replay(ring ? "ring" : "logical");
      const live = await watch(owner);
      // Keep the classification, but leave no other query that could account for the worker's probes.
      await previous.close();
      previous = live;
      await live.sync({ timeout });
      const reader = new Reader(live);
      await reader.next();
      const base = owner * 100;
      const partner = owner * 1000;
      const update = async (k: number, held: Awaited<ReturnType<typeof at>>) => {
        const [row] = await db.query<{ x: string }>("update partners set v = 1 where id = $1 returning pg_current_xact_id()::text as x", [partner + k]);
        assert.deepEqual(await stop(), held, `missed ${held.query} during commit ${row!.x}`);
        return row!.x;
      };
      const baseline = await stats(db);
      const [move] = await db.query<{ x: string }>("update links set partner = $1::int + (id - $2::int) where id in ($2 + 1, $2 + 2) returning pg_current_xact_id()::text as x", [partner, base]);

      const snapshot = await at("snapshot_pause");
      await update(A, snapshot);
      step("write A", "flush A", "show A", ring ? "publish A" : "unlock A", "snapshot");
      if (!ring) step("cut");
      // The WAL cutoff already excludes B at both stops. The ring reads B during catch-up only at the first.
      if (!early) step("catch up");
      const paused = await at(early ? "catch_up_pause" : "probe_pause");
      assert.equal(paused.batch, snapshot.batch);
      const xid = await update(B, paused);
      step("write B", "flush B", "show B", ring ? "publish B" : "unlock B");
      if (early) {
        step("catch up");
        assert.equal((await at("probe_pause")).batch, snapshot.batch);
      }
      const registered = step("register");
      t.diagnostic(`${ring ? "ring" : "logical"}: B ${early ? "before" : "after"} catch-up; model read=${registered.read}, pending=${registered.pending}, settle=${registered.settle}`);
      const pair = (data: Row[]) => data.slice(0, 2).map(({ id, v }) => ({ id: id - base, v }));
      // Sample at each acknowledgment, not after a later wait could have hidden a stale answer.
      const [first, atAck, atSync] = await Promise.all([
        reader.next(timeout),
        live.awaitTxId(xid, { timeout }).then(() => pair(live.data)),
        live.sync({ timeout }).then(() => pair(live.data)),
      ]);
      assert.equal(first.resynced, false);
      assert.ok(first.txids.includes(move!.x));
      assert.ok(!first.txids.includes(xid));
      assert.deepEqual(pair(first.value), rows(registered.answer));
      if (!(registered.read & B)) step("drain");
      const expected = rows(step("rerun", "ack B").answer);
      assert.deepEqual(atAck, expected, "awaitTxId");
      assert.deepEqual(atSync, expected, "sync");
      const after = await stats(db);
      assert.equal(after.worker, before.worker);
      assert.equal(after.probation_passes, 0);
      assert.equal(after.probation_failures, 0);
      assert.ok(after.probes > baseline.probes && after.deltas > baseline.deltas, "no probe result applied");
      await sameAsRun(live.data, scan, text, [owner]);
    }
    await previous.close();
  } finally {
    await db.end();
    await dropWithWorker(admin, name);
    await admin.end();
  }
});
