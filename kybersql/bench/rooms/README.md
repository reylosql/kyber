# How long does a rename take to reach three rooms?

One Node client watches 1,000 rooms, each with 30 messages. A separate writer changes an author's name.

```sh
# From the repository root, with Node 24 or later and a disposable Postgres with Kyber installed.
cd kybersql
nub install --frozen-lockfile
cd bench/rooms
node --test workload.test.mjs
export KYBER_BENCH_PG=postgres://postgres@127.0.0.1:58742/postgres
node run.mjs kyber 1000 100 | node summary.mjs
```

Use a dedicated test database. Each run creates tables or documents under a random name and removes them on normal exit. Interrupting a run can leave data behind. The fixtures use no access controls.

## Scaling the number of rooms

Keep the raw results to pool the samples rather than averaging percentiles.

```sh
set -e
for rooms in 10 100 1000; do
  for trial in 1 2 3; do
    node run.mjs kyber "$rooms" 100
  done
done > kyber.jsonl
node summary.mjs < kyber.jsonl
```

| Field | Milliseconds to |
| --- | --- |
| `initialMs` | Open the subscriptions and receive every initial result after seeding |
| `fromSend` | See all three rooms change, starting just before the write |
| `fromAck` | See all three rooms change, starting when the writer gets its reply. Negative if delivery wins the race |

Use `fromSend` for comparisons: it includes the cost of a trigger or mutation. All timestamps come from one monotonic clock. The summary uses nearest-rank percentiles. `repeats` counts extra identical snapshots, including during setup.

## What changes

Each author has one message in each of three rooms. Membership stays fixed. Kyber and Neon subscribe to this query once per room, with a different parameter:

```sql
select m.id, a.name, m.body
from message m join author a on m.author = a.id
where m.room = $1 order by m.id
```

The writer renames an author outside all the rooms, then runs five warmups and the requested number of measured renames. It waits for the write reply and the three results, then pauses 20 ms. This measures light traffic, not throughput or many independent connections.

The runner checks the complete ordered rows against the fixture at startup, on every change and at the end. A wrong room, a stale result or a missing delivery fails the run. Callback checks run on the observer's event loop.

## Other backends

Install the benchmark dependencies in this directory. They aren't part of the driver.

```sh
nub install --frozen-lockfile --ignore-scripts
```

| Mode | Setup |
| --- | --- |
| `neon` | [Enable Realtime](https://neon.com/docs/realtime/quickstart) on a disposable project. Set `KYBER_BENCH_PG` to its direct Postgres URL including the database name, and `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET` for that branch. |
| `broadcast` | Set `KYBER_BENCH_PG` to a Supabase database, `SUPABASE_REALTIME_URL` to its WebSocket endpoint before `/websocket` and `SUPABASE_ANON_KEY` to the project's anonymous JWT. Allow public channels and database broadcasts. |
| `changes` | Same as Broadcast, with permission to add the run's author table to the `supabase_realtime` publication and grant `anon` read access. |
| `convex` | Deploy [the functions](convex/rooms.js) to an isolated [local Convex backend](https://github.com/convex/convex-backend/tree/main/self-hosted) and set `CONVEX_BENCH_URL` to its API URL. The functions allow unauthenticated writes. Keep the backend off the public network. |
| `firestore` | Set `FIRESTORE_EMULATOR_HOST` to a local emulator's host and port for correctness checks only. For a real run, unset it and set `FIRESTORE_BENCH_PROJECT` to a dedicated project with application default credentials. Reads, writes and deletes can incur charges. |

Convex reads one room document and its authors in a reactive query. Firestore reads room documents once and watches the author collection. Both use separate clients for reads and writes.

[Supabase Broadcast](https://supabase.com/docs/guides/realtime/subscribing-to-database-changes) sends the updated author through a trigger. Postgres Changes streams the author table. Both wait for replication, fetch all rooms in one query and maintain the join in memory, as Firestore does. Kyber starts its watches serially. Setup times reflect these choices.

> Keep emulator, self-hosted and hosted results separate. Record versions, region, resources, connection paths and trial order with the JSON.
