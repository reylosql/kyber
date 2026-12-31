// Live cursors through Postgres, as the presence recipe (site/content/docs/recipes-presence.mdx)
// builds them. Visitors move along known paths, sampled at 60 Hz. Their positions cross an emulated
// network to a server here, a real Postgres, and an emulated network again to one viewer, whose
// screen is worked out at 60 frames a second. Two runs, on two ways to keep the positions:
//
//   visitor  one row per visitor, rewritten with the last 300 ms of its samples, as the recipe once did
//   server   one row per server, replaced only once the live query has returned it
//
// Each run's positions are drawn by `glide`, to each new position over 100 ms, and by `playback`, the
// recipe's, covering once and twice the lateness positions lately had.
//
// KYBER_BENCH_PG names a database with kyber created. KYBER_BENCH_VISITORS (100), KYBER_BENCH_SECONDS a
// run (20), and KYBER_BENCH_FLUSH_MS between the server's writes (50) set the load. Prints what each run
// cost Postgres, how many samples never came back, and what the viewer saw: how far behind the hand it
// was, how far off the hand's path, and how often it stopped while the hand moved.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { postgres } from "../src/compat.ts";

const url = process.env.KYBER_BENCH_PG ?? "postgres://postgres@127.0.0.1:56410/postgres";
const visitors = Number(process.env.KYBER_BENCH_VISITORS ?? 100);
const seconds = Number(process.env.KYBER_BENCH_SECONDS ?? 20);
const flushMs = Number(process.env.KYBER_BENCH_FLUSH_MS ?? 50);
const TRAIL_MS = 300;
const FRAME_MS = 1000 / 60;
/** The viewer's first seconds, while its delay settles, aren't scored. */
const SETTLE_MS = 5000;

type Sample = [x: number, y: number, t: number];
type Arrival = { at: number; samples: Sample[] };

const sql = postgres(url, { max: 4, onnotice: () => {} });
const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** mulberry32: every run gets the same hands and the same network. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** One direction of a connection: 30 ms, 5 ms of jitter on average, and one message in 500 held up another 100 ms, all in order. */
function link(rand: () => number) {
  let last = 0;
  return (sent: number) => (last = Math.max(last, sent + 30 - 5 * Math.log(1 - rand()) + (rand() < 0.002 ? 100 : 0)));
}

/** A hand's path, a few hundred pixels a second along curves. */
function hand(rand: () => number) {
  const wave = (f: number, a: number) => ({ f: ((f * (0.7 + 0.6 * rand())) / 1000) * 2 * Math.PI, a, p: rand() * 7 });
  const [xs, ys] = [0, 1].map(() => [wave(0.23, 250), wave(0.6, 90), wave(1.3, 25)]) as [ReturnType<typeof wave>[], ReturnType<typeof wave>[]];
  const at = (waves: ReturnType<typeof wave>[], t: number) => waves.reduce((sum, w) => sum + w.a * Math.sin(w.f * t + w.p), 500);
  return (t: number): [number, number] => [at(xs, t), at(ys, t)];
}

/** CPU seconds used so far by every process of the server: from /proc/<pid>/schedstat on Linux, where ps counts whole seconds, and from ps elsewhere. */
async function serverCpu(): Promise<number> {
  const [backend] = await sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
  const postmaster = execFileSync("ps", ["-o", "ppid=", "-p", String(backend!.pid)]).toString().trim();
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time="]).toString().trim().split("\n");
  let total = 0;
  for (const row of rows) {
    const [pid, ppid, time] = row.trim().split(/\s+/) as [string, string, string];
    if (ppid !== postmaster) continue;
    const stat = `/proc/${pid}/schedstat`;
    if (existsSync(stat)) total += Number(readFileSync(stat, "utf8").split(" ")[0]) / 1e9;
    else total += time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  }
  return total;
}

/** What a server does with positions: takes them in, and calls back with those its live query returned. */
interface Store {
  table: string;
  move(client: string, samples: Sample[]): void;
  flush(): Promise<void>;
  /** Bytes of JSON the live query returned. */
  bytes: number;
  close(): Promise<void>;
}

async function perServer(returned: (client: string, samples: Sample[]) => void): Promise<Store> {
  await sql`drop table if exists cursor_frames`;
  await sql`create unlogged table cursor_frames (server uuid primary key, seq int not null, moves jsonb not null, at timestamptz not null default clock_timestamp())`;
  await sql`select kyber.track('cursor_frames')`;
  const server = crypto.randomUUID();
  let waiting = new Map<string, Sample[]>();
  let seq = 0;
  let sentAt = -Infinity;
  type Row = { server: string; seq: number; moves: [string, Sample[]][] };
  const onRow = ({ row }: { row: Row }) => {
    store.bytes += JSON.stringify(row).length;
    for (const [client, samples] of row.moves) returned(client, samples);
    if (row.seq === seq) sentAt = -Infinity;
  };
  const live = await sql<Row[]>`
    select server, seq, moves from cursor_frames order by server
  `.watch({ key: (r) => r.server, onAdded: onRow, onChanged: onRow });
  const store: Store = {
    table: "cursor_frames",
    bytes: 0,
    move(client, samples) {
      const queued = waiting.get(client);
      if (queued) queued.push(...samples);
      else waiting.set(client, samples);
    },
    async flush() {
      if (now() - sentAt < 1000 || waiting.size === 0) return;
      const moves = [...waiting];
      waiting = new Map();
      sentAt = now();
      await sql`
        insert into cursor_frames (server, seq, moves) values (${server}, ${++seq}, ${sql.json(moves)})
        on conflict (server) do update set seq = excluded.seq, moves = excluded.moves, at = clock_timestamp()
      `;
    },
    close: () => live.close(),
  };
  return store;
}

async function perVisitor(returned: (client: string, samples: Sample[]) => void): Promise<Store> {
  await sql`drop table if exists cursor_rows`;
  await sql`create unlogged table cursor_rows (client text primary key, x int not null, y int not null, t float8, trail jsonb, at timestamptz not null default clock_timestamp())`;
  await sql`select kyber.track('cursor_rows')`;
  const trails = new Map<string, Sample[]>();
  const relayed = new Map<string, number>();
  let dirty = new Set<string>();
  let flushing = false;
  type Row = { client: string; x: number; y: number; t: number; trail: Sample[] };
  const onRow = ({ row }: { row: Row }) => {
    store.bytes += JSON.stringify(row).length;
    const after = relayed.get(row.client) ?? -Infinity;
    const fresh = row.trail.filter(([, , t]) => t > after);
    if (fresh.length === 0) return;
    relayed.set(row.client, fresh.at(-1)![2]);
    returned(row.client, fresh);
  };
  const live = await sql<Row[]>`
    select client, x, y, t, trail from cursor_rows order by client
  `.watch({ key: (r) => r.client, onAdded: onRow, onChanged: onRow });
  const store: Store = {
    table: "cursor_rows",
    bytes: 0,
    move(client, samples) {
      const trail = (trails.get(client) ?? []).concat(samples);
      const newest = trail.at(-1)![2];
      trails.set(client, trail.filter(([, , t]) => t > newest - TRAIL_MS));
      dirty.add(client);
    },
    async flush() {
      if (flushing || dirty.size === 0) return;
      const rows = [...dirty].map((client) => {
        const trail = trails.get(client)!;
        const [x, y, t] = trail.at(-1)!;
        return { client, x, y, t, trail };
      });
      dirty = new Set();
      flushing = true;
      try {
        await sql`
          insert into cursor_rows (client, x, y, t, trail)
          select client, x, y, t, trail from jsonb_to_recordset(${sql.json(rows)}) as c(client text, x int, y int, t float8, trail jsonb)
          on conflict (client) do update set x = excluded.x, y = excluded.y, t = excluded.t, trail = excluded.trail, at = clock_timestamp()
        `;
      } finally {
        flushing = false;
      }
    },
    close: () => live.close(),
  };
  return store;
}

/** Glides from wherever the cursor is to each position over 100 ms, as a CSS transition does. */
function glide(arrivals: Arrival[], frames: number[]): [number, number][] {
  let from: [number, number] | undefined;
  let to: [number, number] = [0, 0];
  let began = 0;
  let next = 0;
  const at = (t: number): [number, number] => {
    const u = Math.min(1, (t - began) / 100);
    return [from![0] + (to[0] - from![0]) * u, from![1] + (to[1] - from![1]) * u];
  };
  return frames.map((frame) => {
    for (; next < arrivals.length && arrivals[next]!.at <= frame; next++) {
      const { at: arrived, samples } = arrivals[next]!;
      const [x, y] = samples.at(-1)!;
      from = from ? at(arrived) : [x, y];
      to = [x, y];
      began = arrived;
    }
    return from ? at(frame) : [NaN, NaN];
  });
}

/**
 * Plays every position on its sender's clock, a little behind, as `examples/draw/src/canvas.ts` does: behind by
 * `cover` times the lateness positions lately had, plus 10 ms.
 */
const playback = (cover: number) => (arrivals: Arrival[], frames: number[]): [number, number][] => {
  const path: { x: number; y: number; t: number }[] = [];
  let trips: [number, number][] = [];
  let needs: [number, number][] = [];
  let offset = 0;
  let delay = 120;
  let s: number | undefined;
  let last = 0;
  let next = 0;
  return frames.map((frame) => {
    for (; next < arrivals.length && arrivals[next]!.at <= frame; next++) {
      const { at: arrived, samples } = arrivals[next]!;
      for (const [x, y, t] of samples) {
        path.push({ x, y, t });
        trips.push([arrived, arrived - t]);
        const before = path[path.length - 3];
        if (before) needs.push([arrived, arrived - before.t]);
      }
      trips = trips.filter(([at]) => at > arrived - 5000);
      needs = needs.filter(([at]) => at > arrived - 5000);
      offset = Math.min(...trips.map(([, ms]) => ms));
      if (needs.length > 0) delay = (Math.max(...needs.map(([, ms]) => ms)) - offset) * cover + 10;
    }
    if (path.length === 0) return [NaN, NaN];
    const newest = path.at(-1)!.t;
    const target = frame - offset - delay;
    if (s === undefined) s = target;
    else {
      const pace = 1 + 0.12 * Math.max(-1, Math.min(1, (target - s) / 50));
      s += (frame - last) * pace * Math.min(1, Math.max(0, newest - s) / 40);
    }
    last = frame;
    while (path.length > 3 && path[2]!.t <= s) path.shift();
    let i = 0;
    while (i + 1 < path.length && path[i + 1]!.t <= s) i++;
    const [p, a, b, n] = [path[i - 1], path[i]!, path[i + 1], path[i + 2]];
    if (!b || s <= a.t) return [a.x, a.y];
    const h = b.t - a.t;
    const u = (s - a.t) / h;
    const curve = (k: "x" | "y") => {
      const va = p ? (b[k] - p[k]) / (b.t - p.t) : (b[k] - a[k]) / h;
      const vb = n ? (n[k] - a[k]) / (n.t - a.t) : (b[k] - a[k]) / h;
      return (2 * u ** 3 - 3 * u ** 2 + 1) * a[k] + (u ** 3 - 2 * u ** 2 + u) * h * va + (3 * u ** 2 - 2 * u ** 3) * b[k] + (u ** 3 - u ** 2) * h * vb;
    };
    return [curve("x"), curve("y")];
  });
};

const quantile = (values: number[], p: number) => values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!;
const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

async function run(kind: "visitor" | "server") {
  const rand = random(7);
  const arrivals = new Map<string, Arrival[]>();
  const down = link(random(11));
  const through: number[] = [];
  let returnedSamples = 0;
  // The messages one viewer gets: everything a commit moved arrives together.
  let message: { at: number; made: number } | undefined;
  const store = await (kind === "visitor" ? perVisitor : perServer)((client, samples) => {
    const made = now();
    if (!message || made - message.made > 4) message = { made, at: down(made) };
    returnedSamples += samples.length;
    for (const [, , t] of samples) through.push(made - received.get(`${client}/${t}`)!);
    const got = arrivals.get(client);
    if (got) got.push({ at: message.at, samples });
    else arrivals.set(client, [{ at: message.at, samples }]);
  });
  const received = new Map<string, number>();
  const pages = Array.from({ length: visitors }, (_, i) => {
    const phase = rand() * FRAME_MS;
    return { client: `c${i}`, at: hand(rand), up: link(random(1000 + i)), due: phase, send: phase, queue: [] as Sample[], onTheWay: [] as Arrival[] };
  });

  const [before, cpuBefore, started] = [await sql`select n_tup_ins + n_tup_upd as n from pg_stat_user_tables where relname = ${store.table}`, await serverCpu(), now()];
  let sentSamples = 0;
  const arrive = (page: (typeof pages)[number], t: number) => {
    while (page.onTheWay.length > 0 && page.onTheWay[0]!.at <= t) {
      const { samples } = page.onTheWay.shift()!;
      sentSamples += samples.length;
      for (const [, , sampled] of samples) received.set(`${page.client}/${sampled}`, t);
      store.move(page.client, samples);
    }
  };
  const flusher = setInterval(() => void store.flush().catch((err) => { throw err; }), flushMs);
  while (now() - started < seconds * 1000) {
    const t = now();
    for (const page of pages) {
      while (started + page.due <= t) {
        const [x, y] = page.at(started + page.due);
        page.queue.push([Math.round(x), Math.round(y), round(started + page.due)]);
        page.due += FRAME_MS;
      }
      if (page.queue.length > 0 && started + page.send <= t) {
        page.send = t - started + 16;
        page.onTheWay.push({ at: page.up(t), samples: page.queue });
        page.queue = [];
      }
      arrive(page, t);
    }
    await sleep(2);
  }
  const ended = now();
  for (const page of pages) arrive(page, Infinity);
  await sleep(1500);
  clearInterval(flusher);
  const active = (ended - started) / 1000;
  const cpu = (await serverCpu()) - cpuBefore;
  await sql`select pg_stat_force_next_flush()`.catch(() => {});
  await sleep(1200);
  const after = await sql`select n_tup_ins + n_tup_upd as n from pg_stat_user_tables where relname = ${store.table}`;
  await store.close();
  await sql.unsafe(`drop table ${store.table}`);

  // The viewer's screen, against where each hand really was.
  const frames: number[] = [];
  for (let t = started + 500; t < ended; t += FRAME_MS) frames.push(t);
  // A hundred hands are enough to score.
  const watched = pages.slice(0, 100);
  const paths = watched.map((page) => {
    const track: [number, number][] = [];
    for (let t = started - 1500; t < ended; t++) track.push(page.at(t));
    return track;
  });
  const watch = (draw: typeof glide) => {
    const lags: number[] = [];
    const off: number[] = [];
    let stopped = 0;
    for (const [i, page] of watched.entries()) {
      const shown = draw(arrivals.get(page.client) ?? [], frames);
      for (let f = 1; f < frames.length; f++) {
        if (frames[f]! < started + SETTLE_MS) continue;
        const [x, y] = shown[f]!;
        const here = Math.floor(frames[f]! - started + 1500);
        let [best, lag] = [Infinity, 0];
        for (let ms = 0; ms < 1500; ms++) {
          const [a, b] = paths[i]![here - ms]!;
          const d = (a - x) ** 2 + (b - y) ** 2;
          if (d < best) [best, lag] = [d, ms];
        }
        lags.push(lag);
        off.push(Math.sqrt(best));
        const [a, b] = paths[i]![here - lag]!;
        const [c, d] = paths[i]![here - lag - Math.round(FRAME_MS)]!;
        const [px, py] = shown[f - 1]!;
        if (Math.hypot(a - c, b - d) > 1 && Math.hypot(x - px, y - py) < 0.1) stopped++;
      }
    }
    return {
      lagMs: { p50: quantile(lags, 0.5), p95: quantile(lags, 0.95) },
      offPathPx: round(off.reduce((a, b) => a + b, 0) / off.length, 2),
      stoppedFramesPer6s: round((stopped / lags.length) * 360, 2),
    };
  };
  console.log(JSON.stringify({
    run: kind,
    visitors,
    flushMs,
    samplesPerSecond: Math.round(sentSamples / active),
    rowsWrittenPerSecond: Math.round((Number(after[0]!.n) - Number(before[0]!.n)) / active),
    liveQueryKBPerSecond: Math.round(store.bytes / active / 1000),
    postgresCoreShare: round(cpu / active, 3),
    samplesMissing: sentSamples - returnedSamples,
    throughServerMs: { p50: round(quantile(through, 0.5)), p99: round(quantile(through, 0.99)) },
    glide: watch(glide),
    playbackCovering1x: watch(playback(1)),
    playbackCovering2x: watch(playback(2)),
  }));
}

for (const kind of ["visitor", "server"] as const) await run(kind);
await sql.end();
