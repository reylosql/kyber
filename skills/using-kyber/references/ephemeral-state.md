# Ephemeral state

Storage and cleanup mechanisms in Postgres for presence, cursors, heartbeats, leases, and high-churn keys.

## Contents

- [Mechanism comparison](#mechanism-comparison)
- [Tracked unlogged tables](#tracked-unlogged-tables)
- [Loss windows](#loss-windows)
- [Coalesced writes](#coalesced-writes)
- [Expiry and socket-bound connections](#expiry-and-socket-bound-connections)

## Mechanism comparison

Kyber adds opt-in table knobs backed by Postgres shared memory and background workers so high-churn state stays in normal SQL tables without paying a full WAL fsync or heap bloat on every tick:

| Mechanism | SQL call | Row storage | Crash behavior | Preload required | Best for |
| --- | --- | --- | --- | --- | --- |
| Tracked unlogged table | `kyber.track('t')` | Unlogged heap + shared memory | Table empties on crash | Optional (row matching and async commit need preload) | Live cursors, typing indicators, disposable room presence |
| Loss window | `kyber.loss_window('t', '50 ms')` | Normal logged table | Drops up to one window of commits | Yes | High-write durable tables that tolerate ms of crash loss |
| Coalesced writes | `kyber.loss_window('t', '50 ms', coalesced => true)` | Shared memory per PK, flushed to logged table | Drops buffered window | Yes | Rapid per-key upserts (positions, counters, status) |
| Expiry and connections | `kyber.expiry('t', 'expires_at')`, `sql.openConnection()` | Regular or unlogged table | Normal table rules; lapsed proxies swept after restart | Yes | Sessions, leases, socket-bound presence |

Preloaded mechanisms require `shared_preload_libraries = 'kyber'` and a Postgres restart. Calling `kyber.track()`, `kyber.loss_window()`, or `kyber.expiry()` requires table ownership, so run them in migrations as the table owner rather than from a restricted app role. Reserve room in `max_worker_processes`: loss windows take 1 server-wide flusher, and expiry or coalesced writes take 1 server-wide launcher, 1 sweeper per active database, and up to 1 `kyber delete` worker per database while a slow row is deleted. With fewer places than active databases (`kyber.max_databases`, or what `max_worker_processes` leaves), databases take turns: expired rows and coalesced writes land about 0.1 s later for each database waiting.

## Tracked unlogged tables

Postgres `UNLOGGED` tables skip row WAL, so logical decoding does not see them by default. Call `kyber.track()` to install `ALWAYS` triggers (`kyber_capture` and `kyber_capture_truncate`) that copy committed rows into shared memory and log a small HMAC-signed WAL marker:

```sql
CREATE UNLOGGED TABLE presence (
  user_id int PRIMARY KEY,
  room text NOT NULL,
  status text NOT NULL
);

SELECT kyber.track('presence');
```

With `shared_preload_libraries = 'kyber'`, commits writing only tracked unlogged tables return without waiting for disk and match row by row in shared memory (including the delta path, with the whole old row regardless of replica identity). Without preload, or when `kyber.tracked_memory` (`64 MB` default, 4,096 pending transactions) fills, commits wait for their flush and wake every live query on the table.

Keep these limits in mind for tracked unlogged tables:

- **Partitioned tables:** `kyber.track()` refuses a partitioned parent; call it on each unlogged partition individually.
- **Disabled triggers:** Disabling or dropping either capture trigger ends active live queries on that table and refuses new ones until `SELECT kyber.track(...)` runs again.
- **Standbys:** Postgres forbids reading unlogged tables during recovery, so watches on tracked unlogged tables must run on the primary with `kyber.worker = on`. Behind a proxy advertising `kyber.live = routed`, `kybersql` routes them to the primary automatically.
- **Crashes vs restarts:** A clean restart keeps unlogged rows; an abnormal crash empties the table and shared memory, and clients resubscribe to the empty table.
- **Composability:** Tracked `UNLOGGED` tables compose with both `kyber.expiry()` and `REFERENCES kyber.connections ON DELETE CASCADE`. Loss windows and coalesced writes require logged tables.

## Loss windows

A loss window keeps a logged table durable across crashes except for a bounded tail of recent commits (`1 ms` to `1 minute`):

```sql
SELECT kyber.loss_window('positions', '50 ms'); -- bound crash loss to 50 ms
SELECT kyber.loss_window('positions');          -- inspect current window
SELECT kyber.loss_window('positions', null);    -- restore synchronous commits
```

Transactions touching only windowed tables commit with `synchronous_commit = off` while Kyber's background flusher flushes WAL before the shortest deadline expires.

- **Mixed transactions wait as normal:** Writing any non-windowed logged table, changing a catalog, or running `SET synchronous_commit` forces a synchronous commit. Temporary and unlogged tables do not force sync.
- **Live queries stay crash-safe:** Logical decoding reads only flushed WAL, so delivered states survive a crash and reach subscribers within the window.
- **Upper bound and failover:** The WAL writer already flushes within `3 * wal_writer_delay` (600 ms default), so longer windows add nothing. Windowed commits do not wait for synchronous standbys, so failover can drop up to one window.
- **Table requirements:** Requires preloaded `kyber` and a logged table that is neither partitioned nor a partition. `SET UNLOGGED` and `ATTACH PARTITION` are refused until the window ends via `SELECT kyber.loss_window('positions', null)`.

## Coalesced writes

Pass `coalesced => true` when rapid writes hit the same primary key within milliseconds. Writes buffer per key in shared memory (`kyber.coalesce_memory`, `64 MB` default, 8,192 pending transactions), and Kyber's sweeper lands only the newest row per key per window (committing per table owner and splitting past 0.4 s, including large single transactions):

```sql
CREATE TABLE cursors_durable (
  id int PRIMARY KEY,
  x int NOT NULL,
  y int NOT NULL
);

SELECT kyber.loss_window('cursors_durable', '50 ms', coalesced => true);

INSERT INTO cursors_durable (id, x, y) VALUES (7, 10, 20)
  ON CONFLICT (id) DO UPDATE SET x = excluded.x, y = excluded.y;

DELETE FROM cursors_durable WHERE id = 7;
```

Coalesced tables enforce strict rules, and violating them fails the statement or commit:

| Constraint | Rule |
| --- | --- |
| Schema | Logged table, non-deferrable primary key, no inheritance, no rules, preloaded `kyber`; DDL that would break one is refused, with the call to make first in its hint. Another role's `DROP TYPE … CASCADE` can still take the key: writes fail until it is added back |
| Allowed writes | Plain `INSERT` (overwrites matching PK), `INSERT ... ON CONFLICT (<pk>) DO UPDATE SET` updating every non-key column from `EXCLUDED`, and `DELETE` matching every PK column by equality |
| Refused writes | `ON CONFLICT ... DO NOTHING`, `UPDATE`, `MERGE`, `RETURNING`, and broader `DELETE` statements |
| Privileges | `INSERT` requires `SELECT` on key columns and `UPDATE` on non-key columns |
| Transactions | May write multiple coalesced tables together (shortest window wins); mixing any non-coalesced table, row locks, or DDL fails at commit, and `PREPARE TRANSACTION` fails at prepare time |
| Buffer limits | `kyber.coalesce_memory` (`64 MB` default) across up to 8,192 pending transactions; one role in one database may hold up to 3/4 of either limit (1/2 while another role waits), and a single transaction is capped at the same memory |
| Writers | A write replaces an earlier buffered write to the same key only when sent by the same role under the same settings; writes under different roles or settings land in order without coalescing |
| Visibility and sync | No session (including the writer) sees buffered rows until the sweeper commits them; `live.sync()` and `live.awaitTxId()` do not wait for buffered writes |
| Deferred validation | Sweeper applies writes under the caller's role, `search_path`, `kyber.connection`, and custom settings; locked rows retry about every 0.1 s, and slow triggers (over 1 s), serialization failures, and deadlocks retry per key from 0.1 s up to 1 min, without blocking other keys. Writes refused by constraints, RLS, or trigger errors drop and increment `coalesced.dropped` in `kyber.server()` (foreign-key refusals retry four times over ~1.5 s first); clean shutdown flushes for up to 20 s while making progress |
| Immediate bypass | `COPY`, `TRUNCATE`, and foreign-key cascades write immediately without buffering |

## Expiry and socket-bound connections

Expire stale rows on a schedule with `kyber.expiry()`, or delete them automatically on socket disconnect through `kyber.connections`.

### Time-based expiry

Register an indexed `timestamptz` column with `kyber.expiry()` so Kyber's per-database sweeper deletes expired rows every `kyber.sweep_interval` (`100 ms` default) in ordinary commits, emitting `removed` events to live queries:

```sql
CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  user_id int NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX ON sessions (expires_at);
SELECT kyber.expiry('sessions', 'expires_at');
```

Expiry rules and time limits:

- **Rows already expired:** `kyber.expiry()` fails with SQLSTATE `23514` if any row is already past that time. Confirm the column is an expiry time (naming `created_at` would empty the table), then pass `delete_expired => true`, or delete the rows `<= now()` in the same transaction as the call, so that none expires in between. Calling it again for the same column succeeds.
- **Requirements:** Use `kyber.expiry()` instead of `WHERE expires_at > now()`, which Kyber refuses because the clock advances without a commit. Requires preloaded Kyber, a non-temporary table (logged or unlogged) without `FORCE ROW LEVEL SECURITY`, a `timestamptz` column (`timestamp` without time zone is refused), and a non-partial index leading with that column. Losing the last such index, retyping the column, and `FORCE ROW LEVEL SECURITY` are refused until expiry ends via `SELECT kyber.expiry('sessions', null)`. Another role's `DROP FUNCTION … CASCADE` can still take the index, and each sweep then reads the whole table.
- **Time limits and locks:** Locked tables skip immediately until the next sweep, and locked rows skip while others delete. Each row delete (cascades and triggers included) gets 1 s, and tables owned by one role share 0.4 s per sweep (owners using all of it run last for 30 s). Rows whose delete exceeds 1 s (such as large lapsed proxies) move to a dedicated `kyber delete` worker (1 min first try, 10 min after; failed tries wait 10× their runtime, up to 1 h) while other rows continue.

### Socket-bound connections

Reference `kyber.connections` with `ON DELETE CASCADE` to delete presence rows when a socket closes or an app server crashes. This works on logged and tracked `UNLOGGED` tables; put `connection_id` first in an index so cascade deletes avoid sequential scans:

```sql
GRANT REFERENCES (id) ON kyber.connections TO app;  -- unless app owns the database

CREATE UNLOGGED TABLE room_presence (
  connection_id uuid NOT NULL DEFAULT kyber.connection_id()
    REFERENCES kyber.connections ON DELETE CASCADE,
  room text NOT NULL,
  user_id int NOT NULL,
  PRIMARY KEY (connection_id, room)
);

CREATE INDEX ON room_presence (room);
SELECT kyber.track('room_presence');
```

Open one connection handle per client socket in `kybersql`, register the socket `close` handler before the first `await` so early disconnects do not leak a connection row, attach `conn.settings` on writes, and handle `conn.ended` in case the proxy lapses during a database outage:

```ts
let closed = false;
let conn: Awaited<ReturnType<typeof sql.openConnection>> | undefined;
socket.on("close", () => {
  closed = true;
  void conn?.close().catch(() => {});
});

conn = await sql.openConnection();
if (closed) { await conn.close().catch(() => {}); return; }

const actor = sql.as({
  role: "authenticated",
  settings: { "request.jwt.claims": JSON.stringify({ sub: userId }), ...conn.settings },
});

await actor`
  insert into room_presence (room, user_id) values (${room}, ${userId})
  on conflict (connection_id, room) do nothing
`;
if (closed) { await conn.close().catch(() => {}); return; }

// close or re-register if the proxy lapses during a database outage
void conn.ended.then((how) => {
  if (how === "lapsed") socket.close(1011, "presence lapsed");
});
```

- The `kybersql` client opens one proxy lease per instance via `kyber.open_proxy()`, renews it every third of `proxyLapse` (30 s default, set via `postgres(url, { proxyLapse })`), and closes it on `sql.end()`.
- Call `await sql.end()` on `SIGTERM` and `SIGINT` so presence rows vanish immediately on deploy. If an app process dies without closing sockets, its proxy lapses and the sweeper cascades deletes beneath it.
- Referencing `kyber.connections` or `kyber.proxies` requires `REFERENCES (id)` from the database owner (grant only to trusted roles, because referencing foreign keys and triggers run in the session that closes the connection) and a `uuid` column (or a domain over `uuid`). Any other type is refused with SQLSTATE `42804` on `CREATE TABLE`, `ALTER TABLE ADD`, or `ALTER COLUMN TYPE`.
- Put `WITH CHECK (connection_id = kyber.connection_id())` on write policies (`FOR INSERT`, `FOR UPDATE`, `FOR DELETE`) only, never inside a `FOR ALL USING (...)` or `SELECT` policy. Putting `kyber.connection_id()` in a `SELECT` policy injects it into watched queries and fails every watch with `LiveError`.
- Under a role lock-down (`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA kyber FROM PUBLIC`), also run `GRANT EXECUTE ON FUNCTION kyber.connection_id() TO authenticated;` for any `as` role that writes to tables using `kyber.connection_id()` in defaults or RLS policies.
