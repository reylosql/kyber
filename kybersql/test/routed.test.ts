// A server in front of Postgres that routes live queries itself, to a standby, as a host can: it
// announces kyber.live = routed in each connection's startup reply, and a connection that asks with
// the startup setting kyber.live = on is one to route. A proxy plays that server here, in front of
// the test database: it records the startup settings each connection asked with, and takes
// kyber.live out before it forwards them, as a routing server does.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, describe, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import postgres from "../src/index.ts";
import { LiveManager } from "../src/live.ts";
import { fakeServer } from "./fake-link.ts";
import { Postgres } from "./reference/index.ts";
import { liveSkip, proxy } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);

/** Hold or fail a primary read independently of the standby's deliveries. */
function split(t: TestContext, position: () => Promise<string>) {
  const primary = fakeServer({ position });
  const standby = fakeServer({ standby: true });
  const manager = new LiveManager(primary.link, standby.link);
  t.after(async () => {
    await manager.end();
    standby.close();
  });
  const watch = (text: string) => manager.subscribe({ text, params: [], decode: (rows) => rows }, {});
  return { standby, watch };
}

test("subscriptions made again share a fresh primary position, but a later watch cannot join a read in flight", { timeout: 5000 }, async (t) => {
  let reads = 0;
  let release!: (lsn: string) => void;
  const { standby, watch } = split(t, async () => {
    if (++reads === 1) return "1/100";
    if (reads === 2) return new Promise<string>((resolve) => (release = resolve));
    return "0/300";
  });
  const fences = () => standby.subscribed.map(({ query, after }) => [query, after]);
  const body = JSON.stringify({ cols: [["v", 25]], rows: [["one"]], n: 1 });
  const both = Promise.all([watch("select a from t"), watch("select b from t")]);
  await standby.reading();
  standby.page([["1", "1", body], ["2", "2", body]]);
  const [, b] = await both;
  assert.deepEqual(fences(), [["select a from t", "1/100"], ["select b from t", "1/100"]]);

  // One publication makes both repair. Close one and open a third while their read is held.
  await standby.reading();
  standby.page([["3", "1", '{"lost":true,"continues":true}'], ["4", "2", '{"lost":true}']]);
  await setImmediate();
  assert.equal(reads, 2);
  await b.close();
  const later = watch("select c from t");
  await setImmediate();
  assert.equal(reads, 3);
  release("0/200");
  await setImmediate();
  assert.deepEqual(fences().slice(2), [["select c from t", "0/300"], ["select a from t", "0/200"]]);
  standby.page([["5", "3", body], ["6", "4", body]]);
  await later;
});

const shortfall = (after: string) => `this standby has replayed the WAL to 0/100, short of ${after}, where the primary was when the live query was asked for, and got no further in 10000 ms`;

test("a refused initial fence is never lowered, even across a restore", { timeout: 5000 }, async (t) => {
  let reads = 0;
  const { standby, watch } = split(t, async () => ++reads === 1 ? "1/100" : "0/300");
  const opening = watch("select 1");
  await standby.reading();
  const message = shortfall("1/100");
  standby.page([["1", "1", JSON.stringify({ code: "55000", error: message })]]);
  await assert.rejects(opening, { code: "55000", message });
  assert.equal(reads, 1);
});

async function repairing(t: TestContext, positions: string[]) {
  const { standby, watch } = split(t, async () => positions.shift()!);
  const opening = watch("select 1");
  await standby.reading();
  standby.page([["1", "1", JSON.stringify({ cols: [["v", 23]], rows: [["1"]], n: 1 })]]);
  const live = await opening;
  await standby.reading();
  standby.page([["2", "1", '{"lost":true}']]);
  await standby.reading();
  return { standby, live };
}

for (const { cause, message, position, recheck } of [
  { cause: "replay is paused", message: shortfall("1/200"), position: "1/200", recheck: true },
  { cause: "the primary is further ahead", message: shortfall("1/200"), position: "2/10", recheck: true },
  { cause: "another fence was refused", message: shortfall("1/100"), position: "0/300", recheck: false },
  { cause: "the query failed", message: "cannot read the table", position: "0/300", recheck: false },
]) {
  test(`a 55000 during resync is final when ${cause}`, { timeout: 5000 }, async (t) => {
    const positions = ["1/100", "1/200", position];
    const { standby, live } = await repairing(t, positions);
    const next = live.batches()[Symbol.asyncIterator]().next();
    standby.page([["3", "2", JSON.stringify({ code: "55000", error: message })]]);
    await assert.rejects(next, { code: "55000", message });
    assert.deepEqual(positions, recheck ? [] : [position]);
    assert.deepEqual(standby.subscribed.map((s) => s.after), ["1/100", "1/200"]);
  });
}

test("a refused fence gets one retry per resync, even across repeated rewinds", { timeout: 5000 }, async (t) => {
  const positions = ["1/10", "1/20", "0/F0000000", "0/F0000010", "0/E0000000", "0/D0000000"];
  const { standby, live } = await repairing(t, positions);
  const batches = live.batches()[Symbol.asyncIterator]();
  const next = batches.next();
  standby.page([["3", "2", JSON.stringify({ code: "55000", error: shortfall("1/20") })]]);
  await standby.reading();
  standby.page([["4", "3", JSON.stringify({ cols: [["v", 23]], rows: [["2"]], n: 1 })]]);
  assert.ok((await next).value.resynced);

  const failure = assert.rejects(batches.next(), { code: "55000", message: shortfall("0/E0000000") });
  await standby.reading();
  standby.page([["5", "3", '{"lost":true}']]);
  await standby.reading();
  standby.page([["6", "4", JSON.stringify({ code: "55000", error: shortfall("0/F0000010") })]]);
  await standby.reading();
  standby.page([["7", "5", JSON.stringify({ code: "55000", error: shortfall("0/E0000000") })]]);
  await failure;
  assert.deepEqual(standby.subscribed.map((s) => s.after), ["1/10", "1/20", "0/F0000000", "0/F0000010", "0/E0000000"]);
  assert.deepEqual(positions, ["0/D0000000"]);
});

test("a primary position read that exhausts its deadline ends the resync without sending the old fence", { timeout: 5000 }, async (t) => {
  let reads = 0;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { standby, watch } = split(t, async () => {
    if (++reads === 1) return "1/100";
    now += 120_000;
    throw Object.assign(new Error("primary unavailable"), { code: "ECONNRESET" });
  });
  const opening = watch("select 1");
  await standby.reading();
  standby.page([["1", "1", JSON.stringify({ cols: [["v", 23]], rows: [["1"]], n: 1 })]]);
  const live = await opening;
  const next = live.batches()[Symbol.asyncIterator]().next();
  await standby.reading();
  standby.page([["2", "0", '{"epoch":0}']]);
  await assert.rejects(next, { code: "ECONNRESET" });
  assert.equal(reads, 2);
  assert.equal(standby.subscribed.length, 1);
});

describe("a server that routes live queries", { skip }, () => {
  const admin = new Postgres(url!, { max: 1 });
  const table = "routed_todos";
  before(async () => {
    await admin.query(`drop table if exists ${table}`);
    await admin.query(`create table ${table} (id int primary key, title text not null)`);
  });
  after(async () => {
    await admin.query(`drop table if exists ${table}`);
    await admin.end();
  });

  /** A live query through `p`, one write, and `sync()`: the write is in the result. */
  async function watchAndWrite(db: Postgres, id: number): Promise<void> {
    await using live = await db.watch<{ id: number; title: string }>(`select id, title from ${table} where id = $1 order by id`, [id], { key: (r) => r.id });
    assert.deepEqual(live.data, []);
    await db.query(`insert into ${table} values ($1, 'written')`, [id]);
    await live.sync();
    assert.deepEqual(live.data, [{ id, title: "written" }]);
  }

  for (const hint of [true, false]) {
    test(`the first watch takes one flight on one listener with ${hint ? "a route in the URL" : "an announcement on the primary"}`, { timeout: 10_000 }, async () => {
      const p = await proxy(url!, true, true);
      const target = new URL(p.url);
      if (hint) target.searchParams.set("options", "-c kyber.live=routed");
      const sql = postgres(target.href, { ssl: false });
      try {
        if (!hint) await sql`select 1`;
        await using live = await sql`select 42 as n`.watch();
        assert.deepEqual(live.initialData, [{ n: 42 }]);
        assert.deepEqual(p.seen.map((s) => s["kyber.live"]), hint ? ["on"] : [undefined, "on"]);
      } finally {
        await sql.end();
        await p.close();
      }
    });
  }

  test("a script awaiting only its first watch stays alive across the switch to the routed connection", async () => {
    const p = await proxy(url!, true, true);
    try {
      const script = `
        import postgres from "${new URL("../src/index.ts", import.meta.url).href}";
        const sql = postgres(process.env.KYBER_TEST_PG);
        const live = await sql.watch("select 42 as n");
        console.log(live.initialData[0].n);
        await live.close();
        await sql.end();
      `;
      const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, KYBER_TEST_PG: p.url }, timeout: 15_000 });
      assert.equal(stdout.trim(), "42");
    } finally {
      await p.close();
    }
  });

  test("announced, live queries go on connections that carry kyber.live = on, and nothing else does", async () => {
    const p = await proxy(url!, true);
    const db = new Postgres(p.url, { max: 2 });
    try {
      await watchAndWrite(db, 1);
      const marked = p.seen.filter((s) => s["kyber.live"] === "on");
      assert.ok(marked.length >= 1, "a live query's connection carried the marker");
      assert.equal(p.seen[0]?.["kyber.live"], undefined, "the first connection, before any announcement, carried none");
      assert.ok(p.seen.some((s) => s["kyber.live"] === undefined), "the client's own statements went unmarked");
      assert.ok(p.seen.every((s) => s["kyber.live"] === undefined || s["kyber.live"] === "on"));
    } finally {
      await db.end();
      await p.close();
    }
  });

  test("not announced, no connection carries the marker", async () => {
    const p = await proxy(url!, false);
    const db = new Postgres(p.url, { max: 2 });
    try {
      await watchAndWrite(db, 2);
      assert.ok(p.seen.length >= 2);
      assert.deepEqual(p.seen.filter((s) => "kyber.live" in s), []);
    } finally {
      await db.end();
      await p.close();
    }
  });

  test("a watchUrl given wins over the announcement", async () => {
    const p = await proxy(url!, true);
    const db = new Postgres(p.url, { max: 2, watchUrl: p.url });
    try {
      await watchAndWrite(db, 3);
      assert.deepEqual(p.seen.filter((s) => "kyber.live" in s), []);
    } finally {
      await db.end();
      await p.close();
    }
  });
});
