/**
 * Shared multi-visitor live drawing demo server for Kyber's homepage.
 *
 * Connects to a real Postgres database with `CREATE EXTENSION kyber`, writes every canvas
 * event into `demo_draw_events`, watches `select id, type, data from demo_draw_events order by id`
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
  'drag started',
  'cursor moved',
  'drag ended',
  'color changed',
  'width changed',
  'canvas cleared',
]);

const sql = postgres(DATABASE_URL, { max: 8 });
const clients = new Set<http.ServerResponse>();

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
}

async function startWatch() {
  const live = await sql.watch<DrawEventRow[]>`
    select id, type, data from demo_draw_events order by id
  `;
  void (async () => {
    for await (const event of live) {
      if (event.kind === 'added') {
        broadcast({ kind: 'added', row: event.row, txids: event.txids });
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

    if (req.method === 'GET' && url.pathname === '/api/demo/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/demo/events') {
      try {
        const body = (await readJson(req)) as { events?: Array<{ type: string; data: Record<string, unknown> }> };
        const raw = Array.isArray(body.events) ? body.events.slice(0, 60) : [];
        const valid = raw.filter(
          (e) => e && typeof e.type === 'string' && ALLOWED_TYPES.has(e.type) && e.data && typeof e.data === 'object',
        );
        if (valid.length > 0) {
          await sql`
            insert into demo_draw_events (type, data)
            select type, data from jsonb_to_recordset(${sql.json(valid)}) as e(type text, data jsonb)
          `;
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
    console.log(`Kyber drawing demo server listening on http://${HOST}:${PORT}`);
  });
}

void main();
