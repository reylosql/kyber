# Running Kyber in production

Kyber is a preview that runs inside Postgres. This guide covers settings, role access, post-quantum TLS, standbys, memory sizing, monitoring, and crash recovery.

## The settings to know

| Setting | Default | What it bounds | When to change it |
| --- | --- | --- | --- |
| `kyber.rerun_timeout` | 10 s | Maximum time for one rerun. Exceeding it ends that live query with an error naming the setting. | Lower to what your slowest live query needs. Because each database's worker runs one query at a time, one slow query stalls the rest. `0` disables the limit; also configurable [per role](#per-role-limits). |
| `kyber.max_worker_memory` | 1/16 of server RAM | Memory one database's worker may hold (read sets, row hashes, plans, caches). At the cap, a new query from a role holding less memory evicts the largest queries of the role holding the most; otherwise new subscriptions are refused, and growing queries end. | Lower if several databases run live queries, since each worker takes its own sixteenth ([sizing](#sizing-and-memory)). |
| `kyber.max_result_rows`, `kyber.max_result_bytes` | 100,000 rows, 8 MB | Maximum size of a single live query's result. Exceeding either ends the query. | [Page with `LIMIT`](../kybersql/README.md#paging), or raise for larger results. Each rerun buffers its rows' text and sends full results to new subscribers. |
| `kyber.delivery_memory` | 64 MB | Shared memory across the server for results awaiting delivery. Clients falling more than a quarter behind reconnect and resync. | Raise if `evictions` in `kyber.server()` climbs. |
| `kyber.rerun_max_share` | 10% | Share of worker time one live query may consume. At 10%, a 100 ms rerun waits at least 900 ms before running again. Sub-millisecond queries wait only when another query is queued. | Lower to stop a busy query from starving others; raise to keep a query closer to commits. |
| `kyber.delta_path` | on | Enables incremental per-key probing for queries whose rows map 1:1 to a single table ([below](#delivered-states)). | Turn off to force full reruns on every change. |
| `kyber.delta_aggregates` | `maintain` | Controls aggregate updates: `maintain` updates kept group states, `probe` re-reads changed groups via SQL, `off` reruns the whole query. | Set to `probe` or `off` when troubleshooting aggregate results. |
| `kyber.delta_members` | 100,000 rows | Caps how many rows of a table each query remembers, when the table's replica identity leaves out old values the query needs. A maintained aggregate remembers every column it reads, and other queries only their group, partition, join, or sublink columns. Past the cap, an update or delete usually reruns the query. | Raise for queries that read more rows than this of a table that gets updates or deletes, or set `REPLICA IDENTITY FULL` on the table so that nothing needs remembering. |

Most other settings can stay at their defaults (see [the extension's README](../extension/README.md) for warnings, lock timeouts, delta checks, and pass gap). Only a superuser may change Kyber settings. Apply server-wide changes with `ALTER SYSTEM` and reload so running workers pick them up:

```sh
sudo -u postgres psql -c "ALTER SYSTEM SET kyber.rerun_timeout = '5s'" -c "SELECT pg_reload_conf()"
```

```
ALTER SYSTEM
 pg_reload_conf 
----------------
 t
(1 row)
```

A few notes on applying settings:

- **Loading parameters in a session:** `SHOW kyber.rerun_timeout` returns `unrecognized configuration parameter` until the session loads the library (for example, by calling `SELECT kyber.version()`). Before Postgres 17, run `LOAD 'kyber'` before `ALTER SYSTEM SET kyber.…`.
- **Per-database overrides:** Use `ALTER DATABASE … SET`. Changes take effect when that database's worker next starts, and `kyber.max_result_rows` and `kyber.max_result_bytes` in new sessions.

Postgres's own settings matter too:

| Setting | Why |
| --- | --- |
| `wal_level = logical` | Required before Postgres 19. Postgres 19 turns logical WAL on automatically at the first live query. |
| `max_worker_processes`, `max_replication_slots` | Reserve one worker and one slot per database with live queries, on top of existing usage. [Loss windows](#loss-windows) add one server-wide worker; [expiry](#expiry-and-connections) and [coalesced writes](#coalesced-writes) add one server-wide launcher while either is in use, one sweeper per active database (they [take turns](#more-databases-than-sweepers) where there are too few), and up to one `kyber delete` worker per database while a slow row is being deleted. |
| `max_slot_wal_keep_size` | Caps WAL retained by the worker's slot so a lagging worker cannot fill the disk. Past the limit, Postgres drops the slot at the next checkpoint (even during a stuck run) and live queries resubscribe. Because the worker releases its slot between decodes, `pg_replication_slots` shows the slot inactive most of the time, which triggers monitors that alert on inactive slots. On Postgres 16, the worker holds the slot continuously (showing active), so the cap waits for a stuck run to end. |

## Access to live queries

By default, any role that can log in may start live queries. You can restrict access to specific roles and apply per-role limits so one role cannot starve others.

### The default

On install, Postgres grants `EXECUTE` on Kyber's functions to `PUBLIC`, so their ACLs start empty:

```text
=# select p.oid::regprocedure as function, p.proacl from pg_proc p where p.pronamespace = 'kyber'::regnamespace order by 1;
                        function                        | proacl
--------------------------------------------------------+--------
 kyber.version()                                        |
 kyber.subscribe(bigint,text,text[],text[],regrole)     |
 kyber.unsubscribe(bigint)                              |
 kyber.next(bigint,bigint,integer,bigint,pg_lsn,bigint) |
 kyber."position"()                                     |
 kyber.log_standby_snapshot()                           |
 kyber.server()                                         |
(7 rows)
```

### Live queries for some roles only

Revoke `EXECUTE` from `PUBLIC` and grant it only to approved roles in each database that has the extension:

```sql
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA kyber FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA kyber TO app;
```

```text
REVOKE
GRANT
                        function                        |                proacl
--------------------------------------------------------+--------------------------------------
 kyber.version()                                        | {postgres=X/postgres,app=X/postgres}
 kyber.subscribe(bigint,text,text[],text[],regrole)     | {postgres=X/postgres,app=X/postgres}
 kyber.unsubscribe(bigint)                              | {postgres=X/postgres,app=X/postgres}
 kyber.next(bigint,bigint,integer,bigint,pg_lsn,bigint) | {postgres=X/postgres,app=X/postgres}
 kyber."position"()                                     | {postgres=X/postgres,app=X/postgres}
 kyber.log_standby_snapshot()                           | {postgres=X/postgres,app=X/postgres}
 kyber.server()                                         | {postgres=X/postgres,app=X/postgres}
(7 rows)
```

Functions used by `kyber-proxy` also require the `REPLICATION` attribute, so granting `EXECUTE` on schema `kyber` gives `app` no access to a replication slot.

Unapproved roles get standard Postgres permission errors from SQL:

```text
shop=> select * from kyber.subscribe(1, 'select id, total from orders order by id');
ERROR:  permission denied for function subscribe
shop=> select kyber.server();
ERROR:  permission denied for function server
```

In `kybersql`, `.watch()` rejects with the exact `GRANT` needed while ordinary queries keep working:

```text
LiveError: This client's role may not use live queries: permission denied for kyber.subscribe(), which this database's administrator has revoked. GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA kyber TO reporting allows it.
```

How the grant behaves:

- **Checked on the calling role.** The role calling `kyber.subscribe` must hold the grant (directly or by inheritance). With `sql.as({ role })`, that is the client's login role — the impersonated role needs no grant, and a role that can only `SET ROLE` without inheriting is refused.
- **Revocation ends active queries.** Revoking `EXECUTE` (or an inherited role membership) terminates that role's live queries on the worker's next pass, including subscriptions started in transactions still open at the revoke, leaving other roles untouched:

  ```text
  LiveError: permission denied for function subscribe: role "app" may no longer start live queries, so the ones it started end. GRANT EXECUTE ON FUNCTION kyber.subscribe TO app allows it again
  ```

- **Grant the full schema.** The driver also calls `kyber.next` (to read results) and `kyber.position` (for `sync()`). Without `kyber.unsubscribe`, `kyber.server`, or `kyber.log_standby_snapshot`, queries still run, though the last two help a standby's first worker start on a quiet primary.

### Dumps, updates and reinstalls

| What happens | The lock-down |
| --- | --- |
| `pg_dump`, then `pg_restore` into another database | Kept: the dump carries the `REVOKE` and `GRANT` statements. |
| `ALTER EXTENSION kyber UPDATE` | Kept, as long as the update script replaces functions in place. |
| `DROP EXTENSION kyber`, then `CREATE EXTENSION kyber` | Lost: functions default back to `PUBLIC`, so re-apply the lock-down in the same migration. |

### Per-role limits

Because one worker reruns a database's live queries sequentially, a single slow query holds back every other live query in that database. A superuser can cap a role's reruns:

```sql
ALTER ROLE app SET kyber.rerun_timeout = '5s';     -- a rerun past it ends that live query, saying so
ALTER ROLE app SET kyber.rerun_max_share = 5;      -- each of its queries takes at most 5 % of the worker's time
```

```text
ALTER ROLE
ALTER ROLE
 setrole | setdatabase |                    setconfig
---------+-------------+--------------------------------------------------
 app     |           0 | {kyber.rerun_timeout=5s,kyber.rerun_max_share=5}
(1 row)
```

- **Whose settings apply:** both the role calling `kyber.subscribe` (read at subscribe time) and the role running the query via `sql.as({ role })`. `ALTER ROLE … IN DATABASE` works as usual.
- **Tightest value wins.** A query obeys the strictest setting across the server, database, and both roles; looser role overrides are ignored.
- **Roles cannot raise their own limits.** Only a superuser may set either parameter in a session or via `as.settings`:

  ```text
  shop=> set kyber.rerun_timeout = 0;
  ERROR:  permission denied to set parameter "kyber.rerun_timeout"
  ```

  If Kyber is not preloaded, `SET` succeeds as a placeholder until the library loads, at which point Postgres logs `WARNING:  permission denied to set parameter "kyber.rerun_timeout"` and keeps the role's value.

- **`statement_timeout` is not a ceiling.** It also applies to reruns, but a subscriber can reset it to `0` inside its session.
- **Share is per query.** `kyber.rerun_max_share` bounds each individual query, not the role's combined queries.

A rerun that exceeds its timeout terminates that live query:

```text
LiveError: The live query ran past kyber.rerun_timeout (300 ms)
```

Measured on Postgres 18.6: one role's live query counting 200 million rows alongside another role's live query on a one-row table (write-to-delivery latency for the second role while the count ran, across 3–4 runs per setup):

| Setup | While the count ran |
| --- | --- |
| `kyber.rerun_timeout = 0` | 26,416 to 37,481 ms |
| Lock-down, counting role not granted | 2 to 12 ms; the count is refused |
| `kyber.rerun_timeout = '200ms'` for the counting role | 3 to 17 ms; the count ended at 200 ms, before the write |

With a timeout in place, a role can stall the worker for at most its timeout before its query is terminated.

## Post-quantum TLS

Traffic recorded today could be decrypted once a quantum computer breaks classical key exchange. Because Kyber runs over your client's regular Postgres connections, enabling ML-KEM TLS covers all live-query traffic too.

### The server

Postgres 18 and later support ML-KEM when built against OpenSSL 3.5+ and configured in `ssl_groups`:

```sh
sudo -u postgres psql -c "ALTER SYSTEM SET ssl_groups = 'X25519MLKEM768:X25519:prime256v1'" -c "SELECT pg_reload_conf()"
```

The hybrid `X25519MLKEM768` pairs ML-KEM with X25519, so connections are never weaker than X25519 alone, and older clients fall back to X25519. Postgres's default is `X25519:prime256v1`; Postgres 14–17 accept only one curve via `ssl_ecdh_curve` and cannot offer ML-KEM. The `kyber-postgres` image enables it from Postgres 18 onward.

Verify the negotiated group with OpenSSL 3.5+:

```sh
openssl s_client -starttls postgres -connect db.example.com:5432 -brief < /dev/null 2>&1 | grep group
```

```
Negotiated TLS1.3 group: X25519MLKEM768
```

### The client

On Node 22.20+, 24.5+, or newer (which ship OpenSSL 3.5), `kybersql` offers ML-KEM automatically over TLS. To reject servers that do not negotiate it:

```ts
const sql = postgres(url, { ssl: { ecdhCurve: "X25519MLKEM768" } });
```

Passing an `ssl` object also verifies the server certificate against Node's CAs (or your custom `ca`), and applies to live-query connections too. Connecting to a server without ML-KEM fails with a TLS `handshake failure` alert.

### The certificate

An ML-DSA certificate prevents a quantum computer from impersonating the server, and `kybersql` verifies it normally. Because SCRAM channel binding hashes the certificate using its signature hash — and ML-DSA has none — `kybersql` skips channel binding under the default `channel_binding=prefer` and refuses under `require`. Through Postgres 19, `psql` and other libpq clients fail unless given `channel_binding=disable` (`could not find digest for NID UNDEF`).

## Delivered states

Every state a live query delivers is produced by Postgres in one of three ways:

- **A full run.** The worker reruns the entire statement under the subscriber's role and settings and delivers Postgres's exact output.
- **A delta probe.** For statements whose rows map 1:1 to a single table's rows, the worker runs the statement only for the keys a commit changed and merges the returned rows into the previous state. Unchanged rows carry over.
- **A group update (aggregates).** For aggregate queries over one table or several, only the groups a commit's rows left or joined update. The worker maintains `count`, `sum`, `avg`, `min`, and `max` using Postgres's own aggregate functions and re-reads a group's rows when an inverse is unavailable. Other aggregates probe one group at a time ([the design](design.md#the-delta-path)).

Delta-maintained states are continuously verified against full runs. A modified query is checked once `kyber.delta_check_seconds` (60 s) elapses; queries under 50 ms are also checked in idle worker time (`kyber.delta_scrub_share`), often within milliseconds on a quiet server. Until checked, clients see the delta-built state. Any mismatch logs a `WARNING` naming the statement, increments the `kyber.server()` counter, repairs clients with a full run, and disables the delta path for that statement until restart.

## Loss windows

A table can trade bounded durability for faster commits ([the rules](../extension/README.md#loss-windows)). Transactions writing only loss-window tables commit without waiting for disk flush:

```sql
SELECT kyber.loss_window('cursors', '50 ms');
```

- **Crash loss:** at most one window of commits, and only for transactions that wrote nothing else. Postgres's WAL writer flushes on its own within `3 × wal_writer_delay` (600 ms by default), so larger windows have no effect.
- **Live query visibility:** live queries see a commit only after it flushes (within its window). Every delivered state is already durable.
- **Requirements:** Kyber preloaded, plus one `max_worker_processes` slot for the flusher starting at the first loss-window commit.
- **Failover:** commits do not wait for synchronous standbys either, so a failover can also lose up to one window.

## Coalesced writes

Tables updated many times per second by key (cursors, presence) can buffer writes for their loss window and flush only the newest row per key ([the rules](../extension/README.md#coalesced-writes)):

```sql
SELECT kyber.loss_window('cursors', '50 ms', coalesced => true);
```

- **Savings:** one row version per key per window; each table owner's writes land in commits of their own (splitting past 0.4 s, including large single transactions), and live queries see each commit's rows as one change.
- **Crash loss:** buffered writes (at most one window while the sweeper keeps up). Clean shutdown flushes pending writes for up to 20 seconds while making progress; writes whose rows stay locked or whose triggers still fail are lost.
- **Requirements:** Kyber preloaded, one `max_worker_processes` slot for the database's sweeper, and shared memory up to `kyber.coalesce_memory` (64 MB server-wide across up to 8,192 pending transactions; one role in one database may hold up to three quarters of either limit, or half while another role waits, and a single transaction is capped at the same memory).
- **Writers:** A write replaces an earlier buffered write to the same key only when sent by the same role under the same settings. Writes under different roles or settings do not coalesce, though they still land in order.
- **Writer visibility:** writes immediately return `INSERT 0 1` and become readable once the sweeper commits them. Writes blocked by locks retry about every 0.1 s, and slow triggers (over 1 second), serialization failures, or deadlocks retry from 0.1 s up to 1 minute, without blocking other keys; writes refused by a policy, constraint, or trigger error are dropped, counted, and logged (foreign-key refusals retry four times over ~1.5 s first).

## Expiry and connections

Rows can automatically expire at a timestamp column, and per-client rows can disappear when their client disconnects ([the rules](../extension/README.md#expiry-and-connections)):

```sql
SELECT kyber.expiry('sessions', 'expires_at');
```

- **Rows already expired:** the call is refused if any row is already past that time. Check that you named the right column, since `created_at` would empty the table. Then pass `delete_expired => true`, or delete the rows `<= now()` yourself in the same transaction as the call, so that none expires in between. Running the call again on a table that already expires by that column always works.
- **Timing:** expired rows delete within `kyber.sweep_interval` (100 ms) while the sweeper keeps up. After a server starts or is promoted, each database's sweeper starts 1 second later, and rows that expire before then wait for it. A commit there that calls `kyber.expiry()`, opens or renews a proxy, or queues a coalesced write starts it at once. Connection-owned rows delete within the proxy lapse plus one sweep after the process dies.
- **Requirements:** Kyber preloaded, one server-wide launcher worker, one sweeper per active database, and up to one `kyber delete` worker per database while a slow row is being deleted (all counted against `max_worker_processes`). If no worker slot is free, Postgres logs a message and rows wait. A sweeper exits when its database has no expiring or coalesced table and no open proxy, and the launcher when no sweeper runs. The next commit that needs them starts them.
- **Cost:** one indexed `DELETE` transaction per table per sweep. Live queries observe each delete as an ordinary commit.
- **Locks, blockers, and time limits:** locked tables skip immediately until the next sweep, locked rows are skipped while others delete, and the sweeper yields on deadlocks. Each row delete (cascades and triggers included) gets 1 second, and tables owned by one role share 0.4 s per sweep (owners using all of it run last for 30 s). A row whose own delete exceeds 1 second moves to a dedicated `kyber delete` worker (1 minute first try, 10 minutes after; failed tries wait 10× their runtime, up to 1 hour) while other rows continue; this is how large lapsed proxies delete. Rows blocked by foreign keys or raising triggers stay and retry, logging at most once a minute per table; `DROP DATABASE` stops the sweeper first.
- **Database defaults:** expiry and coalesced writes go on in a database with `ALTER DATABASE … SET default_transaction_read_only = on`, which only clients follow. They run at the database's `default_transaction_isolation`; under `serializable`, rows that clients keep updating as they expire can go seconds late.
- **Standbys:** configure expiry on the primary; deletes replicate normally.

### More databases than sweepers

Sweepers run in up to `kyber.max_databases` databases at once (32 by default), or as many as `max_worker_processes` leaves. Where more databases have expiry, proxies, or coalesced writes, they take turns:

```
LOG:  kyber's sweepers take turns: 10 databases have expiry, proxies or coalesced writes, and there are places for 2
DETAIL:  Each waits about 0.8 s for its next turn, and the rows whose time has passed there with it.
```

- **Delay:** each database waits about 0.1 s for every database that waits with it, so expired rows and coalesced writes land that much later. 40 databases on 32 places wait under a second; 200 wait about 17 s.
- **Shutdown:** a clean shutdown writes the coalesced writes of the databases that have a sweeper then. Those of a database waiting for its turn are lost, as in a crash.
- **To give each its own:** raise `kyber.max_databases`, and `max_worker_processes` with it, and restart.

## Unlogged tables

Rows that do not need to survive a crash (such as presence) can live in unlogged tables and still power live queries ([the rules](../extension/README.md#unlogged-tables)). They write no row WAL, and when Kyber is preloaded, transactions touching only tracked unlogged tables commit without waiting for disk flush:

```sql
CREATE UNLOGGED TABLE presence (user_id int PRIMARY KEY, room int NOT NULL);
SELECT kyber.track('presence');
```

- **Crash recovery:** Postgres truncates unlogged tables on crash recovery; clients resubscribe and see the empty table.
- **WAL overhead:** 136 bytes for a single-row upsert (commit + table marker) versus 190 bytes on a logged table (Postgres 18).
- **Worker cost:** normal matching plus flushing each commit's WAL (since writers didn't wait). At 1,000 single-row commits/s on Postgres 18, that took 86–104 µs/row versus 71–76 µs logged; 1,000-row ticks took 3.7–4.0 µs/row either way.
- **Requirements:** preloading for row-level matching and flushless commits, plus shared memory up to `kyber.tracked_memory` (64 MB server-wide). Without preloading — or past the memory cap — writes wake every live query on the table and commits wait for WAL flush.
- **Signing key:** the first write creates `kyber_track.key` in the data directory to sign each transaction's marker message.
- **Standbys:** Postgres cannot read unlogged tables during recovery, so live queries over tracked unlogged tables run only on the primary.

## On a standby

From Postgres 16 onward, live queries can run on a physical standby instead of the primary. The worker, slot, and memory move off the primary, and a worker crash only restarts the standby.

1. Install Kyber's extension files on both servers and run `CREATE EXTENSION kyber` on the primary (its catalogs replicate).
2. On the primary, set `wal_level = logical` and `kyber.worker = off` to keep live queries off it.
3. On the standby, set `wal_level = logical` and `hot_standby_feedback = on`, streaming from a physical slot on the primary. Set these directly on the standby (`ALTER SYSTEM` on the primary does not replicate).
4. Point the driver's live queries at the standby; all other queries stay on the primary:

```ts
const sql = postgres(primaryUrl, { watchUrl: standbyUrl });
```

A new live query waits for the standby to replay everything committed on the primary when `.watch()` was called, so recent writes and `CREATE TABLE` statements are visible immediately. Both `sync()` and `awaitTxId()` anchor to the primary's position and wait for standby replay (unless a delivery or [proof](design.md#catching-up) already confirmed the commit). Families and the delta path work identically on a standby.

Operational notes for standbys:

- **Recovery conflicts:** conflicts past `max_standby_streaming_delay` cancel only the worker's transaction, not the worker itself; queries rerun automatically.
- **Vacuum:** `hot_standby_feedback` lets a slow rerun hold back vacuum on the primary. Check the primary's `pg_replication_slots` for `xmin` and `catalog_xmin`, held until the worker exits (one minute after the last subscription ends).
- **Disk:** set `max_slot_wal_keep_size` on the standby to cap WAL retained by the worker's slot.
- **Restarts and promotion:** a standby restart, promotion, or lost slot causes live queries to resubscribe cleanly.
- **Stalled replay:** new live queries time out after 10 seconds if standby replay cannot catch up (including when `recovery_min_apply_delay` exceeds 10 s), reporting how far replay reached.
- **Latency:** colocated on the primary's machine, median delivery stays under 1 ms versus under 0.3 ms on the primary ([measured](design.md#on-a-standby)). Across hosts, add replication lag.

See [the design](design.md#on-a-standby) for full details.

## Sizing and memory

Each database with live queries runs one single-core worker. Per-query worker memory scales with result size (measured on Postgres 18.7 with ~100-byte rows):

| Rows in each result | Per live query, delta path off | On it, after a change | Live queries in 64 MB, off, on |
| --- | --- | --- | --- |
| 1 | 4.7 KB | 7.0 KB | 14,000, 9,400 |
| 20 | 6.1 KB | 9.9 KB | 10,700, 6,600 |
| 100 | 11.3 KB | 17.7 KB | 5,800, 3,700 |
| 10,000 | 200 KB | 610 KB | 327, 107 |

How memory adds up in practice:

- **Shared queries and RLS:** subscriptions with identical SQL, parameters, role, and settings share one query in the worker (1,000 clients = 1 query). Separate queries reading the same rows (such as per-user RLS queries) share the worker's row-key index: 24 queries over the same 10,000 rows use 223 KB each.
- **Resident overhead and in-flight runs:** actual worker RSS is roughly `1.5×` what `kyber.max_worker_memory` accounts for, before counting shared buffers. One active rerun sits outside the budget, holding its rows' text (up to `kyber.max_result_bytes`) and output bodies (up to ~4× that).
- **Default budget:** `kyber.max_worker_memory` defaults to 1/16 of host, container, or systemd RAM (minimum 16 MB; 256 MB on a 4 GB machine), checked at worker start and reload and shown as `max_memory` in `kyber.server()`. Because the limit is per database, three active databases can use 3× as much. See [the design](design.md#what-the-worker-holds) for details on automatic worker recycling.
- **Coarse scans:** any write to a table can reach a query with a whole-table dependency, though the delta path can still update it without a full rerun. Common causes are queries with no [condition Kyber can check](design.md#conditions-beside-an-index) or, on logical decoding, unbounded ordered index scans whose `LIMIT` did not fill; watch `coarse` and `coarse_queries` in `kyber.server()` to spot them.

## `kyber.server()`

The `kyber.server()` function returns the current database worker's state as JSON for any role with `EXECUTE` (everyone until [locked down](#live-queries-for-some-roles-only)). Most counts require `pg_read_all_stats` privileges; other roles receive JSON without them (showing only worker status, slot wait, `coarse`, `off_path`, and `pg_stat_activity`-redacted statement lists), so dashboards show blank metrics without an error. Sample output from the quickstart database after one live query and one update:

```sh
sudo -u postgres psql -Atc "SELECT jsonb_pretty(kyber.server()::jsonb)"
```

```json
{
    "gear": 1,
    "epoch": 850767036089345,
    "folds": 0,
    "plans": 1,
    "turns": 3,
    "checks": 1,
    "coarse": 0,
    "deltas": 1,
    "memory": 2603072,
    "probes": 1,
    "reruns": 1,
    "run_ms": 1.503,
    "scrubs": 1,
    "worker": 44724,
    "batches": 3,
    "enabled": true,
    "queries": 1,
    "standby": false,
    "decoding": 32640,
    "families": 0,
    "off_path": 0,
    "probe_ms": 0.113,
    "recycles": 0,
    "conflicts": 0,
    "evictions": 0,
    "gap_waits": 0,
    "preloaded": false,
    "processed": "0/1871E78",
    "core_hooks": false,
    "maintained": 0,
    "max_memory": 4294967296,
    "delta_rests": 0,
    "pass_gap_ms": 0,
    "run_wait_ms": 7.494,
    "whole_folds": 0,
    "delta_breaks": 0,
    "delta_checks": 1,
    "last_recycle": null,
    "member_seeds": 0,
    "replay_waits": 0,
    "delta_queries": 1,
    "delta_returns": 0,
    "family_probes": 0,
    "parallel_runs": 0,
    "probe_wait_ms": 1.016,
    "replay_misses": 0,
    "request_bytes": 0,
    "reruns_of_all": {
        "roles": 0,
        "missed": 0,
        "schema": 0,
        "settings": 0
    },
    "subscriptions": 1,
    "coarse_queries": [
    ],
    "family_queries": 0,
    "classifications": 2,
    "delta_mismatches": 0,
    "delta_rest_holds": 0,
    "undelivered_bytes": 0,
    "delta_revalidations": 0,
    "off_path_statements": [
    ],
    "family_probe_queries": 0
}
```

Upgrading monitoring from v0.2.x? Grant `pg_read_all_stats` to dashboard roles so counters stay populated (see the [v0.3.0 release notes](https://github.com/reylosql/kyber/releases/tag/v0.3.0)). From v0.1.x, also remove `kyber.delta_probation` from server settings and `probation_passes` / `probation_failures` from dashboards.

Key fields to monitor:

| Field | What it says |
| --- | --- |
| `worker`, `waiting` | Worker PID (`0` when stopped) and what it waits on while creating its slot (such as open transactions). |
| `queries`, `subscriptions` | Distinct live queries running in the worker and total subscriptions sharing them. |
| `reruns_of_all` | Times every live query was rerun at once, by cause: `settings` (a reload, or `ALTER DATABASE … SET`), `roles` (any role or membership changed on the server), `schema` (DDL such as a type or an operator), and `missed` (Postgres dropped change notices the worker had yet to read). |
| `memory`, `max_memory` | Current worker memory vs. `kyber.max_worker_memory`, in bytes. |
| `coarse`, `coarse_queries` | Count and commonest statements of queries whose last run holds a whole-table dependency (such as no checkable condition, or an unfilled unbounded ordered `LIMIT` on logical decoding). |
| `undelivered_bytes`, `evictions` | Shared-memory backlog awaiting reads, and clients evicted for falling behind. |
| `delta_mismatches`, `off_path` | Delta results that differed from a full run, and statements removed from the delta path. Both should stay `0`. |
| `recycles`, `last_recycle` | How often and when the worker restarted itself to reclaim permanent Postgres cache memory. |
| `parallel_runs` | Full runs that launched parallel workers ([runs in parallel](design.md#runs-in-parallel)), sharing `max_parallel_workers` and `max_worker_processes` with normal clients. |
| `batches`, `turns` | Batches processed and transactions used (one per batch on a primary; extra turns on a standby after runs calling user-defined functions). |
| `conflicts`, `replay_waits`, `replay_misses` | On a standby: recovery-cancelled transactions, turns that waited for WAL replay, and timeouts that fell back to full runs. |
| `loss_windows` | Preloaded: flushless `commits`, flusher `flushes`, and flusher PID (`flusher`, or `null` when idle). |
| `expiry` | Preloaded: database sweeper PID (`sweeper`, or `null` with no work or [between turns](#more-databases-than-sweepers)) and rows it has deleted since it started (`swept`). |
| `coalesced` | Preloaded: server-wide buffered bytes (`waiting`) and writes `written` or `dropped` since start. |
| `tracked` | Preloaded: server-wide unlogged bytes `waiting`, plus transactions matched row-by-row (`queued`) vs. waking whole tables (`whole`). |

See [the extension's README](../extension/README.md) for every field. You can inspect the worker's active statement in `pg_stat_activity` (`backend_type = 'kyber worker'`), and cancel a stuck rerun with `pg_cancel_backend(pid)`.

## Upgrading and uninstalling

The worker's logical replication slot is temporary, so a stopped server holds none.

- **Upgrading Kyber:** install the new files, restart Postgres so the worker and every session load the same build, and run `ALTER EXTENSION kyber UPDATE`. Updating from v0.2.x refuses while any existing foreign key on `kyber.connections` or `kyber.proxies` uses a column that is not `uuid` (or a domain over `uuid`), naming each key, table, column, and type in a `WARNING` — drop the key or change its column to `uuid`, then update again. It still warns (without refusing) for any existing foreign key whose table owner lacks `REFERENCES (id)` (those keys keep working: drop them, or grant the owner `REFERENCES (id)` if you trust that role).
- **Major Postgres upgrades (`pg_upgrade`):** install Kyber for the new Postgres version and run `pg_upgrade` as usual — no slot gets in the way.
- **Uninstalling:** run `DROP EXTENSION kyber` in each database, remove `kyber` from `shared_preload_libraries` if present, and lower `wal_level` if nothing else needs it.

Without preloading, `DROP DATABASE` fails while a worker is running; adding `WITH (FORCE)` ends the worker unless it is decoding, except on Postgres 16 where the worker holds its slot continuously and `WITH (FORCE)` is always refused. Disallow connections first to stop the worker reliably, then drop:

```sh
sudo -u postgres psql -c "ALTER DATABASE waitdemo ALLOW_CONNECTIONS false"
sudo -u postgres psql -c "DROP DATABASE waitdemo"
```

```
ALTER DATABASE
DROP DATABASE
```

With `shared_preload_libraries = 'kyber'` enabled, `DROP DATABASE` works immediately; [the extension's README](../extension/README.md#preloading) lists every preloading difference.

## Worker crashes

Because the worker runs inside Postgres, an abnormal exit (a crash or OOM kill) is treated by Postgres as potential shared-memory corruption: Postgres terminates every session and runs crash recovery, just like any other extension crash. After killing the worker with `SIGKILL` on Postgres 18, the server log read:

```
LOG:  background worker "kyber worker" (PID 69) was terminated by signal 9: Killed
LOG:  all server processes terminated; reinitializing
LOG:  database system was not properly shut down; automatic recovery in progress
```

Unrelated sessions saw `the database system is in recovery mode`. The live query reconnected automatically, resubscribed, and caught up 1.2 s later with a full resync.

To isolate your primary from worker crashes, run live queries [on a standby](#on-a-standby). Keep `kyber.max_worker_memory` bounded so the worker stays clear of the OOM killer. Functions that catch their timeout still end at `kyber.rerun_timeout` while the worker keeps running; only code that never checks for cancellation (such as a long loop in C or PL/Perl) makes the worker exit cleanly, clients resubscribe, and the next worker refuse that query.
