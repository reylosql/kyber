# Presence, live cursors, and multiplayer drawing

Live cursors with no pub/sub store: each app server keeps one tracked unlogged row holding the newest positions of its visitors, and every server watches all of those rows. [Draw](https://draw.kybersql.com) writes its frames this way ([`server.ts`](https://github.com/reylosql/kyber/blob/main/examples/draw/server.ts)), though one server at a time serves its visitors, and it watches only its own row. For who is online, use a row per connection instead (`references/ephemeral-state.md`, [`examples/presence`](https://github.com/reylosql/kyber/tree/main/examples/presence)).

## Contents

- [Architecture](#architecture)
- [Schema and tracked unlogged table](#schema-and-tracked-unlogged-table)
- [Upstream WebSocket](#upstream-websocket)
- [Client timestamps](#client-timestamps)
- [One frame at a time](#one-frame-at-a-time)
- [Fan-out to browsers](#fan-out-to-browsers)
- [Finished strokes](#finished-strokes)
- [Adaptive smooth playback](#adaptive-smooth-playback)
- [Measurements](#measurements)
- [Scale ceiling and cleanup](#scale-ceiling-and-cleanup)

## Architecture

Each browser sends pointer events over one WebSocket. Every 50 ms the server writes what arrived as one row, its frame, and one live query brings every server's frames to every server, which sends them to its browsers over SSE or WebSockets.

Smooth 60 Hz cursor playback through Postgres relies on:

1. **One upstream WebSocket:** Pointer batches go out about once per frame (16 ms) with HTTP POST fallback while disconnected.
2. **Client-sampled timestamps:** Every sample carries `performance.timeOrigin + e.timeStamp` end to end.
3. **One frame in flight:** A server waits up to a second for the live query to return its last frame before it replaces the row, so a stall delays positions instead of losing them, and none is sent twice.
4. **One query for all servers:** Identical SQL, parameters, role, settings, and `throttle` share one run, and every connected subscriber gets every result of it. A server that filters to its own row, or differs in any of these, has a run of its own, and the wait for a frame no longer covers it.
5. **Adaptive delayed playback:** Viewers follow each peer on a cubic Hermite curve at ±12% max pace adjustment, with active ink tied to the same cursor clock.

Do not keep one row per visitor. It rewrites a row per visitor per tick, and each row has to repeat its last ~300 ms of samples to survive a burst of commits.

## Schema and tracked unlogged table

```sql
CREATE UNLOGGED TABLE IF NOT EXISTS frames (
  server text PRIMARY KEY,   -- a random id per process
  seq int NOT NULL,
  moves jsonb NOT NULL,      -- { "<client>": [[x, y, t], …], … }
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);

SELECT kyber.track('frames');
```

For separate rooms, make the key `(room, server)` in the table and in `on conflict`, watch one query per room, and keep `waiting`, `seq`, and `sentAt` per room.

Preload `kyber` (`shared_preload_libraries = 'kyber'`) so commits touching only tracked unlogged tables return without waiting for disk and match row by row in shared memory.

Postgres cannot read unlogged tables on a standby. If your app uses `watchUrl`, keep `kyber.worker = on` on the primary and open a primary client for `frames`. Behind a proxy advertising `kyber.live = routed`, `kybersql` routes unlogged watches to the primary automatically.

## Upstream WebSocket

Send pointer batches as ordered messages on one persistent WebSocket (about once a frame, `16 ms`) with `fetch` POST (`50 ms`) only while disconnected. Hold the live socket on a mutable container (`out.ws`) so reconnects swap sockets without leaving trailing timers on a closed one:

```ts
// browser: send queued pointer events ~once a frame over one WebSocket
const SOCKET_EVERY_MS = 16;
const POST_FALLBACK_MS = 50;

interface Outbox {
  ws?: WebSocket;
  queue: PointerMsg[];
  last: number;
  sending: boolean;
  timer: number;
}

function flushOutbound(out: Outbox) {
  if (out.sending || out.queue.length === 0 || out.timer) return;
  const open = out.ws?.readyState === WebSocket.OPEN ? out.ws : undefined;
  const wait = out.last + (open ? SOCKET_EVERY_MS : POST_FALLBACK_MS) - Date.now();
  if (wait > 0) {
    out.timer = window.setTimeout(() => {
      out.timer = 0;
      flushOutbound(out);
    }, wait);
    return;
  }

  out.last = Date.now();
  const payload = JSON.stringify({ clientId, sentAt: Date.now(), events: out.queue.splice(0) });
  if (open) {
    open.send(payload);
    return;
  }
  out.sending = true;
  fetch("/api/events", { method: "POST", headers: { "content-type": "application/json" }, body: payload })
    .catch(() => {})
    .finally(() => {
      out.sending = false;
      flushOutbound(out);
    });
}
```

- Reconnect the socket ~1.5 s after `close`, call `flushOutbound(out)` on `open`, and schedule a 15 ms trailing `pointermove` timer so the final resting point always goes out.
- Enforce per-IP connection caps, payload size limits (such as `64 KB`), and token-bucket rate limits on the server before queuing into memory.

Avoid sending one HTTP POST per batch. Measured through Cloudflare's tunnel on production, separate POST requests took 60–230 ms unevenly, capping a page posting one at a time at one batch every ~140 ms and forcing viewers to buffer past the worst spike.

## Client timestamps

Read every coalesced browser sample and stamp it on a monotonic sub-millisecond clock (`performance.timeOrigin + e.timeStamp`, rounded to 0.1 ms):

```ts
function sampled(timeStamp: number): number {
  return Math.round((performance.timeOrigin + timeStamp) * 10) / 10;
}

canvas.addEventListener("pointermove", (e) => {
  for (const s of e.getCoalescedEvents?.() ?? [e]) {
    recordPoint(s.clientX, s.clientY, sampled(s.timeStamp));
  }
});
```

## One frame at a time

Collect samples in memory, write them every 50 ms, and wait for the live query to return each frame before writing the next. While a frame is in flight, the next one keeps collecting, so a write or read that stalls for under a second delays positions and drops none:

```ts
type Sample = [x: number, y: number, t: number];
type Frame = { server: string; seq: number; moves: Record<string, Sample[]> };

const server = crypto.randomUUID();
let waiting = new Map<string, Sample[]>();
let seq = 0;
let sentAt = 0; // 0 once the live query has returned the last frame

export function move(client: string, samples: Sample[]) {
  waiting.set(client, [...(waiting.get(client) ?? []), ...samples]);
}

async function flush() {
  if (Date.now() - sentAt < 1000 || waiting.size === 0) return;
  const moves = Object.fromEntries(waiting);
  waiting = new Map();
  sentAt = Date.now();
  await sql`
    insert into frames (server, seq, moves)
    values (${server}, ${++seq}, ${sql.json(moves)})
    on conflict (server) do update set
      seq = excluded.seq, moves = excluded.moves, at = clock_timestamp()
  `;
}

const frames = await sql<Frame[]>`
  select server, seq, moves from frames order by server
`.watch({ key: (row) => row.server });

async function tick() {
  await flush().catch(console.error);
  setTimeout(tick, 50); // after the write, so two never overlap
}
tick();

for await (const batch of frames.batches()) {
  for (const event of batch.events) {
    if (event.kind === "removed") continue;
    broadcast(JSON.stringify(event.row.moves)); // to every browser on this server
    if (event.row.server === server && event.row.seq === seq) sentAt = 0;
  }
}
```

- **The one-second limit** covers a failed write and a Postgres restart, which empties the table: the next frame goes out anyway. The positions in a replaced or failed frame are lost, and so are those sent while Postgres is down.
- **Resubscribing skips frames.** A server whose subscription starts again gets each row's newest frame only: after a worker restart, a lost lease (60 s without reading), a channel holding over a quarter of `kyber.delivery_memory`, or a repair. `batch.resynced` marks one.
- **`kyber.rerun_max_share`** (10% by default) spaces out a query whose runs are slow: a 5 ms run waits 45 ms. Raise it if frames take longer than a tick to come back.
- **The upsert** puts the row back after a crash or a cleanup deleted it. A plain `UPDATE` would write nothing.
- **Broadcast only what the live query returned**, this server's own frames included, so every viewer sees the same order.
- Wrap the loop in `try`/`catch` and exit on failure, for the supervisor to restart the process.

Python, Go, and Rust versions: https://kybersql.com/docs/recipes/presence. They need autocommit, a second connection for the live query (`kyber.next()` holds the one it waits on), a check that a row's `seq` is new before sending it on, and both connections opened again after a Postgres restart.

## Fan-out to browsers

- **New viewers and reconnects:** Each position goes out once. Keep every visitor's last position from the frames in memory and send those to a browser as it connects.
- **Echo suppression:** Render the local pointer immediately and skip `client === myClientId` in incoming frames.
- **Stale sweep:** Drop peers unheard from for ~5 s, in the browser and in the server's memory, so a closed tab leaves no frozen cursor behind. To stay visible while still, a browser resends its position every 2 s with a fresh `t`.
- **Backpressure:** On a crowded page, send each browser only the cursors in view. Each position goes out once, so what is left out is gone. Disconnect sockets whose write buffer exceeds a fixed limit (such as `64 KB`).

## Finished strokes

Keep drawings in a logged table, written in the statement that writes the frame, so a frame and its strokes are one commit:

```sql
CREATE TABLE IF NOT EXISTS strokes (
  id uuid PRIMARY KEY,       -- crypto.randomUUID() in the app server, as the stroke arrives
  client text NOT NULL,
  points jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);

WITH frame AS (
  INSERT INTO frames (server, seq, moves) VALUES ($1, $2, $3)
  ON CONFLICT (server) DO UPDATE SET
    seq = excluded.seq, moves = excluded.moves, at = clock_timestamp()
)
INSERT INTO strokes (id, client, points)
SELECT id, client, points
FROM jsonb_to_recordset($4) AS s(id uuid, client text, points jsonb)
ON CONFLICT (id) DO NOTHING;
```

Flush when either moves or strokes are waiting, and put a failed write's strokes back for the next frame: their ids stop the retry from saving one twice. Choose the ids in the app server, since one bad id from a browser would fail every frame it is retried in. A server that restarts reads `strokes` in order of `at` for the picture so far. To clear a canvas while servers are drawing, Draw gives its frame row a `generation`: the clear increments it and deletes the strokes in one transaction, and a flush writes only `where generation = <the one it last saw>`.

## Adaptive smooth playback

Playing received positions immediately causes stop-start jumps whenever network batches bunch together. Play each peer slightly behind their sampled clock instead:

1. **Clock offset:** Record `arrived - t` for each sample over a 5 s rolling window (`DELAY_MEMORY_MS = 5000`), where `arrived = performance.timeOrigin + performance.now()`. The minimum value estimates clock skew plus the fastest one-way trip (`offset`).
2. **Adaptive delay:** Record `arrived - before.t`, using `path[n - 2]` when `path[n - 2]?.rest` is set and `path[n - 3]` otherwise so a multi-second pause never inflates `delay`. Set `delay = (max(recentNeeds) - offset) * 2 + 10 ms` (`DELAY_SCALE = 2`, starting at `120 ms` before samples arrive). Covering twice the lateness seen lately cut stopped frames by 18% and acceleration jitter by 12% under 300 ms–1 s uplink stalls on production, adding ~90 ms of lag on clean links where zero frames stop either way.
3. **Bounded pace adjustment:** Inside `requestAnimationFrame((frame) => ...)`, compute `now = performance.timeOrigin + frame` and `target = now - peer.offset - peer.delay`. Snap `peer.s = target` on the first frame or after a hidden tab (`now - peer.at > 250`). Otherwise steer `peer.s` toward `target` by speeding up or slowing down at most 12% (`PACE = 0.12`, ramping within `50 ms`), easing within `40 ms` of the newest sample instead of stopping.
4. **Cubic Hermite curve:** Evaluate the cursor position at `peer.s` using neighbor velocities `(b - p) / (b.t - p.t)` and `(n - a) / (n.t - a.t)`. Insert a synthetic rest sample `16 ms` before movement resumes after a pause `>= 100 ms` so idle cursors stay still.
5. **Synced ink:** Render each peer's active stroke only up to points with `pt.t <= peer.s`, appending `{ x: peer.x, y: peer.y }` as the tip so drawn ink terminates under the cursor.

Core per-frame pace update:

```ts
const PACE = 0.12;
const PACE_OFF_MS = 50;
const EASE_MS = 40;

const now = performance.timeOrigin + frame; // same clock as performance.timeOrigin + e.timeStamp
const target = now - peer.offset - peer.delay;
if (peer.s === undefined || now - peer.at > 250) {
  peer.s = target;
} else {
  const rate = 1 + PACE * Math.max(-1, Math.min(1, (target - peer.s) / PACE_OFF_MS));
  const ease = Math.min(1, Math.max(0, newest - peer.s) / EASE_MS);
  peer.s += (now - peer.at) * rate * ease;
}
peer.at = now;
let i = 0;
while (i + 1 < peer.path.length && peer.path[i + 1]!.t <= peer.s) i++;
const next = peer.path[i + 1];
if (next?.rest) peer.s = Math.max(peer.s, Math.min(target, next.t)); // skip idle rest gap
peer.s = Math.min(peer.s, newest); // never advance past the newest sample
```

## Measurements

1,000 visitors moving at once, sampled at 60 Hz, one app server ([`cursors.ts`](https://github.com/reylosql/kyber/blob/main/kybersql/bench/cursors.ts), Postgres 19.0, M1 Max, median of three runs). No position was lost in any of them:

| One row per | Rows written/s | Live query output | Postgres CPU | Arrival to live query (median) |
| --- | --- | --- | --- | --- |
| Visitor | 19,300 | 6.0 MB/s | 30% of 1 core | 71 ms |
| App server | 20 | 1.3 MB/s | 7% of 1 core | 32 ms |

What a viewer sees with 100 visitors, over an emulated network (30 ms each way, 5 ms of jitter on average, one message in 500 held up another 100 ms):

| Peer cursors | Lag (median) | Distance off true path (mean) | Stopped frames per 6 s |
| --- | --- | --- | --- |
| Glide over 100 ms | 187 ms | 3.1 px | 0.5 |
| Smooth playback, lateness covered once | 226 ms | 0.3 px | 0.1 |
| Smooth playback, lateness covered twice | 387 ms | 0.3 px | 0.1 |

Lateness covered once was enough on that steady network. Cover it twice (`DELAY_SCALE = 2`) where uplinks stall.

## Scale ceiling and cleanup

Browsers run out before Postgres does. At 1,000 visitors, the frames cost Postgres 7% of a core, and sending all of them to every browser would take 1.3 MB/s each, so send only the cursors in view.

Keep a row per entity only when SQL has to query them, as a game does with its players. One transaction per tick holds up to ~10,000 updated rows at 20 Hz ([`ticks.ts`](https://github.com/reylosql/kyber/blob/main/kybersql/bench/ticks.ts)). Past that, keep positions in the room server's memory and flush checkpoints to Postgres.

- **Rows of stopped servers:** Delete frames older than a minute on a timer. A quiet server's next upsert adds its row again.
- **Presence rows:** Bind a row per connection to `kyber.connections` via `sql.openConnection()`, or register `kyber.expiry()` (covered in `references/ephemeral-state.md`).
