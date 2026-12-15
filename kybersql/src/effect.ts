import { Config, Context, Effect, Layer, Option, Redacted, type Scope, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlConnection, SqlError, Statement } from "effect/sql";
import type { PgHandle } from "./client.ts";
import { postgres, type ReservedSql, type Sql } from "./compat.ts";
import { ConnectionError, PostgresError, translate } from "./errors.ts";
import { close } from "./identity.ts";
import { LiveError } from "./live.ts";

export interface KyberClient extends SqlClient.Base {
  /** The initial result and each changed result, for the lifetime of the stream. */
  readonly watch: <A extends object>(query: Statement.Statement<A>) => Stream.Stream<readonly A[], SqlError.SqlError | LiveError>;
}

export const KyberClient = Context.Service<KyberClient, KyberClient & SqlClient.SqlClient>("kybersql/effect/KyberClient");

export interface KyberClientConfig {
  readonly url: Redacted.Redacted;
  readonly maxConnections?: number;
}

function reason(cause: unknown): SqlError.SqlErrorReason {
  const error = translate(cause);
  const fields = { cause, message: error instanceof Error ? error.message : String(error) };
  if (error instanceof ConnectionError) return new SqlError.ConnectionError(fields);
  if (error instanceof PostgresError) {
    const code = error.code;
    if (code.startsWith("08")) return new SqlError.ConnectionError(fields);
    if (code.startsWith("28")) return new SqlError.AuthenticationError(fields);
    if (code === "42501") return new SqlError.AuthorizationError(fields);
    if (code.startsWith("42")) return new SqlError.SqlSyntaxError(fields);
    if (code === "23505") return new SqlError.UniqueViolation({ ...fields, constraint: error.constraint_name ?? "unknown" });
    if (code.startsWith("23")) return new SqlError.ConstraintError(fields);
    if (code === "40001") return new SqlError.SerializationError(fields);
    if (code === "40P01") return new SqlError.DeadlockError(fields);
    if (code === "55P03") return new SqlError.LockTimeoutError(fields);
    if (code === "57014") return new SqlError.StatementTimeoutError(fields);
  }
  return new SqlError.UnknownError(fields);
}

const sqlError = (cause: unknown) => new SqlError.SqlError({ reason: reason(cause) });

const compiler = Statement.makeCompiler({
  dialect: "pg",
  placeholder: i => `$${i}`,
  onIdentifier: Statement.defaultEscape('"'),
  onRecordUpdate: (placeholders, alias, columns, values, returning) => [
    `(values ${placeholders}) AS ${alias}${columns}${returning ? ` RETURNING ${returning[0]}` : ""}`,
    returning ? values.flat().concat(returning[1]) : values.flat(),
  ],
  onCustom(type) { throw new TypeError(`Unsupported SQL fragment: ${type.kind}`); },
});

// Effect compiles binds as unknowns. Let postgres.js serialize them just as it does for unsafe().
function statement<A extends object = postgres.Row>(db: Sql | ReservedSql, text: string, params: readonly unknown[], prepare = true) {
  return db.unsafe<A[]>(text, params as postgres.ParameterOrJSON<never>[], { prepare, simple: false });
}

function connection(db: Sql | ReservedSql, cancelled?: () => void): SqlConnection.Connection {
  const query = (text: string, params: readonly unknown[], prepare: boolean, signal: AbortSignal) => {
    if (cancelled) signal.addEventListener("abort", cancelled, { once: true });
    return statement(db, text, params, prepare).signal(signal);
  };
  const execute = (prepare: boolean): SqlConnection.Connection["execute"] => (text, params, transform) =>
    Effect.tryPromise({
      try: async signal => {
        const rows = await query(text, params, prepare, signal);
        return transform ? transform(rows) : rows;
      },
      catch: sqlError,
    });
  const values = (prepare: boolean): SqlConnection.Connection["executeValues"] => (text, params) =>
    Effect.tryPromise({ try: signal => query(text, params, prepare, signal).values(), catch: sqlError });
  return {
    execute: execute(true),
    executeRaw: (text, params) => Effect.tryPromise({ try: signal => query(text, params, true, signal), catch: sqlError }),
    executeUnprepared: execute(false),
    executeValues: values(true),
    executeValuesUnprepared: values(false),
    executeStream: (text, params, transform) => Stream.unwrap(Effect.gen(function* () {
      const q = statement(db, text, params);
      const cursor = q.cursor(128)[Symbol.asyncIterator]();
      yield* Effect.addFinalizer(() => Effect.promise(async () => { await cursor.return?.(); }));
      return Stream.paginate(cursor, it => Effect.tryPromise({
        try: async () => {
          const next = await it.next();
          if (next.done) return [[], Option.none()] as const;
          return [transform ? transform(next.value) : next.value, Option.some(it)] as const;
        },
        catch: sqlError,
      }).pipe(Effect.onInterrupt(() => Effect.promise(() => {
        cancelled?.();
        return q.cancel();
      }))));
    })),
  };
}

function reserve(db: Sql): SqlConnection.Acquirer {
  return Effect.map(Effect.acquireRelease(
    Effect.callback<{ sql: ReservedSql; cancels: number }, SqlError.SqlError>((resume, signal) => {
      // postgres.js can't cancel a queued reservation. Give a late checkout straight back.
      db.reserve().then(sql => {
        if (signal.aborted) sql.release();
        else resume(Effect.succeed({ sql, cancels: 0 }));
      }, cause => resume(Effect.fail(sqlError(cause))));
    }),
    // A late cancel addresses the backend, so don't lend it to the next transaction.
    ({ sql, cancels }) => cancels ? Effect.promise(() => close(sql as ReservedSql & PgHandle, cancels)) : Effect.sync(() => sql.release()),
    { interruptible: true },
  ), lease => connection(lease.sql, () => lease.cancels++));
}

function watches(db: Sql, client: SqlClient.SqlClient): KyberClient["watch"] {
  const failure = (cause: unknown) => cause instanceof LiveError ? cause : sqlError(cause);
  return <A extends object>(query: Statement.Statement<A>) => Stream.unwrap(Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(client.transactionService)))
      return yield* Effect.fail(new LiveError("A live query cannot start in a transaction"));
    if (yield* Statement.CurrentTransformer)
      return yield* Effect.fail(new LiveError("A live query cannot bypass an Effect SQL statement transformer"));
    const { live, batches } = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async signal => {
          const [text, params] = query.compile();
          const live = await statement<A>(db, text, params).watch({ signal });
          // Register before yielding the snapshot: the consumer can pause there indefinitely.
          return { live, batches: live.batches()[Symbol.asyncIterator]() };
        },
        catch: failure,
      }),
      ({ live }) => Effect.promise(() => live.close()),
      { interruptible: true },
    );
    const changes = Stream.fromAsyncIterable({ [Symbol.asyncIterator]: () => batches }, failure);
    return Stream.concat(Stream.succeed(live.initialData), Stream.map(changes, batch => batch.value));
  }));
}

export const make = Effect.fnUntraced(function* (config: KyberClientConfig): Effect.fn.Return<
  KyberClient & SqlClient.SqlClient, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity
> {
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => postgres(Redacted.value(config.url), {
        isolateCancels: true,
        ...(config.maxConnections === undefined ? {} : { max: config.maxConnections }),
      }),
      catch: sqlError,
    }),
    sql => Effect.promise(() => sql.end()),
  );
  const pooled = connection(db);
  const client = yield* SqlClient.make({
    driver: "kybersql",
    acquirer: reserve(db),
    borrower: f => f(pooled),
    compiler,
    spanAttributes: [["db.system.name", "postgresql"]],
    releaseSavepoint: name => `RELEASE SAVEPOINT ${name}`,
    commit: conn => Effect.flatMap(conn.executeRaw("COMMIT", []), result =>
      result && typeof result === "object" && "command" in result && result.command === "ROLLBACK"
        ? Effect.fail(sqlError(new Error("Postgres rolled back an aborted transaction"))) : Effect.void),
  });
  return Object.assign(client, { watch: watches(db, client) });
});

export const layer = (config: KyberClientConfig) => Layer.effectContext(
  Effect.map(make(config), client => Context.make(KyberClient, client).pipe(Context.add(SqlClient.SqlClient, client))),
).pipe(Layer.provide(Reactivity.layer));

export const layerConfig = (config: Config.Wrap<KyberClientConfig>) => Layer.unwrap(Effect.map(Config.unwrap(config), layer));
