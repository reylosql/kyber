/**
 * The server behind the shared canvas on Kyber's homepage and at /draw.
 *
 * Every visitor's stroke events go into one table, `events`, batched across visitors into one multi-row INSERT
 * every 30 ms. One live query follows the table, and each commit it delivers goes to every page as one
 * server-sent event, pre-serialized, with backpressure, so `curl -N <host>/api/demo/stream` tails it too. A stroke
 * lasts 60 s: a new page gets the last 60 s of events, and rows older than that are deleted. Cursors are presence:
 * relayed to every page every 50 ms and never written.
 *
 * Usage:
 *   DEMO_DATABASE_URL=postgres://... node site/server/demo.ts
 */
import http from 'node:http';
import postgres from '../../kybersql/src/index.ts';
import { COLOR_NAMES, LIFETIME_MS, WIDTHS, WORLD } from '../components/canvas-world.ts';

type EventType = 'clicked' | 'drag_started' | 'drag_moved' | 'drag_ended' | 'color_changed' | 'width_changed';
type EventData = Record<string, number | string>;

interface IncomingEvent {
  type: EventType;
  data: EventData;
  clientId: string;
}

interface EventRow {
  id: number;
  type: EventType;
  data: EventData;
  client: string | null;
  at: number;
}

interface QueuedBatch {
  events: IncomingEvent[];
  sentAt: number;
  clientId: string;
}

interface Presence {
  id: string;
  x: number;
  y: number;
  color: string;
  width: number;
  drawing: boolean;
  at: number;
}

const DATABASE_URL = process.env.DEMO_DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Missing DEMO_DATABASE_URL (Postgres URL with `CREATE EXTENSION kyber`).');
  process.exit(1);
}

const PORT = Number(process.env.DEMO_PORT ?? 3415);
const HOST = process.env.DEMO_HOST ?? '0.0.0.0';
const FLUSH_INTERVAL_MS = 30;
const MAX_EVENTS_PER_FLUSH = 500;
const CURSOR_INTERVAL_MS = 50;
/** Rows the live query holds at most: a window of the newest, far under kyber.max_result_rows however fast people draw. */
const WINDOW_ROWS = 4000;
const PRUNE_INTERVAL_MS = 5000;
const MAX_SOCKET_BACKLOG = 64 * 1024;
const MAX_REPLAY = 20_000;
const STORED_TYPES = new Set<EventType>(['clicked', 'drag_started', 'drag_moved', 'drag_ended', 'color_changed', 'width_changed']);
const COLORS = new Set<string>(COLOR_NAMES);
const PEN_WIDTHS = new Set<number>(WIDTHS);

const sql = postgres(DATABASE_URL, { max: 8, onnotice: () => {} });
const clients = new Set<http.ServerResponse>();
/** The last 60 s of events, for a page that connects now. */
const recent: Array<{ row: Omit<EventRow, 'client'>; clientId?: string; txid?: string }> = [];
const txMeta = new Map<string, Map<string, number>>();
const rateBuckets = new Map<string, { tokens: number; at: number }>();
const presence = new Map<string, Presence>();
const movedCursors = new Set<string>();

let pending: QueuedBatch[] = [];
let flushing = false;
let serverInfo = { pg: '', kyber: '' };

function allowIp(ip: string): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) ?? { tokens: 120, at: now };
  const elapsed = (now - bucket.at) / 1000;
  bucket.tokens = Math.min(120, bucket.tokens + elapsed * 45);
  bucket.at = now;
  rateBuckets.set(ip, bucket);
  if (rateBuckets.size > 20_000) {
    const first = rateBuckets.keys().next().value;
    if (first) rateBuckets.delete(first);
  }
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

function recordTxMeta(txid: string, clientTimes: Map<string, number>) {
  txMeta.set(txid, clientTimes);
  if (txMeta.size > 400) {
    const first = txMeta.keys().next().value;
    if (first) txMeta.delete(first);
  }
}

/** Write one pre-serialized SSE frame to every connected client, dropping stalled sockets. */
function broadcastRaw(frame: string) {
  for (const res of clients) {
    if (res.writableEnded || res.destroyed || res.writableLength > MAX_SOCKET_BACKLOG) {
      clients.delete(res);
      try {
        res.destroy();
      } catch {}
      continue;
    }
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

function broadcastStatus() {
  broadcastRaw(`data: ${JSON.stringify({ kind: 'status', ...serverInfo, subscribers: clients.size })}\n\n`);
}

/** A point inside the world, rounded, or undefined. */
function point(data: Record<string, unknown>): { x: number; y: number } | undefined {
  const { x, y } = data;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return { x: Math.round(Math.min(WORLD.w, Math.max(0, x))), y: Math.round(Math.min(WORLD.h, Math.max(0, y))) };
}

/** An event in the shape its type takes, every value checked, or undefined. */
function clean(type: string, data: Record<string, unknown>): EventData | undefined {
  if (type === 'color_changed') return COLORS.has(data.color as string) ? { color: data.color as string } : undefined;
  if (type === 'width_changed') return PEN_WIDTHS.has(data.width as number) ? { width: data.width as number } : undefined;
  const p = point(data);
  if (!p) return undefined;
  if (type === 'drag_moved' || type === 'drag_ended' || type === 'cursor_moved') return p;
  if (!COLORS.has(data.color as string) || !PEN_WIDTHS.has(data.width as number)) return undefined;
  return { ...p, color: data.color as string, width: data.width as number };
}

/** Moves a visitor's cursor, at the pen their events name. */
function updatePresence(clientId: string, type: string, data: EventData) {
  const p = presence.get(clientId) ?? { id: clientId, x: 0, y: 0, color: 'purple', width: 8, drawing: false, at: 0 };
  if (typeof data.x === 'number') p.x = data.x;
  if (typeof data.y === 'number') p.y = data.y;
  if (typeof data.color === 'string') p.color = data.color;
  if (typeof data.width === 'number') p.width = data.width;
  if (type === 'drag_started') p.drawing = true;
  if (type === 'drag_ended' || type === 'clicked') p.drawing = false;
  p.at = Date.now();
  presence.set(clientId, p);
  movedCursors.add(clientId);
}

function broadcastCursors() {
  if (movedCursors.size === 0) return;
  const cursors = [...movedCursors].map((id) => presence.get(id)).filter(Boolean);
  movedCursors.clear();
  broadcastRaw(`data: ${JSON.stringify({ kind: 'cursors', now: Date.now(), cursors })}\n\n`);
  const stale = Date.now() - 10_000;
  for (const [id, p] of presence) if (p.at < stale) presence.delete(id);
}

/** Flush queued browser writes as ONE batched multi-row INSERT. */
async function flushWrites() {
  if (flushing || pending.length === 0) return;
  flushing = true;
  const batches = pending;
  pending = [];

  try {
    const ordered: Array<{ type: EventType; data: EventData; client: string }> = [];
    const clientTimes = new Map<string, number>();
    for (const b of batches) {
      clientTimes.set(b.clientId, b.sentAt);
      for (const ev of b.events) ordered.push({ type: ev.type, data: ev.data, client: ev.clientId });
    }
    const capped = ordered.slice(-MAX_EVENTS_PER_FLUSH);
    if (capped.length > 0) {
      const rows = await sql<{ txid: string }[]>`
        insert into events (type, data, client)
        select type, data, client from jsonb_to_recordset(${sql.json(capped)}) as e(type text, data jsonb, client text)
        returning pg_current_xact_id()::text as txid
      `;
      const txid = rows[0]?.txid;
      if (txid) recordTxMeta(txid, clientTimes);
    }
  } catch (err) {
    console.error('flushWrites error:', err instanceof Error ? err.message : err);
  } finally {
    flushing = false;
  }
}

async function setup() {
  await sql.unsafe(`CREATE EXTENSION IF NOT EXISTS kyber`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      type text NOT NULL,
      data jsonb NOT NULL,
      at timestamptz NOT NULL DEFAULT clock_timestamp()
    )
  `);
  await sql.unsafe(`ALTER TABLE events ADD COLUMN IF NOT EXISTS client text`);
  const [row] = await sql<{ pg: string; kyber: string }[]>`
    select split_part(current_setting('server_version'), ' ', 1) as pg,
      (select extversion from pg_extension where extname = 'kyber') as kyber
  `;
  if (row) serverInfo = { pg: row.pg, kyber: row.kyber };
}

function remember(row: EventRow, txid?: string) {
  const { client, ...pub } = row;
  recent.push({ row: pub, clientId: client ?? undefined, txid });
  const old = Date.now() - LIFETIME_MS;
  let drop = 0;
  while (drop < recent.length && (recent[drop]!.row.at < old || recent.length - drop > MAX_REPLAY)) drop++;
  if (drop) recent.splice(0, drop);
}

async function startWatch() {
  // The newest WINDOW_ROWS rows: a commit's new rows arrive as "added", and the ones the window leaves as "removed".
  const live = await sql<EventRow[]>`
    select id, type, data, client, (extract(epoch from at) * 1000)::float8 as at
    from events
    where id > (select coalesce(max(id), 0) - ${WINDOW_ROWS} from events)
    order by id
  `.watch();
  let lastId = 0;
  for (const row of live.data) {
    remember({ ...row, id: Number(row.id) });
    lastId = Math.max(lastId, Number(row.id));
  }
  void (async () => {
    try {
      for await (const batch of live.batches()) {
        const txid = batch.txids[0];
        const times = txid ? txMeta.get(txid) : undefined;
        const added: Array<{ row: Omit<EventRow, 'client'>; txid?: string; sentAt?: number; clientId?: string }> = [];
        for (const event of batch.events) {
          if (event.kind !== 'added' || Number(event.row.id) <= lastId) continue;
          const row = { ...event.row, id: Number(event.row.id) };
          lastId = row.id;
          remember(row, txid);
          const { client, ...pub } = row;
          added.push({ row: pub, txid, sentAt: client && times ? times.get(client) : undefined, clientId: client ?? undefined });
        }
        if (added.length > 0) broadcastRaw(`data: ${JSON.stringify({ kind: 'batch', now: Date.now(), events: added })}\n\n`);
      }
    } catch (err) {
      console.error('watch loop ended:', err instanceof Error ? err.message : err);
      process.exit(1);
    }
  })();
}

/** Deletes rows a few seconds after their strokes have faded from every page. */
function startPruning() {
  setInterval(async () => {
    try {
      await sql`delete from events where at < clock_timestamp() - ${`${LIFETIME_MS / 1000 + 5} seconds`}::interval`;
    } catch (err) {
      console.error('prune error:', err instanceof Error ? err.message : err);
    }
  }, PRUNE_INTERVAL_MS).unref();
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function main() {
  await setup();
  await startWatch();
  startPruning();
  setInterval(() => void flushWrites(), FLUSH_INTERVAL_MS).unref();
  setInterval(broadcastCursors, CURSOR_INTERVAL_MS).unref();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/demo/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...serverInfo, subscribers: clients.size }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/demo/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      clients.add(res);
      const old = Date.now() - LIFETIME_MS;
      const replay = recent.filter((r) => r.row.at >= old);
      res.write(`data: ${JSON.stringify({ kind: 'replay', now: Date.now(), events: replay })}\n\n`);
      broadcastStatus();
      req.on('close', () => {
        clients.delete(res);
        broadcastStatus();
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/demo/events') {
      const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'local').split(',')[0]!.trim();
      try {
        const body = (await readJson(req)) as { events?: unknown[]; sentAt?: number; clientId?: unknown };
        const clientId = typeof body.clientId === 'string' && /^[\w-]{1,24}$/.test(body.clientId) ? body.clientId : 'anon';
        const raw = Array.isArray(body.events) ? body.events.slice(0, 60) : [];
        const valid: IncomingEvent[] = [];
        let limited = false;
        for (const e of raw as Array<{ type?: unknown; data?: unknown }>) {
          if (!e || typeof e.type !== 'string' || !e.data || typeof e.data !== 'object') continue;
          const data = clean(e.type, e.data as Record<string, unknown>);
          if (!data) continue;
          updatePresence(clientId, e.type, data);
          if (!STORED_TYPES.has(e.type as EventType)) continue;
          if (!allowIp(ip)) {
            limited = true;
            continue;
          }
          valid.push({ type: e.type as EventType, data, clientId });
        }
        if (valid.length > 0) {
          pending.push({ events: valid, sentAt: typeof body.sentAt === 'number' ? body.sentAt : Date.now(), clientId });
        }
        res.writeHead(limited ? 429 : 204).end();
      } catch {
        res.writeHead(400).end();
      }
      return;
    }

    res.writeHead(404).end();
  });

  server.listen(PORT, HOST, () => {
    console.log(
      `Kyber drawing demo server listening on http://${HOST}:${PORT} (Postgres ${serverInfo.pg}, kyber ${serverInfo.kyber})`,
    );
  });
}

void main();
