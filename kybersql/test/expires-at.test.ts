// kyber.expires_at: a live query's deadline, by the server's clock. Once it comes the worker delivers the subscription
// nothing more and ends it with an error body, SQLSTATE 28000 (expire_due in extension/src/worker.c), and a subscription
// asked for past it ends on its first body. The deadline is the subscription's, not the query's: subscriptions with
// different deadlines share one query. A database of its own.
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { expiresAtOf, faults, LiveError, type LiveBatch } from "../src/live.ts";
import { postgres } from "../src/compat.ts";
import { Postgres } from "./reference/index.ts";
import { dropWithWorker, liveSkip, restartWorker, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);

type Row = { id: number; v: number };

/** How late after its deadline a subscription may still hear of it: the worker's pass in progress, and the read that brings the body. */
const SLACK_MS = 400;

const expired = (e: unknown): boolean => e instanceof LiveError && e.code === "28000";

describe("kyber.expires_at", { skip }, () => {
  const name = "kyber_test_expires";
  const at = () => Object.assign(new URL(url!), { pathname: `/${name}` }).href;
  const admin = new Postgres(url!, { max: 1 });
  const sql = new Postgres(at(), { max: 4 });
  const server = async () => JSON.parse(((await sql.query<{ s: string }>("select kyber.server() as s")) as [{ s: string }])[0].s) as { queries: number };
  const write = (id: number) => sql.query("update t set v = v + 1 where id = $1", [id]);
  const text = "select id, v from t where id <= 3 order by id";
  const soon = (ms: number) => new Date(Date.now() + ms);

  before(async () => {
    await dropWithWorker(admin, name);
    await admin.query(`create database ${name} template template0`);
    await sql.query("create extension kyber");
    await sql.query("create table t (id int primary key, v int not null)");
    await sql.query("insert into t select g, 0 from generate_series(1, 5) g");
    // So that the worker is up before the first deadline is set.
    await (await sql.watch<Row>(text, [])).close();
  });
  afterEach(() => {
    faults.unexpiring = undefined;
  });
  after(async () => {
    try {
      await sql.end();
      await dropWithWorker(admin, name);
    } finally {
      await admin.end();
    }
  });

  /** A live query's batches as they arrive, each with when it came, and how its readers ended. */
  const record = (live: { batches(): AsyncIterable<LiveBatch<Row[]>> }) => {
    const seen: { at: number; batch: LiveBatch<Row[]> }[] = [];
    const ended = (async () => {
      for await (const batch of live.batches()) seen.push({ at: Date.now(), batch });
    })().then(
      () => undefined,
      (e: unknown) => e,
    );
    return { seen, ended };
  };

  test("an idle live query ends at its deadline with 28000, though no commit comes", async () => {
    const deadline = soon(1200);
    const errors: unknown[] = [];
    await using live = await sql.watch<Row>(text, [], { expiresAt: deadline, share: false, onError: (e) => errors.push(e) });
    assert.equal(live.status, "live");
    const { ended } = record(live);
    const thrown = await ended;
    const late = Date.now() - deadline.getTime();
    assert.ok(expired(thrown), `the reader ended with ${String(thrown)}`);
    assert.ok(late >= -50 && late < SLACK_MS, `ended ${late} ms after its deadline`);
    assert.equal(live.status, "error");
    assert.match((thrown as Error).message, /expired at \d{4}-\d\d-\d\dT[\d:.]+Z/);
    assert.ok(errors.length <= 1 && (errors.length === 0 || expired(errors[0])));
    await assert.rejects(live.sync(), expired);
  });

  test("under constant writes, nothing is delivered past the deadline, and a live query without one goes on", async () => {
    const deadline = soon(1000);
    await using ending = await sql.watch<Row>(text, [], { expiresAt: deadline, share: false });
    await using plain = await sql.watch<Row>(text, [], { share: false });
    // One query in the worker for both: the deadline is the subscription's.
    assert.equal((await server()).queries, 1);
    const a = record(ending);
    const b = record(plain);
    let writing = true;
    const writer = (async () => {
      for (let i = 0; writing; i++) {
        await write((i % 3) + 1);
        await sleep(10);
      }
    })();
    const thrown = await a.ended;
    await sleep(500);
    writing = false;
    await writer;
    await plain.sync();
    assert.ok(expired(thrown));
    assert.ok(a.seen.length > 0, "it was delivered writes before its deadline");
    const last = a.seen.at(-1)!.at - deadline.getTime();
    assert.ok(last < SLACK_MS, `a delivery came ${last} ms after the deadline`);
    assert.ok(b.seen.some((s) => s.at > deadline.getTime() + SLACK_MS), "the live query without a deadline went on");
    assert.equal(plain.status, "live");
    assert.deepEqual(plain.data, await sql.query<Row>(text));
  });

  test("a deadline already past ends the live query on its first body: watch() rejects", async () => {
    await assert.rejects(sql.watch<Row>(text, [], { expiresAt: new Date(Date.now() - 1000), share: false }), expired);
    await assert.rejects(sql.watch<Row>(text, [], { expiresAt: new Date(0), share: false }), expired);
  });

  test("a restarted worker takes the deadline again with the subscription, and ends it then", async () => {
    const deadline = soon(2500);
    await using live = await sql.watch<Row>(text, [], { expiresAt: deadline, share: false });
    const { seen, ended } = record(live);
    await restartWorker(admin, name);
    await write(1);
    await live.sync();
    assert.ok(Date.now() < deadline.getTime(), "the restart took longer than the deadline allows for this test");
    assert.equal(live.status, "live");
    assert.ok(seen.some((s) => s.batch.resynced));
    const thrown = await ended;
    assert.ok(expired(thrown));
    const late = Date.now() - deadline.getTime();
    assert.ok(late < SLACK_MS, `ended ${late} ms after its deadline`);
  });

  test("shared handles with different deadlines are subscriptions of their own, each ending at its own", async () => {
    const first = soon(1000);
    const second = soon(2500);
    await using a = await sql.watch<Row>(text, [], { expiresAt: first });
    await using b = await sql.watch<Row>(text, [], { expiresAt: second });
    await using c = await sql.watch<Row>(text, [], { expiresAt: second });
    const ra = record(a);
    const rb = record(b);
    const rc = record(c);
    assert.ok(expired(await ra.ended));
    assert.ok(Date.now() - first.getTime() < SLACK_MS);
    assert.equal(b.status, "live");
    await write(2);
    await b.sync();
    assert.ok(rb.seen.length > 0, "the later deadline's handle went on past the earlier");
    assert.ok(expired(await rb.ended));
    assert.ok(expired(await rc.ended));
    assert.ok(Date.now() - second.getTime() < SLACK_MS);
    assert.ok(Date.now() - second.getTime() >= -50, "the earlier deadline ended the later");
  });

  test("as() gives every live query made as it the identity's deadline, and the earlier of two wins", async () => {
    const session = soon(2500);
    const user = sql.as({ expiresAt: session });
    await using inherited = await user.watch<Row>(text, [], { share: false });
    // A later deadline of the watch's own cannot outlast the identity's.
    await using later = await user.watch<Row>(text, [], { share: false, expiresAt: soon(60_000) });
    await using earlier = await user.watch<Row>(text, [], { share: false, expiresAt: soon(1000) });
    const e = record(earlier);
    const i = record(inherited);
    const l = record(later);
    assert.ok(expired(await e.ended));
    assert.ok(Date.now() < session.getTime(), "the watch's earlier deadline ended it first");
    assert.ok(expired(await i.ended));
    assert.ok(expired(await l.ended));
    assert.ok(Date.now() - session.getTime() < SLACK_MS);
    // Other statements as the identity are not limited by it.
    assert.deepEqual(await user.query<{ one: number }>("select 1 as one"), [{ one: 1 }]);
  });

  test("the compatible sql's as() carries the deadline to its live queries, tagged and plain", async () => {
    const compat = postgres(at(), { max: 2 });
    try {
      const session = soon(1500);
      const user = compat.as({ expiresAt: session });
      await using tagged = await user`select id, v from t where id <= 3 order by id`.watch();
      await using plain = await user.watch(text);
      const connection = await user.reserve();
      await using reserved = await connection.watch(text);
      for (const live of [tagged, plain, reserved]) assert.ok(expired(await record(live as never).ended));
      assert.ok(Date.now() - session.getTime() < SLACK_MS);
      connection.release();
    } finally {
      await compat.end();
    }
  });

  test("a throttled live query ends at its deadline, not its next tick", async () => {
    const deadline = soon(1000);
    await using live = await sql.watch<Row>(text, [], { expiresAt: deadline, throttle: 60_000, share: false });
    const { ended } = record(live);
    await write(1);
    assert.ok(expired(await ended));
    assert.ok(Date.now() - deadline.getTime() < SLACK_MS);
  });

  test("a sync() waiting at the deadline rejects with the expiry", async () => {
    // A throttle of a minute holds the write's delivery until the next whole minute, so this sync() is still waiting when the deadline comes, unless that minute turns before it. Past the turn, not to it: a timer can fire a few milliseconds early, and a first result worked out before the turn lets the write after it go at once.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 2000) await sleep(left + 100);
    const deadline = soon(1000);
    await using live = await sql.watch<Row>(text, [], { expiresAt: deadline, throttle: 60_000, share: false });
    await write(3);
    await assert.rejects(live.sync({ timeout: 5000 }), expired);
  });

  test("every way to write an instant is one deadline: a JWT's exp, a Date, a Temporal instant, an ISO string", () => {
    const ms = 1797451200000;
    for (const same of [1797451200, new Date(ms), { epochMilliseconds: ms }, "2026-12-16T20:00:00Z", "2026-12-16 21:00:00.000+01:00", "2026-12-16T12:00-08:00"]) assert.equal(expiresAtOf(same), ms, String(same));
    assert.equal(expiresAtOf(1797451200.25), ms + 250);
    const { Temporal } = globalThis as { Temporal?: { Instant: { from(s: string): { epochMilliseconds: number } } } };
    if (Temporal) assert.equal(expiresAtOf(Temporal.Instant.from("2026-12-16T20:00:00Z")), ms);
  });

  test("a JWT's exp ends a live query at that second", async () => {
    const exp = Math.floor(Date.now() / 1000) + 2;
    await using live = await sql.watch<Row>(text, [], { expiresAt: exp, share: false });
    assert.ok(expired(await record(live).ended));
    const late = Date.now() - exp * 1000;
    assert.ok(late >= -50 && late < SLACK_MS, `ended ${late} ms after exp`);
  });

  test("an expiresAt that names no one instant is refused: epoch milliseconds, a time with no offset, an invalid Date", async () => {
    assert.throws(() => sql.as({ expiresAt: Date.now() + 1000 }), /looks like milliseconds/);
    for (const bad of [Date.now() + 1000, Number.NaN, Infinity, "2030-01-01T00:00:00", "2030-01-01", "1797451200", "tomorrow", new Date(Number.NaN), null, {}]) {
      await assert.rejects(sql.watch<Row>(text, [], { expiresAt: bad as unknown as Date }), TypeError, String(bad));
      assert.throws(() => sql.as({ expiresAt: bad as unknown as Date }), TypeError, String(bad));
    }
  });

  test("a server whose kyber predates kyber.expires_at refuses a live query with a deadline rather than deliver past it", async () => {
    const own = new Postgres(at(), { max: 2 });
    try {
      faults.unexpiring = true;
      await assert.rejects(own.watch<Row>(text, [], { expiresAt: soon(60_000) }), /predates expiresAt/);
      await using plain = await own.watch<Row>(text, []);
      assert.equal(plain.status, "live");
    } finally {
      await own.end();
    }
  });

  describe("from SQL", () => {
    const channel = 424242;
    const subscribe = (settings: string[] | null) =>
      sql.query<{ id: string; epoch: string }>("select id::text, epoch::text from kyber.subscribe($1, $2, null, $3::text[])", [channel, text, settings]);
    /** The bodies queued for one subscription, once there are any: a read returns once anything on the channel is. */
    const read = async (epoch: string, id: string) => {
      for (let i = 0; i < 50; i++) {
        const rows = await sql.query<{ sub: string; body: string }>("select sub::text, body from kyber.next($1, 0, 200, $2)", [channel, epoch]);
        const own = rows.filter((r) => r.sub === id).map((r) => JSON.parse(r.body) as Record<string, unknown>);
        if (own.length) return own;
      }
      return [];
    };

    test("kyber.expires_at in the settings takes any timestamptz the session reads; past it, an error body", async () => {
      const [{ id, epoch }] = (await subscribe(["kyber.expires_at", "2000-01-01 00:00:00+00"])) as [{ id: string; epoch: string }];
      assert.deepEqual((await read(epoch, id)).map((b) => b.code), ["28000"]);
      const [ok] = (await subscribe(["kyber.expires_at", "infinity"])) as [{ id: string; epoch: string }];
      assert.ok(Array.isArray((await read(ok.epoch, ok.id))[0]?.rows));
      await sql.query("select kyber.unsubscribe($1)", [ok.id]);
    });

    test("a JWT's exp is a value as it is, and epoch milliseconds are refused", async () => {
      const exp = Math.floor(Date.now() / 1000) + 2;
      for (const [value, at] of [[String(exp), exp], [`${exp}.5`, exp + 0.5]] as const) {
        const [{ id, epoch }] = (await subscribe(["kyber.expires_at", value])) as [{ id: string; epoch: string }];
        await sleep(at * 1000 - Date.now() + SLACK_MS);
        const last = (await read(epoch, id)).at(-1)!;
        assert.equal(last.code, "28000", value);
        assert.equal(Date.parse(/expired at (\S+Z)/.exec(last.error as string)![1]!), at * 1000);
      }
      await assert.rejects(subscribe(["kyber.expires_at", String(Date.now())]), { code: "22008" });
    });

    test("a value that is no timestamptz fails kyber.subscribe, naming the setting", async () => {
      await assert.rejects(subscribe(["kyber.expires_at", "tomorrow-ish"]), (e: Error & { where?: string; code?: string }) => {
        assert.equal(e.code, "22007");
        assert.match(e.where ?? "", /kyber\.expires_at/);
        return true;
      });
    });

    test("a session's kyber.expires_at is its subscriptions', and their own settings outrank it", async () => {
      const rows = await sql.transaction(async (tx) => {
        await tx.query("set local kyber.expires_at = '2000-01-01 00:00:00+00'");
        const past = await tx.query<{ id: string; epoch: string }>("select id::text, epoch::text from kyber.subscribe($1, $2)", [channel, text]);
        const own = await tx.query<{ id: string; epoch: string }>("select id::text, epoch::text from kyber.subscribe($1, $2, null, array['kyber.expires_at', 'infinity'])", [channel, text]);
        return [past[0]!, own[0]!];
      });
      const [past, own] = rows as [{ id: string; epoch: string }, { id: string; epoch: string }];
      assert.deepEqual((await read(past.epoch, past.id)).map((b) => b.code), ["28000"]);
      assert.ok(Array.isArray((await read(own.epoch, own.id))[0]?.rows));
      await sql.query("select kyber.unsubscribe($1)", [own.id]);
    });
  });
});
