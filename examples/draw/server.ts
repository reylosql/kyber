/**
 * The server behind the shared canvas at https://draw.kybersql.com and on Kyber's homepage.
 *
 * Every movement shared with another page comes out of Postgres, through live queries:
 *
 * - `draw_frames`, an unlogged table watched on main, holds the next pen movements for every visitor in one row.
 *   The server waits for the live query to deliver that row before replacing it. A burst of writes can't replace
 *   positions the server hasn't read yet, so a frame doesn't need to repeat earlier positions.
 * - `strokes` holds one row per finished stroke, written in that same statement. A live query watches the ids of
 *   strokes from earlier and overlapping servers. Short-lived live queries read those strokes in order, a page at a time.
 *
 * That statement also logs what visitors did to `events` (`drag_started`, points a stroke gains as `drag_moved`,
 * `drag_ended`, `clicked`, `color_changed` and `width_changed`), the newest 5,000 kept,
 * for a script rather than a page: `tail-prod.ts` watches it. On a busy canvas that log is a sample.
 *
 * A third live query reads `blocks`, the visitors `block.ts` names. What they send is dropped here, and so is whatever
 * comes from the address they drew from. Their own page still shows it to them.
 *
 * Each commit's changes become the events every page already draws from (`drag_started`, `drag_moved`, `drag_ended`,
 * `clicked`, `canvas_cleared`) and the cursors frame. Pages read them from files of 10 s each, `/live/<n>.bin`, sent as
 * they are written. A CDN can send each file to many nearby pages from one request to this server.
 * `curl -N https://draw.kybersql.com/api/demo/stream` tails the same
 * frames as server-sent events. A stroke lasts 60 s: a new page starts from `/start/<n>.bin`, the 60 s before a file,
 * and older strokes are deleted. It also serves the page itself, from `dist/` (or `STATIC`).
 *
 * Any failure it can't carry on from (the database gone, a live query ended) exits, for systemd to restart it: a
 * restart rebuilds everything from the tables, and every page starts again from the strokes it finds there.
 *
 *   DATABASE_URL=postgres://… nub run server
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { BlockList, isIP } from 'node:net';
import { constants, createGzip, gzip, type Gzip } from 'node:zlib';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { postgres } from 'kybersql';
import { WebSocketServer } from 'ws';
import { FILE_MS, older, sharing, sheetFor, snapshot, type Drawn, type Sheet } from './src/history.ts';
import { COLOR_NAMES, CROWDED, EXTENT, LIFETIME_MS, MAX_HOVERING, MAX_POINTS_PER_SECOND, PACKET, RECENT_INK_MS, STROKE_POINTS, isWidth, moves, offsets, type DrawEventType, type EventData } from './src/world.ts';

/** A point of a stroke or a cursor's path: where, and when the visitor's page sampled it, on that page's clock. */
type Point = [x: number, y: number, t?: number];

/**
 * One event a page draws from, made from a change to `draw_frames` or `strokes`: `t` is when its page sampled it. `json` is
 * the event as pages get it, made once for the live files, the streams and every replay it is in.
 */
interface EventRow {
  id: number;
  type: DrawEventType;
  client: string | null;
  at: number;
  json: string;
}

/** Ten seconds of the live feed, a gzipped file of JSON lines that its readers get as it is written. */
interface LiveFile {
  n: number;
  visits: number;
  gz: Gzip;
  chunks: Buffer[];
  readers: Set<http.ServerResponse>;
  ended: boolean;
  /** What a page that starts at this file needs first, once it has begun, and that gzipped, once one has asked. */
  begun: Promise<ReturnType<typeof snapshot>>;
  begin: (start: ReturnType<typeof snapshot>) => void;
  start?: Promise<Buffer>;
  paths?: Promise<Buffer>;
  sheets?: Sheet[];
}

/** A position may both move the cursor and leave ink. Keep it once, at the time the page sampled it. */
type Ink = 'clicked' | 'drag_started' | 'drag_moved' | 'drag_ended';
type Mark = [x: number, y: number, t: number | null, cursor: boolean, ink?: Ink, color?: string | null, width?: number | null, via?: number[]];

/** What changed for one visitor between flushes, and where their pen was at the end. */
type Movement = [client: string, x: number, y: number, color: string, width: number, down: number, t: number | null, marks: Mark[], sent?: number, trip?: number];

interface Pen {
  x: number;
  y: number;
  t: number | null;
  color: string;
  width: number;
  marks: Mark[];
  /** The whole stroke for `strokes` when it ends. */
  stroke: Point[] | null;
  no: number;
  dirty: boolean;
  heard: number;
  inkAt?: number;
  sent?: number;
}

/** A finished stroke waiting for the next flush. */
interface Finished {
  client: string;
  no: number;
  color: string;
  width: number;
  points: Point[];
}

interface FrameRow {
  seq: number;
  generation: number;
  body: string;
  at: number;
}

interface StrokePart {
  part: string;
  ids: string[];
  lengths: number[];
}

interface StrokeRow {
  id: string;
  client: string;
  color: string;
  width: number;
  points: Point[];
  at: number;
}

/** A blocked visitor, and the address they drew from, null until this server has heard from them. */
interface BlockRow {
  client: string;
  address: string | null;
}

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL, a Postgres database with `create extension kyber`.');
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? 3415);
const HOST = process.env.HOST ?? '127.0.0.1';
// dist/ beside server.ts, or beside dist-server/ for the bundled server.js.
const STATIC = path.resolve(
  process.env.STATIC ?? [path.join(import.meta.dirname, 'dist'), path.join(import.meta.dirname, '../dist')].find((d) => existsSync(d)) ?? 'dist',
);


/** How often the server checks for new movements and a free frame. */
const FLUSH_EVERY_MS = 50;
/** Bound a frame even if the live query stalls. At most 80 bytes per mark and 120 per pen, before JSON escaping. */
const MAX_MARKS = 40_000;
const FRAME_TIMEOUT_MS = 10_000;
/** How often a page hears the server's clock and how many are here, which is also how it knows its feed is alive. */
const STATUS_EVERY_MS = 1000;
/** The files kept after they end, for a page still reading one. */
const FILES_KEPT = 3;
/** Frames this close together go out in one write, including the ink and cursors from the same commit. */
const TOGETHER_MS = 4;
/** How stale the replay a new page fetches may be: the stream catches it up from its last event. */
const REPLAY_EVERY_MS = 500;
const PRUNE_EVERY_MS = 5000;
/** How long to keep a pen here after its visitor goes quiet. */
const CURSOR_TTL_MS = 10_000;
/** A stroke this long is finished and carried on as a new one. */
const MAX_POINTS = 600;
/**
 * A stroke pays for its row and both ends as it starts. Thin the middle first: even when all the pages start
 * drawing at once they should still see one another put the pen down and pick it up. This bucket runs on the
 * server clock, not a timestamp from a page.
 */
const RESERVED = 1000 * STROKE_POINTS;
// A thousand pens can lift and start again together. Let a quiet bucket absorb
// those starts as well as a second of moves, without increasing the frame size.
const BURST = MAX_POINTS_PER_SECOND + RESERVED * 2;
/** Keep the usual log while it fits. On busy canvases, sample the log before thinning anyone's line. */
const MAX_LOGGED_PER_SECOND = 1500;
const BUSY_LOGGED_PER_SECOND = 300;
/** Events an address may send at once, and a second after: an office or a phone network is many visitors. */
const IP_BURST = 600;
const IP_PER_SECOND = 300;
const MAX_STREAMS = 10_000;
/** Streams one address may hold, an office's or a phone network's among them; `STREAMS_PER_IP` raises it for a load test. */
const MAX_STREAMS_PER_IP = Number(process.env.STREAMS_PER_IP ?? 100);
const MAX_SOCKET_BACKLOG = 64 * 1024;
/** A live file's reader may be a CDN reading for everyone near it, and starts with all the file already holds. */
const MAX_FILE_BACKLOG = 4 * 1024 * 1024;
const MAX_REPLAY = 20_000;
/** The visitors whose address is remembered, for a block, the latest heard from. */
const MAX_HEARD_FROM = 20_000;
const COLORS = new Set<string>(COLOR_NAMES);

const sql = postgres(DATABASE_URL, { max: 8, onnotice: () => {} });
const streams = new Map<http.ServerResponse, string>();
/** The last 60 s of events, oldest first, for the stream. */
const recent: EventRow[] = [];
/** Advance past expired events in place. Moving 20,000 rows for every point can cost more than writing the point. */
let first = 0;
/** The last 60 s of strokes, oldest first, for a page that starts from a live file, and each visitor's latest. */
let drawn: Drawn[] = [];
const drawing = new Map<string, Drawn>();
let replay: { at: number; text: string; gz: Promise<Buffer> } | undefined;
const files = new Map<number, LiveFile>();
/** A slow reader may still need an older sheet after its live file is gone. Keep it until the ink fades. */
const sheets = new Map<string, { ink: Drawn[]; until: number; body?: Promise<Buffer> }>();
let current: LiveFile | undefined;
/** Frames waiting to go out together. */
let outgoing: string[] = [];
const zip = promisify(gzip);
/** A release starts alongside the one still taking visitors. Neither replaces the other's frame. */
const writer = crypto.randomUUID();
let sequence = 0;
let delivered = 0;
let generation = 0;
/** A standby can still be delivering a finished stroke deleted by a clear we already saw on main. */
let clearedAt = -Infinity;
let pending: { seq: number; at: number } | undefined;
let queued = 0;
const buckets = new Map<string, { tokens: number; at: number }>();
const pens = new Map<string, Pen>();
/** The address each visitor last sent from. In memory alone: only a blocked visitor's is written down. */
const heardFrom = new Map<string, string>();
/** Each blocked visitor's address, as `blocks` has it, and those addresses as ranges. */
let blocks = new Map<string, string | null>();
let blockedAddresses = new BlockList();
let finished: Finished[] = [];
/** What visitors did, for `events`: written in the same statement as the strokes. */
let logged: { client: string; type: string; data: object }[] = [];
let flushing = false;
/** Events logged this second. */
let budget = { second: 0, used: 0 };
/** Visitors who aren't drawing whose cursors pages see. */
const hovering = new Set<string>();
/** Number of recent pens when we last told pages to slow down. */
let reported = 0;
let lastFlush = 0;
let info = { pg: '', kyber: '' };
/** Numbers that only grow, across restarts too: stroke numbers and event ids. */
let lastNo = Date.now() * 1000;
let lastId = Date.now() * 100;
const nextNo = () => (lastNo = Math.max(lastNo + 1, Date.now() * 1000));

function fail(what: string, err: unknown): never {
  console.error(`${what}:`, err instanceof Error ? err.message : err);
  process.exit(1);
}

/** Takes `n` tokens from a bucket that holds `most` and refills at `perSecond`, if it has them. */
function drain(b: { tokens: number; at: number }, most: number, perSecond: number, n = 1, reserve = 0): boolean {
  const now = Date.now();
  b.tokens = Math.min(most, b.tokens + ((now - b.at) / 1000) * perSecond);
  b.at = now;
  if (b.tokens < n + reserve) return false;
  b.tokens -= n;
  return true;
}

/**
 * Who an address's limits count as: an IPv6 address's /64, any address in which its device can pick, as `isBlocked`
 * blocks it.
 */
function sender(ip: string): string {
  if (isIP(ip) !== 6 || ip.includes('.')) return ip;
  const [head = '', tail] = ip.split('%')[0]!.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : [];
    groups.push(...Array<string>(8 - groups.length - rest.length).fill('0'), ...rest);
  }
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/** IP_BURST events at once and IP_PER_SECOND after, per sender. */
function allowIp(ip: string, moving = false): boolean {
  const key = sender(ip);
  let b = buckets.get(key);
  if (!b) {
    buckets.set(key, (b = { tokens: IP_BURST, at: Date.now() }));
    if (buckets.size > 20_000) buckets.delete(buckets.keys().next().value!);
  }
  return drain(b, IP_BURST, IP_PER_SECOND, 1, moving ? PACKET : 0);
}

const ink = { tokens: BURST, at: Date.now() };

/** Sends one frame, as JSON, to every page, with any others of the next few milliseconds. */
function broadcast(json: string) {
  if (outgoing.push(json) === 1) setTimeout(sendOutgoing, TOGETHER_MS);
}

/** Adds the waiting frames to the live file, and writes them to every stream, dropping any that has stopped reading. */
function sendOutgoing() {
  if (outgoing.length === 0) return;
  const frames = outgoing;
  outgoing = [];
  if (current) {
    current.gz.write(`${frames.join('\n')}\n`);
    current.gz.flush(constants.Z_SYNC_FLUSH);
  }
  if (streams.size === 0) return;
  const text = Buffer.from(frames.map((f) => `data: ${f}\n\n`).join(''));
  for (const res of streams.keys()) if (!relay(res, text, MAX_SOCKET_BACKLOG)) streams.delete(res);
}

/** Writes to one response, or ends it if its reader has stopped reading. */
function relay(res: http.ServerResponse, bytes: Buffer, most: number): boolean {
  if (res.writableEnded || res.destroyed || res.writableLength > most) {
    res.destroy();
    return false;
  }
  res.write(bytes);
  return true;
}

/** A file of the live feed, made when it begins or when the first page asks for it, a little before. */
function liveFile(n: number): LiveFile {
  let file = files.get(n);
  if (file) return file;
  let begin!: LiveFile['begin'];
  const begun = new Promise<ReturnType<typeof snapshot>>((resolve) => (begin = resolve));
  const gz = createGzip();
  file = { n, visits: 0, gz, chunks: [], readers: new Set(), ended: false, begun, begin };
  files.set(n, file);
  const { chunks, readers } = file;
  gz.on('data', (bytes: Buffer) => {
    chunks.push(bytes);
    for (const res of readers) if (!relay(res, bytes, MAX_FILE_BACKLOG)) readers.delete(res);
  });
  gz.on('end', () => {
    file.ended = true;
    for (const res of readers) res.end();
    readers.clear();
  });
  // An empty line at once: Cloudflare holds every page that asks for a file until its first byte comes, and turns some
  // away when many are held.
  gz.write('\n');
  gz.flush(constants.Z_SYNC_FLUSH);
  return file;
}

/** Ends the live file that is over and begins the next, on the clock every page works out which to read from. */
function nextFile() {
  sendOutgoing();
  const now = Date.now();
  const n = Math.floor(now / FILE_MS);
  if (current?.n !== n) {
    current?.gz.end(`${JSON.stringify({ kind: 'end' })}\n`);
    current = liveFile(n);
    current.begin(startOf());
    broadcastStatus();
    sendOutgoing();
    for (const old of files.keys()) if (old < n - FILES_KEPT) files.delete(old);
    for (const [key, sheet] of sheets) if (sheet.until <= now) sheets.delete(key);
  }
  setTimeout(nextFile, (n + 1) * FILE_MS - now);
}

/** Everyone watching: each page holds a socket, and one that can't follow the live files a stream as well. */
function watching(): number {
  return Math.max(sockets.clients.size, streams.size);
}

/** How many are here, and how often a page should send, in milliseconds: every frame, until many are moving at once. */
function status(joining = false) {
  const now = Date.now();
  const file = liveFile(Math.floor(now / FILE_MS));
  if (joining) file.visits++;
  const subscribers = watching();
  const { copies, entry } = sharing(subscribers, file.visits, files.get(file.n - 1)?.visits ?? 0);
  let moving = 0;
  let active = 0;
  for (const p of pens.values()) {
    if (p.heard > now - 2 * STATUS_EVERY_MS) moving++;
    if (p.inkAt && p.inkAt > now - RECENT_INK_MS) active++;
  }
  // Keep sampling every frame. Group more frames per message as more people move:
  // even getting a message through the tunnel costs CPU before this server sees it.
  const every = moving <= 8 ? 16 : moving <= 12 ? 33 : moving <= 24 ? 50 : moving <= CROWDED ? 67 : 100;
  return {
    kind: 'status', now, ...info, subscribers, every, copies, active, entry: joining ? entry : undefined,
    hovering: hovering.size === MAX_HOVERING ? [...hovering] : undefined,
  };
}

function broadcastStatus() {
  broadcast(JSON.stringify(status()));
}

/**
 * Whether a visitor is blocked: by name, or by an address, since their page takes a new name each time it loads. An
 * IPv6 address stands for its /64, the part a visitor's device can't pick.
 */
function isBlocked(client: string, address: string): boolean {
  if (blocks.has(client)) return true;
  const family = isIP(address);
  return family !== 0 && blockedAddresses.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/** Writes down the address of a visitor blocked by name, which the live query on `blocks` then blocks too. */
function locate(client: string, address: string) {
  blocks.set(client, address);
  sql`update blocks set address = ${address} where client = ${client} and address is null`.catch((err) => fail('block', err));
}

/** Takes `blocks` as it is now, and lifts the pen of anyone it blocks. */
function setBlocks(rows: readonly BlockRow[]) {
  blocks = new Map(rows.map((r) => [r.client, r.address]));
  blockedAddresses = new BlockList();
  for (const { client, address } of rows) {
    const from = address ?? heardFrom.get(client);
    if (from === undefined || isIP(from) === 0) continue;
    if (isIP(from) === 6) blockedAddresses.addSubnet(from, 64, 'ipv6');
    else blockedAddresses.addAddress(from);
    if (address === null) locate(client, from);
  }
  for (const [client, pen] of pens) {
    if (!isBlocked(client, heardFrom.get(client) ?? '')) continue;
    for (const m of pen.marks) queued -= 1 + (m[7]?.length ?? 0) / 3;
    drawing.delete(client);
    pens.delete(client);
    hovering.delete(client);
  }
}

/** A point within EXTENT of the centre, rounded, or undefined. */
function point(data: Record<string, unknown>): { x: number; y: number } | undefined {
  const { x, y } = data;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const clamp = (n: number) => Math.round(Math.min(EXTENT, Math.max(-EXTENT, n)));
  return { x: clamp(x), y: clamp(y) };
}

/** An event in the shape its type takes, every value checked, or undefined. */
function clean(type: string, data: Record<string, unknown>): EventData | undefined {
  if (type === 'color_changed') return COLORS.has(data.color as string) ? { color: data.color as string } : undefined;
  if (type === 'width_changed') return isWidth(data.width) ? { width: data.width } : undefined;
  const p = point(data);
  if (!p) return undefined;
  // When the page sampled it, to a tenth of a millisecond, so other pages play it back as the hand moved. A page's clock
  // counts milliseconds from 1970, and past 2^53 it is no clock.
  const at = typeof data.t === 'number' && Math.abs(data.t) <= Number.MAX_SAFE_INTEGER ? { ...p, t: Math.round(data.t * 10) / 10 } : p;
  if (type === 'cursor_moved' || type === 'drag_moved' || type === 'drag_ended') return at;
  if (type !== 'clicked' && type !== 'drag_started') return undefined;
  if (!COLORS.has(data.color as string) || !isWidth(data.width)) return undefined;
  return { ...at, color: data.color as string, width: data.width };
}

/** Logs what a visitor did to `events`, without the time their page sampled it. */
function log(client: string, type: string, event: EventData) {
  const second = Math.floor(Date.now() / 1000);
  if (budget.second !== second) budget = { second, used: 0 };
  if (++budget.used > (reported > CROWDED ? BUSY_LOGGED_PER_SECOND : MAX_LOGGED_PER_SECOND)) return;
  const { t: _, ...data } = event;
  logged.push({ client, type, data });
}

function penOf(clientId: string, now: number): Pen {
  let pen = pens.get(clientId);
  if (!pen) pens.set(clientId, (pen = { x: 0, y: 0, t: null, color: 'purple', width: 8, marks: [], stroke: null, no: 0, dirty: true, heard: 0 }));
  pen.heard = now;
  pen.dirty = true;
  return pen;
}

/** The same position may arrive as both a cursor move and ink, in either order. */
function mark(pen: Pen, [x, y, t]: Point, ink?: Ink) {
  const last = pen.marks.at(-1);
  const same = last && last[0] === x && last[1] === y && t !== undefined && last[2] === t;
  if (reported > CROWDED && (ink === 'drag_moved' || ink === 'drag_ended') && t !== undefined && last?.[4] === 'drag_moved' && !last[3] && last[2] !== null) {
    last[4] = ink;
    // One entry for the run. Older pages can still see its last point, including a lift.
    (last[7] ??= []).push(last[0] - x, last[1] - y, Math.round((last[2] - t) * 10));
    last[0] = x;
    last[1] = y;
    last[2] = t;
    queued++;
    return;
  }
  if (same && !ink) {
    last[3] = true;
    return;
  }
  const m: Mark = same && !last[4] ? last : [x, y, t ?? null, !ink];
  if (ink) m[4] = ink;
  if (ink === 'drag_started' || ink === 'clicked') {
    m[5] = pen.color;
    m[6] = pen.width;
  }
  if (m !== last) {
    pen.marks.push(m);
    queued++;
  }
}

/** The end goes in the same frame as the last point, and the whole stroke in `strokes`. */
function finish(clientId: string, pen: Pen) {
  if (!pen.stroke) return;
  mark(pen, pen.stroke[pen.stroke.length - 1]!, 'drag_ended');
  finished.push({ client: clientId, no: pen.no, color: pen.color, width: pen.width, points: pen.stroke.map(([x, y]) => [x, y]) });
  pen.stroke = null;
}

function startStroke(pen: Pen, at: Point) {
  pen.stroke = [at];
  pen.no = nextNo();
  mark(pen, at, 'drag_started');
}

/** Applies one checked event to its visitor's pen. False when the rate limits dropped it. */
function take(clientId: string, ip: string, pen: Pen, type: string, data: EventData): boolean {
  if (type === 'color_changed' || type === 'width_changed') {
    const same = type === 'color_changed' ? data.color === pen.color : data.width === pen.width;
    if (same) return true;
    if (!allowIp(ip)) return false;
    log(clientId, type, data);
  }
  if (typeof data.color === 'string') pen.color = data.color;
  if (typeof data.width === 'number') pen.width = data.width;
  if (typeof data.x !== 'number' || typeof data.y !== 'number') return true;
  const t = typeof data.t === 'number' ? data.t : undefined;
  const at: Point = t === undefined ? [data.x, data.y] : [data.x, data.y, t];
  // Only timed cursor moves advance a timed path. A page without those still moves by its drawing events.
  if (type === 'cursor_moved' || pen.t === null) {
    pen.x = at[0];
    pen.y = at[1];
    if (t !== undefined) {
      if (type === 'cursor_moved' && (pen.t === null || t >= pen.t)) mark(pen, at);
      pen.t = t;
    }
  }
  if (type === 'cursor_moved') return true;
  if (!allowIp(ip, reported > CROWDED && type === 'drag_moved')) return false;
  pen.inkAt = pen.heard;
  if ((type === 'clicked' || type === 'drag_started') && !drain(ink, BURST, MAX_POINTS_PER_SECOND, STROKE_POINTS)) return false;
  if (type === 'clicked' || type === 'drag_started' || (type === 'drag_ended' && pen.stroke)) log(clientId, type, data);
  if (type === 'clicked') {
    finish(clientId, pen);
    mark(pen, at, 'clicked');
    finished.push({ client: clientId, no: nextNo(), color: pen.color, width: pen.width, points: [[at[0], at[1]]] });
  } else if (type === 'drag_started') {
    finish(clientId, pen);
    startStroke(pen, at);
  } else if (pen.stroke && (type === 'drag_moved' || type === 'drag_ended')) {
    const last = pen.stroke[pen.stroke.length - 1]!;
    if (type === 'drag_moved' && t !== undefined && last[2] !== undefined && t < last[2]) return true;
    if (at[0] !== last[0] || at[1] !== last[1]) {
      if (type === 'drag_moved') {
        if (!drain(ink, BURST, MAX_POINTS_PER_SECOND, 1, RESERVED)) return false;
        mark(pen, at, type);
        log(clientId, type, data);
      }
      pen.stroke.push(at);
    }
    if (type === 'drag_ended') {
      // A lift at the last point can still have a later timestamp.
      if (t !== undefined) pen.stroke.at(-1)![2] = t;
      finish(clientId, pen);
    } else if (pen.stroke.length >= MAX_POINTS) {
      finish(clientId, pen);
      startStroke(pen, at);
    }
  }
  return true;
}

/** Whether pages see the cursor of a visitor who isn't drawing: the first MAX_HOVERING do, until they stop moving. */
function seen(client: string): boolean {
  if (!hovering.has(client) && hovering.size < MAX_HOVERING) {
    hovering.add(client);
    if (hovering.size === MAX_HOVERING) broadcastStatus();
  }
  return hovering.has(client);
}

/**
 * Never overwrite a frame the live query hasn't delivered. At most one goes into Postgres at a time. While it's in
 * flight, the next one collects all the positions that arrive, even if the reader or the write takes several ticks.
 */
async function flush() {
  if (pending && Date.now() - pending.at > FRAME_TIMEOUT_MS) fail('frame', 'the live query stopped delivering');
  if (flushing || pending) return;
  // Above 160 pens, collect four ticks (allowing for timer rounding), unless a frame is filling up.
  if (reported > 160 && queued < MAX_MARKS / 4 && Date.now() - lastFlush < 195) return;

  let active = 0;
  const recentInk = Date.now() - RECENT_INK_MS;
  const movements: Movement[] = [];
  for (const [client, p] of pens) {
    if (p.inkAt && p.inkAt > recentInk) active++;
    if (!p.dirty) continue;
    p.dirty = false;
    // A hovering pen beyond the first MAX_HOVERING is invisible until it draws, including its earlier positions.
    if (p.stroke || p.marks.some((m) => m[4]) || seen(client)) {
      const trip = p.sent !== undefined ? p.heard - p.sent : undefined;
      movements.push([client, p.x, p.y, p.color, p.width, p.stroke ? 1 : 0, p.t, p.marks, p.sent, trip]);
    }
    p.marks = [];
    p.sent = undefined;
  }
  queued = 0;
  if (active > CROWDED && (reported <= CROWDED || active >= reported * 1.25)) {
    reported = active;
    broadcastStatus();
  } else if (active < reported) reported = active;
  if (movements.length === 0 && finished.length === 0 && logged.length === 0) return;

  lastFlush = Date.now();
  flushing = true;
  const strokes = finished;
  const did = logged;
  finished = [];
  logged = [];
  pending = { seq: ++sequence, at: Date.now() };
  try {
    // A clear advances the generation under the same row lock. Neither these movements nor their finished
    // strokes may land after a clear that got there first.
    await sql`
      with frame as (
        update draw_frames set seq = ${sequence}, body = ${JSON.stringify(movements)}, at = clock_timestamp()
        where writer = ${writer} and generation = ${generation}
        returning writer
      ), done as (
        insert into strokes (client, no, color, width, points, writer)
        select client, no, color, width, points, writer
        from frame, jsonb_to_recordset(${sql.json(strokes)})
          as s(client text, no bigint, color text, width int, points jsonb)
      )
      insert into events (client, type, data)
      select client, type, data from frame, jsonb_to_recordset(${sql.json(did)}) as e(client text, type text, data jsonb)
    `;
  } catch (err) {
    fail('write', err);
  } finally {
    flushing = false;
  }
}

/** Keeps an event for the replay. A `canvas_cleared` starts the replay afresh. */
function remember(row: EventRow) {
  if (row.type === 'canvas_cleared') {
    first = recent.length = 0;
    replay = undefined;
  }
  recent.push(row);
  const old = Date.now() - LIFETIME_MS;
  while (first < recent.length && (recent[first]!.at < old || recent.length - first > MAX_REPLAY)) first++;
  if (first >= 2048) {
    recent.splice(0, first);
    first = 0;
  }
}

/** The rows after `id`, from the replay buffer, which is in id order. */
function since(id: number): EventRow[] {
  let lo = first;
  let hi = recent.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (recent[mid]!.id <= id) lo = mid + 1;
    else hi = mid;
  }
  return recent.slice(lo);
}

/** The last 60 s of events as a JSON document, built at most every REPLAY_EVERY_MS however many pages open at once. */
function latestReplay() {
  const now = Date.now();
  if (!replay || now - replay.at >= REPLAY_EVERY_MS) {
    const events = recent.slice(first).filter((r) => r.at >= now - LIFETIME_MS).map((r) => r.json);
    const text = `{"now":${now},"lastId":${recent.at(-1)?.id ?? 0},"events":[${events.join()}]}`;
    replay = { at: now, text, gz: zip(text) };
  }
  return replay;
}

function event(out: EventRow[], type: DrawEventType, data: EventData, client: string, at: number, t?: number, steps?: number[]) {
  const via = steps && offsets(steps);
  const id = (lastId = Math.max(lastId + 1, Date.now() * 100));
  const row: EventRow = { id, type, client, at, json: JSON.stringify({ id, type, data, client, at, t, via }) };
  remember(row);
  const path = moves(data, t, via);
  if (path) {
    const stroke = drawing.get(client);
    if (stroke) for (let i = 0; i < path.length; i += 3) stroke.points.push(path[i]!, path[i + 1]!);
  }
  draw(type, data, client, at);
  out.push(row);
}

/** Adds an event to the strokes a new page starts from. */
function draw(type: DrawEventType, data: EventData, client: string, at: number) {
  if (type === 'canvas_cleared') {
    drawn = [];
    drawing.clear();
    return;
  }
  const [x, y] = [Number(data.x), Number(data.y)];
  if (type === 'clicked' || type === 'drag_started') {
    const stroke: Drawn = { client, color: String(data.color), width: Number(data.width), at, points: [x, y], ended: type === 'clicked' };
    drawn.push(stroke);
    if (!stroke.ended) drawing.set(client, stroke);
    return;
  }
  const stroke = drawing.get(client);
  if (!stroke) return;
  if (stroke.points.at(-2) !== x || stroke.points.at(-1) !== y) stroke.points.push(x, y);
  if (type === 'drag_ended') {
    stroke.ended = true;
    drawing.delete(client);
  }
}

/**
 * What a page that starts at a live file needs first: the 60 s of strokes before it, as they were when it began, made
 * into JSON when a page first asks. A stroke only gains points after that, so how many it had is enough to go back.
 */
function startOf() {
  const now = Date.now();
  // A block can leave a start without an end. Keep a stroke past its lifetime only while it is being drawn.
  for (const client of drawing.keys()) if (!pens.has(client)) drawing.delete(client);
  drawn = drawn.filter((d) => d.at > now - LIFETIME_MS || drawing.get(d.client) === d);
  return snapshot(now, lastId, drawn);
}

/** Finished strokes from before this server started, or from a server it is replacing. */
function strokeAdded(out: EventRow[], row: StrokeRow) {
  const { client, points, color, width, at } = row;
  if (at < clearedAt) return;
  const [x, y, t] = points[0]!;
  event(out, points.length === 1 ? 'clicked' : 'drag_started', { x, y, color, width }, client, at, t);
  for (let i = 1; i < points.length; i++) {
    const [x, y, t] = points[i]!;
    event(out, i === points.length - 1 ? 'drag_ended' : 'drag_moved', { x, y }, client, at, t);
  }
}

function batchFrame(events: EventRow[], txid?: string, sent: Record<string, number> = {}): string {
  return `${JSON.stringify({ kind: 'batch', now: Date.now(), txid, sent }).slice(0, -1)},"events":[${events.map((r) => r.json).join()}]}`;
}

/** A frame returned by the live query. Only this row, never a pen or the write's reply, moves anything on a page. */
function deliver(row: FrameRow, others: StrokeRow[], txid?: string) {
  const out: EventRow[] = [];
  if (row.generation !== generation) {
    generation = row.generation;
    clearedAt = row.at;
    delivered = row.seq;
    pending = undefined;
    pens.clear();
    hovering.clear();
    queued = 0;
    finished = [];
    logged = [];
    event(out, 'canvas_cleared', {}, 'admin', row.at);
    // The standby may already have delivered a later stroke. Keep it across this earlier clear.
    for (const stroke of others) strokeAdded(out, stroke);
    broadcast(batchFrame(out, txid));
    return;
  }
  if (row.seq === delivered) return;
  if (row.seq !== pending?.seq) fail('frame', 'unexpected sequence');
  delivered = row.seq;
  const cursors = [];
  const sent: Record<string, number> = Object.create(null);
  for (const [client, x, y, color, width, down, t, marks, sentAt, trip] of JSON.parse(row.body) as Movement[]) {
    const trail = [];
    for (const [a, b, time, cursor, ink, hue, size, via] of marks) {
      if (cursor && t !== null && time !== null) trail.push([a, b, Math.round((time - t) * 10) / 10]);
      if (!ink) continue;
      // JSON fills the empty colour and width slots before `via` with null.
      const data: EventData = hue == null ? { x: a, y: b } : { x: a, y: b, color: hue, width: size! };
      event(out, ink, data, client, row.at, time ?? undefined, via);
      if (sentAt != null) sent[client] = sentAt;
    }
    // The page already has the last timed position. Don't send it again as a one-point trail.
    const tip = trail[0];
    const single = !tip || (trail.length === 1 && tip[0] === x && tip[1] === y && tip[2] === 0);
    const compact = reported > CROWDED && t !== null && single;
    const cursor: (string | number | null | number[][])[] = [client, x, y, color, width, down, compact ? null : row.at, t];
    if (!compact || trip != null) cursor.push(compact ? null : trail);
    if (trip != null) cursor.push(trip);
    cursors.push(cursor);
  }
  if (out.length) broadcast(batchFrame(out, txid, sent));
  if (cursors.length) broadcast(JSON.stringify({ kind: 'cursors', now: Date.now(), cursors }));
  pending = undefined;
}

/** Only the tail can be replayed as events. Older strokes go straight into the initial picture. */
function restore(rows: StrokeRow[]) {
  let cursor = rows.length;
  for (let keep = 0; cursor && keep < MAX_REPLAY;) keep += rows[--cursor]!.points.length;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (i >= cursor) strokeAdded([], row);
    else if (row.at >= clearedAt) {
      const points: number[] = [];
      for (const [x, y] of row.points) points.push(x, y);
      drawn.push({ client: row.client, color: row.color, width: row.width, at: row.at, points, ended: true });
    }
  }
}

async function follow() {
  const frames = await sql<FrameRow[]>`
    select seq::float8, generation, body, (extract(epoch from at) * 1000)::float8 as at
    from draw_frames where writer = ${writer}
  `.watch();
  // This server's own finished strokes already went out in frames, in order with the starts of the next ones.
  // A busy minute can have more than 100,000 short strokes, or more than 8 MiB of long ones.
  // Watch the ordered list of ids in groups, then fetch only the new coordinates in bounded pages.
  const strokes = await sql<StrokePart[]>`
    select (id / 2048)::text as part, array_agg(id::text order by id) as ids,
      array_agg(jsonb_array_length(points) order by id) as lengths
    from strokes where writer is distinct from ${writer}::uuid
    group by id / 2048 order by id / 2048
  `.watch({ key: (r) => r.part });
  const blocked = await sql<BlockRow[]>`select client, address from blocks order by client`.watch({ key: (r) => r.client });
  let others: StrokeRow[] = [];
  async function load(parts: readonly StrokePart[]) {
    const present = new Map(others.map((r) => [r.id, r]));
    const fresh: { id: string; length: number }[] = [];
    for (const { ids, lengths } of parts) {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]!;
        if (!present.has(id)) fresh.push({ id, length: lengths[i]! });
      }
    }
    const added: StrokeRow[] = [];
    for (let i = 0; i < fresh.length;) {
      const ids: string[] = [];
      // Allow for old points with timestamps, row headers and a final whole stroke below the 8 MiB result limit.
      for (let bytes = 0; i < fresh.length && bytes < 4_750_000; i++) {
        const r = fresh[i]!;
        bytes += 160 + 40 * r.length;
        ids.push(r.id);
      }
      const page = await sql<StrokeRow[]>`
        select id::text as id, client, color, width, points, (extract(epoch from at) * 1000)::float8 as at
        from strokes where id = any(${ids}::bigint[]) order by strokes.id
      `.watch({ key: (r) => r.id });
      try {
        for (const row of page.data) {
          added.push(row);
          present.set(row.id, row);
        }
      } finally {
        await page.close();
      }
    }
    // Finished strokes are immutable. A clear or expiry between the two reads can only take them away.
    others = [];
    for (const { ids } of parts) for (const id of ids) {
      const row = present.get(id);
      if (row) others.push(row);
    }
    return added;
  }

  // Start following membership before waiting on the first pages: the previous release may still be writing.
  const initial = load(strokes.data);
  void (async () => {
    for await (const batch of strokes.batches()) {
      await initial;
      const added = await load(batch.value);
      if (!added.length) continue;
      const out: EventRow[] = [];
      for (const row of added) strokeAdded(out, row);
      if (out.length) broadcast(batchFrame(out, batch.txids[0]));
    }
    fail('strokes live query', 'ended');
  })().catch((err) => fail('strokes live query', err));

  await initial;
  setBlocks(blocked.data);
  const frame = frames.data[0]!;
  generation = frame.generation;
  if (generation) clearedAt = frame.at;
  restore(others);

  void (async () => {
    for await (const batch of frames.batches()) {
      const row = batch.value[0];
      if (!row) fail('frame', 'missing writer');
      deliver(row, others, batch.txids[0]);
    }
    fail('frames live query', 'ended');
  })().catch((err) => fail('frames live query', err));

  void (async () => {
    for await (const _ of blocked.batches()) setBlocks(blocked.data);
    fail('blocks live query', 'ended');
  })().catch((err) => fail('blocks live query', err));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error('too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Share /x in a post for an interactive Twitter player card. Opening / directly carries a summary_large_image + OG card.
const SUMMARY_CARD_TAG = '<meta name="twitter:card" content="summary_large_image" />';
const PLAYER_CARD_TAGS = `<meta name="twitter:card" content="player" />
    <meta name="twitter:player" content="https://draw.kybersql.com/" />
    <meta name="twitter:player:width" content="640" />
    <meta name="twitter:player:height" content="480" />`;

async function serveFile(pathname: string, res: http.ServerResponse) {
  const share = pathname === '/x' || pathname === '/x/';
  const file = path.join(STATIC, path.normalize(share || pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(STATIC + path.sep)) return res.writeHead(404).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(share ? body.toString().replace(SUMMARY_CARD_TAG, PLAYER_CARD_TAGS) : body);
  } catch {
    res.writeHead(404).end();
  }
}

/** A page streams from the last event its replay held (`?since=`); `curl` with no `since` gets the replay first. */
function openStream(req: http.IncomingMessage, res: http.ServerResponse, ip: string, from: string | null) {
  const who = sender(ip);
  let fromIp = 0;
  for (const owner of streams.values()) if (owner === who) fromIp++;
  if (streams.size >= MAX_STREAMS || fromIp >= MAX_STREAMS_PER_IP) return res.writeHead(503).end();
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  streams.set(res, who);
  res.on('error', () => streams.delete(res));
  const after = Number(from);
  if (from !== null && Number.isSafeInteger(after)) {
    const missed = since(after);
    if (missed.length > 0) res.write(`data: ${batchFrame(missed)}\n\n`);
  } else {
    res.write(`data: {"kind":"replay",${latestReplay().text.slice(1)}\n\n`);
  }
  res.write(`data: ${JSON.stringify(status())}\n\n`);
  req.on('close', () => streams.delete(res));
}

function saveSheet(file: LiveFile, ink: Drawn[]) {
  const sheet = sheetFor(ink, files.get(file.n - 1)?.sheets);
  (file.sheets ??= []).push(sheet);
  const saved = sheets.get(sheet.key) ?? { ink, until: 0 };
  saved.until = Math.max(saved.until, (file.n + 1) * FILE_MS + LIFETIME_MS);
  sheets.set(sheet.key, saved);
  return sheet.key;
}

async function sendSheet(res: http.ServerResponse, key: string) {
  const sheet = sheets.get(key);
  if (!sheet) return res.writeHead(404, { 'cache-control': 'no-store' }).end();
  sheet.body ??= zip(older(sheet.ink, { key }));
  const body = await sheet.body;
  return res.writeHead(200, {
    'content-encoding': 'gzip', 'content-type': 'application/x-ndjson',
    'cache-control': `public, max-age=${LIFETIME_MS / 1000}, no-transform`, 'content-length': body.length,
  }).end(body);
}

/**
 * Sends a file of the live feed, `/live/<n>.bin`, as it is written, or what a page starting at it needs first,
 * `/start/<n>.bin`. Both are the same bytes for everyone. A CDN caches them by their extension and, while one is still
 * being written, sends it on to every page that asks from its one request here; a browser keeps neither.
 */
async function sendFile(res: http.ServerResponse, what: string, n: number, compact: boolean) {
  const now = Math.floor(Date.now() / FILE_MS);
  // The file before it begins, for pages that ask ahead, and none this server has let go or never had.
  if (n > now + 1 || (n <= now && !files.has(n))) return res.writeHead(404, { 'cache-control': 'no-store' }).end();
  const file = liveFile(n);
  const headers = { 'content-encoding': 'gzip', 'cache-control': `public, max-age=${(FILE_MS * FILES_KEPT) / 1000}, no-transform` };
  if (what === 'start') {
    const slot = compact ? 'paths' : 'start';
    file[slot] ??= file.begun.then((start) => zip(start(compact, (ink) => saveSheet(file, ink))));
    const body = await file[slot];
    return res.writeHead(200, { ...headers, 'content-type': compact ? 'application/x-ndjson' : 'application/json', 'content-length': body.length }).end(body);
  }
  if (file.readers.size >= MAX_STREAMS) return res.writeHead(503, { 'cache-control': 'no-store' }).end();
  res.writeHead(200, { ...headers, 'content-type': 'application/x-ndjson' });
  for (const bytes of file.chunks) res.write(bytes);
  if (file.ended) return res.end();
  file.readers.add(res);
  res.on('error', () => file.readers.delete(res));
  res.on('close', () => file.readers.delete(res));
}

/**
 * Applies a page's batch of events, `{ events, sentAt, clientId }`, and says whether the rate limits dropped any. A
 * blocked visitor's is dropped without saying so: their page draws its own strokes, so it looks to them as it did.
 */
function takeBatch(body: { events?: unknown; sentAt?: unknown; clientId?: unknown }, ip: string): boolean {
  const clientId = typeof body.clientId === 'string' && /^[\w-]{1,24}$/.test(body.clientId) ? body.clientId : 'anon';
  heardFrom.delete(clientId);
  heardFrom.set(clientId, ip);
  if (heardFrom.size > MAX_HEARD_FROM) heardFrom.delete(heardFrom.keys().next().value!);
  if (isBlocked(clientId, ip)) {
    if (blocks.get(clientId) === null) locate(clientId, ip);
    return false;
  }
  if (!pens.has(clientId) && pens.size >= MAX_STREAMS) return true;
  let limited = false;
  let visitor: Pen | undefined;
  const sentAt = typeof body.sentAt === 'number' && Number.isSafeInteger(body.sentAt) ? body.sentAt : undefined;
  const events = Array.isArray(body.events) ? body.events.slice(0, PACKET) : [];
  for (const item of events as Array<{ type?: unknown; data?: unknown }>) {
    if (queued >= MAX_MARKS) return true;
    // Expand the shorthand before validation, address limits and checking that the pen is down.
    const e = Array.isArray(item) && item.length === 3 && sentAt !== undefined && Number.isSafeInteger(item[2])
      ? { type: 'drag_moved', data: { x: item[0], y: item[1], t: sentAt + item[2] / 10 } }
      : item;
    if (!e || typeof e.type !== 'string' || !e.data || typeof e.data !== 'object') continue;
    const data = clean(e.type, e.data as Record<string, unknown>);
    if (!data) continue;
    visitor ??= penOf(clientId, Date.now());
    if (!take(clientId, ip, visitor, e.type, data)) limited = true;
  }
  if (visitor) visitor.sent = sentAt;
  return limited;
}

async function takeEvents(req: http.IncomingMessage, res: http.ServerResponse, ip: string) {
  let body: { events?: unknown; sentAt?: unknown; clientId?: unknown } | null;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return res.writeHead(400).end();
  }
  // `null`, a number and a string are JSON too.
  if (typeof body !== 'object' || body === null) return res.writeHead(400).end();
  res.writeHead(takeBatch(body, ip) ? 429 : 204).end();
}

/**
 * A page sends its batches over a WebSocket, one message each, in order on one connection: a request per batch goes
 * through Cloudflare's tunnel tens of milliseconds slower some times than others, and a cursor's playback on every
 * other page has to wait out the slowest. A page without one posts its batches to the same path.
 */
const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const socketsFrom = new Map<string, number>();

function openSocket(req: http.IncomingMessage, socket: Duplex, head: Buffer, ip: string) {
  const from = sender(ip);
  if (sockets.clients.size >= MAX_STREAMS || (socketsFrom.get(from) ?? 0) >= MAX_STREAMS_PER_IP) return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) => {
    socketsFrom.set(from, (socketsFrom.get(from) ?? 0) + 1);
    ws.on('message', (data) => {
      try {
        takeBatch(JSON.parse(String(data)), ip);
      } catch {
        ws.close(1003);
      }
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      const left = (socketsFrom.get(from) ?? 1) - 1;
      if (left > 0) socketsFrom.set(from, left);
      else socketsFrom.delete(from);
    });
  });
}

/** Delete expired strokes, the log past its newest 5,000 events and the rows of servers no longer running. */
function prune() {
  return sql`
    with old as (
      delete from strokes where at < now() - ${`${LIFETIME_MS / 1000 + 5} seconds`}::interval
    ),
      logged as (delete from events where id <= (select max(id) from events) - 5000),
      gone as (delete from draw_frames where writer <> ${writer} and alive < now() - interval '10 minutes')
    update draw_frames set alive = now() where writer = ${writer} and alive < now() - interval '1 minute'
  `;
}

async function main() {
  await sql`create extension if not exists kyber`;
  await sql`
    create table if not exists strokes (
      id bigint generated always as identity primary key,
      client text not null,
      no bigint not null,
      color text not null,
      width int not null,
      points jsonb not null,
      at timestamptz not null default clock_timestamp()
    )
  `;
  await sql`
    create table if not exists events (
      id bigint generated always as identity primary key,
      type text not null,
      data jsonb not null,
      client text,
      at timestamptz not null default clock_timestamp()
    )
  `;
  await sql`
    create table if not exists blocks (
      client text primary key,
      address text,
      at timestamptz not null default clock_timestamp()
    )
  `;
  await sql`alter table strokes add column if not exists writer uuid`;
  await sql`
    create unlogged table if not exists draw_frames (
      writer uuid primary key,
      seq bigint not null default 0,
      generation int not null default 0,
      body text not null default '[]',
      at timestamptz not null default clock_timestamp(),
      alive timestamptz not null default now()
    )
  `;
  await sql`select kyber.track('draw_frames')`;
  await sql`insert into draw_frames (writer) values (${writer})`;
  const [row] = await sql<{ pg: string; kyber: string }[]>`
    select split_part(current_setting('server_version'), ' ', 1) as pg,
      (select extversion from pg_extension where extname = 'kyber') as kyber
  `;
  info = { pg: row!.pg, kyber: row!.kyber };
  // Bound the ordered list of stroke ids before opening the live queries.
  await prune();
  await follow();

  setInterval(() => void flush(), FLUSH_EVERY_MS);
  setInterval(broadcastStatus, STATUS_EVERY_MS);
  nextFile();
  setInterval(() => {
    const quiet = Date.now() - CURSOR_TTL_MS;
    for (const [id, pen] of pens) {
      if (pen.heard >= quiet) continue;
      // A page that closed mid-stroke: what it drew is finished, and the pen goes next time.
      if (pen.stroke) {
        finish(id, pen);
        pen.dirty = true;
        continue;
      }
      pens.delete(id);
      hovering.delete(id);
    }
    prune().catch((err) => fail('delete', err));
  }, PRUNE_EVERY_MS);

  // Cloudflare passes the visitor's address; without it, this is a direct connection.
  const ipOf = (req: http.IncomingMessage) => String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? '');
  // Node ends the process on a throw in a listener and on a rejection nothing handles: a request that fails here costs
  // that request alone.
  const answer = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = URL.parse(req.url ?? '/', 'http://x');
    if (!url) return res.writeHead(400).end();
    const ip = ipOf(req);
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method === 'GET' && url.pathname === '/api/demo/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ...info, subscribers: watching() }));
    }
    if (req.method === 'GET' && url.pathname === '/api/demo/stream') return openStream(req, res, ip, url.searchParams.get('since'));
    // The clock the live files go by, which a page's own may be minutes off.
    if (req.method === 'GET' && url.pathname === '/api/demo/live') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      const hint = status(true);
      return res.end(JSON.stringify({ now: hint.now, every: FILE_MS, copies: hint.copies, status: hint }));
    }
    const sheet = /^\/api\/demo\/start\/([a-f0-9-]{36})\.bin$/.exec(url.pathname);
    if (req.method === 'GET' && sheet) return void sendSheet(res, sheet[1]!).catch((err) => fail('sheet', err));
    const file = /^\/api\/demo\/(live|start)\/(\d{1,12})\.bin$/.exec(url.pathname);
    if (req.method === 'GET' && file) return void sendFile(res, file[1]!, Number(file[2]), url.searchParams.has('paths')).catch((err) => fail('live file', err));
    if (req.method === 'GET' && url.pathname === '/api/demo/replay') {
      const gzipped = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(gzipped ? { 'content-encoding': 'gzip' } : {}) });
      const doc = latestReplay();
      if (!gzipped) return res.end(doc.text);
      return void doc.gz.then((body) => res.end(body), (err) => fail('replay', err));
    }
    if (req.method === 'POST' && url.pathname === '/api/demo/events') return takeEvents(req, res, ip);
    if (req.method === 'GET') return serveFile(url.pathname, res);
    res.writeHead(404).end();
  };
  http
    .createServer((req, res) => {
      answer(req, res).catch((err) => {
        console.error('request:', err instanceof Error ? err.message : err);
        if (!res.headersSent) res.writeHead(400);
        res.end();
      });
    })
    .on('upgrade', (req, socket, head) => {
      if (URL.parse(req.url ?? '/', 'http://x')?.pathname !== '/api/demo/events') return socket.destroy();
      openSocket(req, socket, head, ipOf(req));
    })
    .listen(PORT, HOST, () => console.log(`http://${HOST}:${PORT} (Postgres ${info.pg}, kyber ${info.kyber})`));
}

main().catch((err) => fail('start', err));
