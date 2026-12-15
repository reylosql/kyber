import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect, Fiber, Option, Redacted, Stream } from "effect";
import { SqlClient, Statement } from "effect/sql";
import * as KyberClient from "../src/effect.ts";
import { LiveError, PostgresError } from "../src/index.ts";
import { liveSkip } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);
const run = <A, E>(program: Effect.Effect<A, E, KyberClient.KyberClient | SqlClient.SqlClient>) =>
  Effect.runPromise(program.pipe(Effect.provide(KyberClient.layer({ url: Redacted.make(url!), maxConnections: 1 })), Effect.timeout("10 seconds")));

test("Effect SQL: bindings, row modes and early cursor return on one connection", { skip: !url }, () => run(Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const title = "tea ' $1";
  const query = sql<{ title: string }>`select ${title}::text as title`;
  assert.equal((yield* query)[0]!.title, title);
  assert.equal((yield* query.unprepared)[0]!.title, title);
  assert.match(JSON.stringify(yield* query.raw), /tea/);
  assert.deepEqual((yield* query.values)[0], [title]);
  assert.deepEqual((yield* query.valuesUnprepared)[0], [title]);
  assert.deepEqual(yield* sql`select generate_series(1, 1000) as n`.stream.pipe(Stream.take(2), Stream.runCollect), [{ n: 1 }, { n: 2 }]);
  assert.equal((yield* query)[0]!.title, title);
})));

test("Effect SQL: both services share the transaction, rollback and savepoints", { skip: !url }, () => run(Effect.gen(function* () {
  const sql = yield* KyberClient.KyberClient;
  const generic = yield* SqlClient.SqlClient;
  yield* sql`create temporary table effect_tx (id int primary key)`;
  yield* sql.withTransaction(Effect.gen(function* () {
    yield* sql`insert into effect_tx values (1)`;
    const failure = yield* Effect.flip(generic.withTransaction(generic`insert into effect_tx values (1)`));
    assert.equal(failure.reason._tag, "UniqueViolation");
    assert.ok(failure.reason.cause instanceof PostgresError);
    assert.equal((yield* generic`select id from effect_tx`)[0]!.id, 1);
  }));
  const aborted = yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
    yield* sql`insert into effect_tx values (2)`;
    return yield* Effect.fail("rollback");
  })));
  assert.equal(aborted, "rollback");
  // COMMIT of an aborted transaction succeeds with command tag ROLLBACK.
  const swallowed = yield* Effect.flip(sql.withTransaction(Effect.ignore(sql`insert into effect_tx values (1)`)));
  assert.match(swallowed.message, /rolled back/i);
  assert.deepEqual([...(yield* sql`select id from effect_tx`)], [{ id: 1 }]);
})));

test("Effect SQL: interruption cancels a running statement and rolls back before reuse", { skip: !url }, () => run(Effect.gen(function* () {
  const sql = yield* KyberClient.KyberClient;
  yield* sql`create table effect_cancel (id int)`;
  try {
    const result = yield* sql.withTransaction(Effect.gen(function* () {
      yield* sql`insert into effect_cancel values (1)`;
      return yield* sql`select pg_sleep(30)`;
    })).pipe(Effect.timeoutOption("200 millis"));
    assert.ok(Option.isNone(result));
    assert.equal((yield* sql`select * from effect_cancel`).length, 0);
  } finally {
    yield* sql`drop table effect_cancel`;
  }
})));

test("Effect watch: no gap at startup, stable snapshots, and early release", { skip }, () => run(Effect.gen(function* () {
  const sql = yield* KyberClient.KyberClient;
  yield* sql`create table effect_live (id int primary key, title text)`;
  try {
    const query = sql<{ id: number; title: string }>`select * from effect_live where id > ${0} order by id`;
    const results = yield* sql.watch(query).pipe(
      Stream.tap(rows => rows.length === 0 ? sql`insert into effect_live values (1, ${"tea"})` : Effect.void),
      Stream.take(2),
      Stream.runCollect,
    );
    assert.deepEqual(results, [[], [...(yield* query)]]);
    assert.deepEqual(results[1], [{ id: 1, title: "tea" }]);
    const count = sql`select (kyber.server()::json->>'subscriptions')::int as n`;
    while ((yield* count)[0]!.n !== 0) yield* Effect.sleep("10 millis");

    const started = yield* Deferred.make<void>();
    const reader = yield* sql.watch(query).pipe(
      Stream.runForEach(() => Deferred.succeed(started, undefined)),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(reader);
    while ((yield* count)[0]!.n !== 0) yield* Effect.sleep("10 millis");
  } finally {
    yield* sql`drop table effect_live`;
  }
})));

test("Effect watch: no uncommitted or untransformed reads", { skip: !url }, () => run(Effect.gen(function* () {
  const sql = yield* KyberClient.KyberClient;
  const first = Stream.runHead(sql.watch(sql`select 1 as n`));
  assert.ok((yield* Effect.flip(sql.withTransaction(first))) instanceof LiveError);
  const transformed = Effect.provideService(first, Statement.CurrentTransformer, () => Effect.succeed(sql`select 2 as n`));
  assert.ok((yield* Effect.flip(transformed)) instanceof LiveError);
})));
