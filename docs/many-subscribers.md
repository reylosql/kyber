# Many subscribers and games

A live query watched by thousands of clients still costs one rerun per commit. Pass each WebSocket to `websocket()` (or each HTTP request to `sse()`) so every viewer of a room shares one live query and one JSON encoding per change:

```ts
import { postgres, websocket } from "kybersql";

const sql = postgres(process.env.DATABASE_URL);

wss.on("connection", (socket, request) => {
  const room = Number(new URL(request.url!, "http://app").searchParams.get("room"));
  // one subscription and one JSON encoding per change for the whole room
  websocket(
    socket,
    sql<{ id: number; body: string }[]>`select id, body from messages where room = ${room} order by id desc limit 50`,
  );
});
```

Measured with 10,000 viewers of one room's last 20 messages in one process, one insert at a time (`kybersql/bench/fanout.ts`, Postgres 19.0 on an M1 Max at load averages of 13 to 21; sockets read and discarded each message):

| How | Last viewer, median | App CPU per message |
| --- | --- | --- |
| `.watch({ share: false })` per socket | 50 ms | 71 ms |
| `.watch()` per socket | 15 ms | 23 ms |
| `websocket()` per socket | 3.5 ms | 4.1 ms |
| One `.watch()`, sent on by the app | 0.5 ms | 1.2 ms |

The `websocket()` row includes writing JSON; the two `.watch()`-per-socket rows do not. Past thousands of viewers of one query, holding a single `.watch()` and broadcasting in app code still takes about a third of the CPU.

## A room on one app process

Route all clients of a room to the same app process, for example by hashing the room ID at the load balancer. That keeps one room to one subscription. Without sticky routing, every app process with a client in that room holds its own subscription, adding one extra worker delivery per change.

## Access at join

Check room membership once when a client connects, then watch the room under a shared role that can read all messages:

```ts
const [member] = await sql`select 1 from members where room = ${room} and user_id = ${userId}`;
if (!member) return socket.close(4403, "not a member");
websocket(socket, sql`select id, body from messages where room = ${room} order by id desc limit 50`);
```

Using `sql.as()` for per-viewer row-level security creates a separate live query per viewer. Each identity's rerun takes about 18 µs of worker CPU per message ([measured](design.md#matching-at-scale)), so 100,000 viewers in one room would burn ~1.8 s of worker time on every message.

## Per-tick state

Positions, cursors, presence, and typing status can live in tables watched by live queries, written as one commit per tick:

```ts
// every 50 ms: every player's position in one statement
await sql`update players p set x = u.x, y = u.y from unnest(${ids}::int[], ${xs}::real[], ${ys}::real[]) u(id, x, y) where p.id = u.id`;
```

Measured with one transaction per tick moving every player and one live query per zone (`kybersql/bench/ticks.ts`, same machine):

| Players, zones | Ticks a second, aiming at 20 | Commit per tick | Commit to event, median | Worker |
| --- | --- | --- | --- | --- |
| 1,000, 50 | 20.1 | 3.2 ms | 5.0 ms | 6% of a core |
| 10,000, 500 | 20.0 | 46 ms | 34 ms | 54% of a core |
| 50,000, 500 | 3.1 | 328 ms | 162 ms | 54% of a core |

Cursors and other positions that only browsers read need no row each. Keep one row per app server, holding every position it received since its last write. With 1,000 visitors sampled at 60 Hz, that took Postgres 7% of a core in place of 30% (`kybersql/bench/cursors.ts`, median of three runs). The [Presence & live cursors recipe](https://kybersql.com/docs/recipes/presence) has the code.

When to keep high-frequency state outside Postgres:

- **Past ~10,000 players at 20 Hz:** The write saturates Postgres before Kyber does. Keep positions in the room process's memory, broadcast them directly on its tick, and flush checkpoints to Postgres every few seconds (plus on important game events). Live queries then feed scoreboards, lobbies, and dashboards from those checkpoints.
- **Transient fire-and-forget events:** Reactions, pings, and per-frame input that need sub-tick latency belong in the room process or a dedicated pub/sub like Redis or NATS. Kyber only delivers committed transactions.

## Queues and `LISTEN`/`NOTIFY`

Fan-out does not need a queue. Work queues like [pgmq](https://github.com/pgmq/pgmq) deliver each message to a single consumer, and `LISTEN`/`NOTIFY` serializes every notifying commit in the cluster on one lock ([`async.c`](https://github.com/postgres/postgres/blob/REL_19_STABLE/src/backend/commands/async.c#L1295)). A live query already delivers changes to every subscriber via shared memory into your app process.

## Where the milliseconds go

| Step | Time |
| --- | --- |
| Commit to the event in the app process | 0.3 ms at the median, on the machine above |
| App process to a player | Half the player's round trip |
| The browser draws it | Up to a frame, 16.7 ms at 60 Hz |

Each database has one worker process that reruns its live queries sequentially. Adding cores speeds up database writes, not a single worker's live-query loop.
