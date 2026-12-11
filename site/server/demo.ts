/**
 * Shared multi-visitor live drawing demo server for Kyber's homepage.
 *
 * Connects to a real Postgres database with `CREATE EXTENSION kyber`, writes every canvas
 * action into `demo_draw_events`, watches `select id, type, data from demo_draw_events order by id`
 * via `kybersql`, and fans committed `RowEvent`s out over SSE (`/api/demo/stream`).
 *
 * Usage:
 *   DEMO_DATABASE_URL=postgres://... node site/server/demo.ts
 */
import http from 'node:http';
import postgres from '../../kybersql/src/index.ts';

interface DrawEventRow {
  id: number;
  type: string;
  data: Record<string, number | string>;
}

const DATABASE_URL = process.env.DEMO_DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Missing DEMO_DATABASE_URL (Postgres URL with `CREATE EXTENSION kyber`).');
  process.exit(1);
}

const PORT = Number(process.env.DEMO_PORT ?? 3415);
const HOST = process.env.DEMO_HOST ?? '127.0.0.1';
const ALLOWED_TYPES = new Set([
  'drag_started',
  'cursor_moved',
  'drag_ended',
  'color_changed',
  'width_changed',
  'canvas_cleared',
]);

const sql = postgres(DATABASE_URL, { max: 8 });
const clients = new Set<http.ServerResponse>();
const txMeta = new Map<string, { sentAt: number; clientId?: string }>();
let serverInfo = { pg: '', kyber: '' };

function recordTxMeta(txid: string, sentAt: number, clientId?: string) {
  txMeta.set(txid, { sentAt, clientId });
  if (txMeta.size > 400) {
    const first = txMeta.keys().next().value;
    if (first) txMeta.delete(first);
  }
}

function broadcast(payload: unknown) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(line);
    } catch {
      clients.delete(res);
    }
  }
}

function broadcastStatus() {
  broadcast({ kind: 'status', ...serverInfo, subscribers: clients.size });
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
}

async function startWatch() {
  const live = await sql.watch<DrawEventRow[]>`
    select id, type, data from demo_draw_events order by id
  `;
  void (async () => {
    for await (const event of live) {
      if (event.kind === 'added') {
        const txid = event.txids[0];
        const meta = txid ? txMeta.get(txid) : undefined;
        broadcast({
          kind: 'added',
          row: event.row,
          txids: event.txids,
          sentAt: meta?.sentAt,
          clientId: meta?.clientId,
        });
      }
    }
  })();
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
      });
      clients.add(res);
      broadcastStatus();
      req.on('close', () => {
        clients.delete(res);
        broadcastStatus();
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/demo/events') {
      try {
        const body = (await readJson(req)) as {
          events?: Array<{ type: string; data: Record<string, unknown> }>;
          sentAt?: number;
          clientId?: string;
        };
        const raw = Array.isArray(body.events) ? body.events.slice(0, 60) : [];
        const valid = raw.filter(
          (e) => e && typeof e.type === 'string' && ALLOWED_TYPES.has(e.type) && e.data && typeof e.data === 'object',
        );
        if (valid.length > 0) {
          const rows = await sql<{ txid: string }[]>`
            insert into demo_draw_events (type, data)
            select type, data from jsonb_to_recordset(${sql.json(valid)}) as e(type text, data jsonb)
            returning pg_current_xact_id()::text as txid
          `;
          const txid = rows[0]?.txid;
          if (txid && typeof body.sentAt === 'number') {
            recordTxMeta(txid, body.sentAt, typeof body.clientId === 'string' ? body.clientId : undefined);
          }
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
