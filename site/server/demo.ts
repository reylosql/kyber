/**
 * Shared multi-visitor live drawing demo server for Kyber's homepage.
 *
 * Connects to Postgres with `CREATE EXTENSION kyber`, batches incoming canvas writes across all
 * connected visitors into one multi-row INSERT every 30 ms (coalescing cursor moves per visitor),
 * holds one shared `sql.watch()` subscription, and fans out pre-serialized SSE batches to all
 * connected browsers (supporting 10,000+ concurrent viewers with backpressure).
 *
 * Usage:
 *   DEMO_DATABASE_URL=postgres://... node site/server/demo.ts
 */
import http from 'node:http';
import postgres from '../../kybersql/src/index.ts';

type EventType =
  | 'drag_started'
  | 'cursor_moved'
  | 'drag_ended'
  | 'color_changed'
  | 'width_changed'
  | 'canvas_cleared';

interface IncomingEvent {
  type: EventType;
  data: Record<string, number | string>;
  clientId: string;
}

interface DrawEventRow {
  id: number;
  type: EventType;
  data: Record<string, number | string>;
}

interface QueuedBatch {
  events: IncomingEvent[];
  sentAt: number;
  clientId: string;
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
const MAX_STORED_ROWS = 2000;
const MAX_SOCKET_BACKLOG = 64 * 1024;
const ALLOWED_TYPES = new Set<EventType>([
  'drag_started',
  'cursor_moved',
  'drag_ended',
  'color_changed',
  'width_changed',
  'canvas_cleared',
]);

const sql = postgres(DATABASE_URL, { max: 8 });
const clients = new Set<http.ServerResponse>();
const recentRows: Array<{ row: DrawEventRow; txid?: string; clientId?: string }> = [];
const txMeta = new Map<string, Map<string, number>>();
const rateBuckets = new Map<string, { tokens: number; at: number }>();

let pending: QueuedBatch[] = [];
let flushing = false;
let serverInfo = { pg: '', kyber: '' };

function allowIp(ip: string): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) ?? { tokens: 120, at: now };
  const elapsed = (now - bucket.at) / 1000;
  bucket.tokens = Math.min(120, bucket.tokens + elapsed * 45);
  bucket.at = now;
  if (bucket.tokens < 1) {
    rateBuckets.set(ip, bucket);
    return false;
  }
  bucket.tokens -= 1;
  rateBuckets.set(ip, bucket);
  if (rateBuckets.size > 20_000) {
    const first = rateBuckets.keys().next().value;
    if (first) rateBuckets.delete(first);
  }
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

/** Flush queued browser writes as ONE batched multi-row INSERT, coalescing cursor_moved per client. */
async function flushWrites() {
  if (flushing || pending.length === 0) return;
  flushing = true;
  const batches = pending;
  pending = [];

  try {
    const ordered: Array<{ type: EventType; data: Record<string, number | string> }> = [];
    const lastCursorSlot = new Map<string, number>();
    const clientTimes = new Map<string, number>();

    for (const b of batches) {
      if (b.clientId && typeof b.sentAt === 'number') {
        clientTimes.set(b.clientId, b.sentAt);
      }
      for (const ev of b.events) {
        const cleanData: Record<string, number | string> = { ...ev.data, c: ev.clientId };
        if (ev.type === 'cursor_moved') {
          const prevIdx = lastCursorSlot.get(ev.clientId);
          if (prevIdx !== undefined) {
            ordered[prevIdx] = { type: ev.type, data: cleanData };
          } else {
            lastCursorSlot.set(ev.clientId, ordered.length);
            ordered.push({ type: ev.type, data: cleanData });
          }
        } else {
          lastCursorSlot.delete(ev.clientId);
          ordered.push({ type: ev.type, data: cleanData });
        }
      }
    }

    const capped = ordered.slice(-MAX_EVENTS_PER_FLUSH);
    if (capped.length > 0) {
      const rows = await sql<{ txid: string }[]>`
        insert into demo_draw_events (type, data)
        select type, data from jsonb_to_recordset(${sql.json(capped)}) as e(type text, data jsonb)
        returning pg_current_xact_id()::text as txid
      `;
      const txid = rows[0]?.txid;
      if (txid && clientTimes.size > 0) {
        recordTxMeta(txid, clientTimes);
      }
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
    CREATE TABLE IF NOT EXISTS demo_draw_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      type text NOT NULL,
      data jsonb NOT NULL,
      at timestamptz NOT NULL DEFAULT clock_timestamp()
    )
  `);
  const [row] = await sql<{ pg: string; kyber: string }[]>`
    select split_part(current_setting('server_version'), ' ', 1) as pg, kyber.version() as kyber
  `;
  if (row) serverInfo = { pg: row.pg, kyber: row.kyber };

  const initial = await sql<DrawEventRow[]>`
    select id, type, data from (
      select id, type, data from demo_draw_events order by id desc limit 200
    ) t order by id asc
  `;
  for (const r of initial) {
    const cid = typeof r.data?.c === 'string' ? r.data.c : undefined;
    const { c: _drop, ...publicData } = r.data;
    recentRows.push({ row: { id: r.id, type: r.type, data: publicData }, clientId: cid });
  }
}

async function startWatch() {
  const live = await sql.watch<DrawEventRow[]>`
    select id, type, data from demo_draw_events order by id
  `;
  void (async () => {
    try {
      for await (const batch of live.batches()) {
        const added: Array<{
          row: DrawEventRow;
          txid?: string;
          sentAt?: number;
          clientId?: string;
        }> = [];
        const txid = batch.txids[0];
        const times = txid ? txMeta.get(txid) : undefined;

        for (const event of batch.events) {
          if (event.kind !== 'added') continue;
          const cid = typeof event.row.data?.c === 'string' ? event.row.data.c : undefined;
          const { c: _drop, ...publicData } = event.row.data;
          const cleanRow: DrawEventRow = { id: event.row.id, type: event.row.type, data: publicData };

          recentRows.push({ row: cleanRow, txid, clientId: cid });
          if (recentRows.length > 250) recentRows.shift();

          added.push({
            row: cleanRow,
            txid,
            sentAt: cid && times ? times.get(cid) : undefined,
            clientId: cid,
          });
        }

        if (added.length > 0) {
          broadcastRaw(`data: ${JSON.stringify({ kind: 'batch', events: added })}\n\n`);
        }
      }
    } catch (err) {
      console.error('watch loop ended:', err instanceof Error ? err.message : err);
      process.exit(1);
    }
  })();
}

/** Periodically trim old rows so the demo database stays small indefinitely. */
function startPruning() {
  setInterval(async () => {
    try {
      await sql`
        delete from demo_draw_events
        where id < (
          select coalesce(max(id), 0) - ${MAX_STORED_ROWS} from demo_draw_events
        )
      `;
    } catch {
      // ignore transient pruning errors
    }
  }, 30_000).unref();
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
      // Send initial snapshot of recent strokes since the last canvas_cleared.
      let startIdx = 0;
      for (let i = recentRows.length - 1; i >= 0; i--) {
        if (recentRows[i]!.row.type === 'canvas_cleared') {
          startIdx = i + 1;
          break;
        }
      }
      const replay = recentRows.slice(startIdx);
      if (replay.length > 0) {
        res.write(`data: ${JSON.stringify({ kind: 'replay', events: replay })}\n\n`);
      }
      broadcastStatus();
      req.on('close', () => {
        clients.delete(res);
        broadcastStatus();
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/demo/events') {
      const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'local').split(',')[0]!.trim();
      if (!allowIp(ip)) {
        res.writeHead(429).end();
        return;
      }
      try {
        const body = (await readJson(req)) as {
          events?: Array<{ type: string; data: Record<string, unknown> }>;
          sentAt?: number;
          clientId?: string;
        };
        const clientId =
          typeof body.clientId === 'string' && body.clientId.length <= 24 ? body.clientId : 'anon';
        const raw = Array.isArray(body.events) ? body.events.slice(0, 60) : [];
        const valid: IncomingEvent[] = [];
        for (const e of raw) {
          if (!e || typeof e.type !== 'string' || !ALLOWED_TYPES.has(e.type as EventType)) continue;
          if (!e.data || typeof e.data !== 'object') continue;
          const clean: Record<string, number | string> = {};
          for (const [k, v] of Object.entries(e.data)) {
            if (typeof v === 'number' && Number.isFinite(v)) clean[k] = Math.round(v);
            else if (typeof v === 'string' && v.length <= 32) clean[k] = v;
          }
          valid.push({ type: e.type as EventType, data: clean, clientId });
        }
        if (valid.length > 0) {
          pending.push({
            events: valid,
            sentAt: typeof body.sentAt === 'number' ? body.sentAt : Date.now(),
            clientId,
          });
        }
        res.writeHead(204).end();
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
