# `kybersql/effect` prototype

Use Effect SQL for ordinary statements. To follow a result, give the same statement to `sql.watch`. The optional `kybersql/effect` entry point takes Effect 4.2 as a peer. It uses [kybersql](../kybersql/README.md), not `@effect/sql-pg`.

```ts
import { Config, Effect, Stream } from "effect";
import * as KyberClient from "kybersql/effect";

const follow = (owner: string) => Effect.gen(function* () {
  const sql = yield* KyberClient.KyberClient;
  const todos = sql<{ id: number; title: string }>`
    select id, title from todos where owner = ${owner} order by id
  `;
  yield* Stream.runForEach(sql.watch(todos), rows => Effect.log(rows));
});

const Database = KyberClient.layerConfig({ url: Config.Redacted("DATABASE_URL") });
const program = follow("ada").pipe(Effect.provide(Database));
```

| Expression | What the application reads |
| --- | --- |
| `yield* todos` | The rows once. |
| `todos.stream` | One result, row by row, then the stream ends. |
| `sql.watch(todos)` | The initial list, even if empty, then a new list for each changed result. |

Only the last operation needs the extension. It starts one watch, not an initial SELECT followed by a subscription. A matching insert from another application changes the result without either application publishing an invalidation key. Effect SQL's `reactive` keeps its existing semantics.

## Ordinary SQL

The layer provides `SqlClient.SqlClient` and `KyberClient.KyberClient` with the same transaction context. Code that doesn't watch queries can use the generic service:

```ts
import { SqlClient } from "effect/sql";

const complete = (id: number) => Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(Effect.gen(function* () {
    yield* sql`update todos set done = true where id = ${id}`;
    return yield* sql`select id, done from todos where id = ${id}`;
  }));
});
```

`KyberClient.layer({ url: Redacted.make(url) })` takes a URL already in memory. `KyberClient.make` acquires the client directly in a scope with Effect's `Reactivity` service. The scope owns one kybersql client. `maxConnections` sets kybersql's `max`, not a process-wide limit: live operations have a separate pool and a reader waiting in `kyber.next`.

## Live results

- Run the stream outside a transaction, with a statement from this client. The prototype refuses a watch under `Statement.CurrentTransformer` rather than compiling a statement that bypasses it. It does not support custom fragments from other drivers.
- The [watch](../kybersql/README.md#live-queries) registers a batch reader before handing over `initialData`. It emits each batch's value, not the mutable `data` array. Stopping the stream closes that handle, not the client.
- SQL failures carry Effect's `SqlError` and the original cause. Live failures retain `LiveError`. A reader that falls too far behind fails rather than silently dropping edits.
- Kybersql still handles sharing, ordering, reconnects and repair. A resync supplies the current result, not a replay of every missed commit. Use the existing handle for row events or transaction IDs.

## Before shipping

The [integration tests](../kybersql/test/effect.test.ts) exercise both services, transactions, interruption, cursors and live snapshots. Still to check: interruption during subscription startup, slow-reader overflow, worker recovery, identity and codec parity, and cancellation under contention. No other transport, ORM adapter or protocol change is part of this prototype.
