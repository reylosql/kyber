/**
 * Shared multi-visitor live demo server for Kyber's homepage.
 *
 * Connects to a real Postgres database with `CREATE EXTENSION kyber`, opens three live `.watch()`
 * subscriptions via `kybersql` using `for await (const event of live)`, and fans every real
 * Postgres WAL event out to all connected visitors over Server-Sent Events (`/api/demo/stream`).
 *
 * Usage:
 *   DEMO_DATABASE_URL=postgres://... node site/server/demo.ts
 */
import http from 'node:http';
import postgres from '../../kybersql/src/index.ts';
import type { LiveQuery, RowEvent } from '../../kybersql/src/index.ts';

type ScenarioId = 'index' | 'group' | 'rls';

interface TodoRow {
  id: number;
  owner: 'ada' | 'bob';
  title: string;
  done: boolean;
}

interface WatchedTodo {
  id: number;
  title: string;
  done: boolean;
}

interface OwnerCountRow {
  owner: string;
  open: number;
}

interface StreamEvent {
  seq: number;
  scenario: ScenarioId;
  kind: 'added' | 'changed' | 'removed' | 'skipped';
  txids: string[];
  newIndex?: number;
  oldIndex?: number;
  row?: Record<string, unknown>;
  previous?: Record<string, unknown>;
  reason?: string;
  actor?: string;
  at: number;
}

const DATABASE_URL = process.env.DEMO_DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Missing DEMO_DATABASE_URL (Postgres URL with `CREATE EXTENSION kyber`).');
  process.exit(1);
}

const PORT = Number(process.env.DEMO_PORT ?? 3415);
const HOST = process.env.DEMO_HOST ?? '127.0.0.1';
const MAX_ROWS = 10;
const SEED_ROWS: Omit<TodoRow, 'id'>[] = [
  { owner: 'ada', title: 'Write the docs', done: false },
  { owner: 'ada', title: 'Index owner column', done: true },
  { owner: 'bob', title: 'Tune shared_buffers', done: false },
];

const sql = postgres(DATABASE_URL, { max: 8 });
const clients = new Set<http.ServerResponse>();
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const recentTxActors = new Map<string, string>();
const history: Record<ScenarioId, StreamEvent[]> = { index: [], group: [], rls: [] };
const skippedCounts: Record<ScenarioId, number> = { index: 0, group: 0, rls: 0 };
let eventSeq = 0;

function recordActor(txid: string, actor: string) {
  recentTxActors.set(txid, actor);
  if (recentTxActors.size > 200) {
    const first = recentTxActors.keys().next().value;
    if (first) recentTxActors.delete(first);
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

function pushEvent(ev: Omit<StreamEvent, 'seq' | 'at'>) {
  const full: StreamEvent = { ...ev, seq: ++eventSeq, at: Date.now() };
  history[ev.scenario].unshift(full);
  if (history[ev.scenario].length > 30) history[ev.scenario].pop();
  return full;
}

async function setupSchema() {
  await sql.unsafe(`CREATE EXTENSION IF NOT EXISTS kyber`);
  await sql.unsafe(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kyber_demo_viewer') THEN
        CREATE ROLE kyber_demo_viewer NOLOGIN;
      END IF;
    END $$;
  `);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS demo_todos (
      id serial PRIMARY KEY,
      owner text NOT NULL CHECK (owner IN ('ada', 'bob')),
      title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 48),
      done boolean NOT NULL DEFAULT false
    );
    CREATE INDEX IF NOT EXISTS demo_todos_owner_idx ON demo_todos (owner);
    ALTER TABLE demo_todos ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS demo_todos_owner_policy ON demo_todos;
    CREATE POLICY demo_todos_owner_policy ON demo_todos
      FOR SELECT TO kyber_demo_viewer
      USING (owner = current_setting('app.user', true));
    GRANT USAGE ON SCHEMA public TO kyber_demo_viewer;
    GRANT SELECT ON demo_todos TO kyber_demo_viewer;
  `);

  const existing = await sql<{ count: string }[]>`select count(*)::text as count from demo_todos`;
  if (Number(existing[0]?.count ?? 0) === 0) {
    for (const row of SEED_ROWS) {
      await sql`insert into demo_todos (owner, title, done) values (${row.owner}, ${row.title}, ${row.done})`;
    }
  }
}

async function readTable(): Promise<TodoRow[]> {
  return sql<TodoRow[]>`select id, owner, title, done from demo_todos order by id`;
}

function checkRate(ip: string): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    rateBuckets.set(ip, { count: 1, resetAt: now + 10_000 });
    return true;
  }
  if (bucket.count >= 25) return false;
  bucket.count += 1;
  return true;
}

function sanitizeTitle(input: unknown): string {
  const clean = String(input ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, 44);
  return clean || 'Ship live queries';
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
      if (body.length > 4096) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? (JSON.parse(body) as Record<string, unknown>) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

await setupSchema();

const indexLive = await sql<WatchedTodo[]>`
  select id, title, done from demo_todos where owner = ${'ada'} order by id
`.watch({ key: (t) => t.id });

const groupLive = await sql<OwnerCountRow[]>`
  select owner, count(*)::int as open from demo_todos where not done group by owner order by owner
`.watch({ key: (r) => r.owner });

const asAda = sql.as({ role: 'kyber_demo_viewer', settings: { 'app.user': 'ada' } });
const rlsLive = await asAda<WatchedTodo[]>`
  select id, title, done from demo_todos order by id
`.watch({ key: (t) => t.id });

const watches: Record<ScenarioId, LiveQuery<any[]>> = {
  index: indexLive,
  group: groupLive,
  rls: rlsLive,
};

function snapshotPayload(table: TodoRow[]) {
  return {
    type: 'snapshot',
    visitors: clients.size,
    table,
    scenarios: {
      index: {
        data: [...indexLive.data],
        runCount: indexLive.runCount,
        skipped: skippedCounts.index,
        events: history.index,
      },
      group: {
        data: [...groupLive.data],
        runCount: groupLive.runCount,
        skipped: skippedCounts.group,
        events: history.group,
      },
      rls: {
        data: [...rlsLive.data],
        runCount: rlsLive.runCount,
        skipped: skippedCounts.rls,
        events: history.rls,
      },
    },
  };
}

function pump(scenario: ScenarioId, live: LiveQuery<any[]>) {
  void (async () => {
    for await (const event of live as AsyncIterable<RowEvent<Record<string, unknown>>>) {
      const txid = event.txids[event.txids.length - 1];
      const actor = txid ? recentTxActors.get(txid) : undefined;
      const recorded = pushEvent({
        scenario,
        kind: event.kind,
        txids: event.txids,
        row: event.row,
        previous: event.kind === 'changed' ? event.previous : undefined,
        newIndex: event.kind === 'removed' ? undefined : event.newIndex,
        oldIndex: event.kind === 'added' ? undefined : event.oldIndex,
        actor,
      });
      const table = await readTable();
      broadcast({
        type: 'event',
        scenario,
        event: recorded,
        data: [...live.data],
        runCount: live.runCount,
        skipped: skippedCounts[scenario],
        table,
      });
    }
  })().catch((err) => {
    console.error(`[kyber-demo] ${scenario} watcher ended:`, err);
  });
}

pump('index', indexLive);
pump('group', groupLive);
pump('rls', rlsLive);

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/api/demo/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, visitors: clients.size }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/demo/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    clients.add(res);
    const table = await readTable();
    res.write(`data: ${JSON.stringify(snapshotPayload(table))}\n\n`);
    broadcast({ type: 'visitors', visitors: clients.size });

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(ping);
      }
    }, 20_000);

    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
      broadcast({ type: 'visitors', visitors: clients.size });
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/demo/mutate') {
    const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'local').split(',')[0]!.trim();
    if (!checkRate(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Rate limit exceeded. Wait a few seconds.' }));
      return;
    }

    try {
      const body = await readJson(req);
      const action = String(body.action ?? '');
      const actor = String(body.actor ?? '').slice(0, 32) || undefined;
      const beforeRuns: Record<ScenarioId, number> = {
        index: indexLive.runCount,
        group: groupLive.runCount,
        rls: rlsLive.runCount,
      };
      let txid: string | undefined;
      let mutatedOwner: 'ada' | 'bob' | undefined;

      if (action === 'toggle') {
        const id = Number(body.id);
        if (!Number.isInteger(id)) throw new Error('Invalid id');
        const rows = await sql<{ txid: string; owner: 'ada' | 'bob' }[]>`
          update demo_todos set done = not done where id = ${id}
          returning pg_current_xact_id()::text as txid, owner
        `;
        txid = rows[0]?.txid;
        mutatedOwner = rows[0]?.owner;
      } else if (action === 'add') {
        const owner: 'ada' | 'bob' = body.owner === 'bob' ? 'bob' : 'ada';
        const title = sanitizeTitle(body.title);
        const countRows = await sql<{ c: number }[]>`select count(*)::int as c from demo_todos`;
        if ((countRows[0]?.c ?? 0) >= MAX_ROWS) {
          await sql`
            delete from demo_todos
            where id = (select id from demo_todos order by id asc limit 1)
          `;
        }
        const rows = await sql<{ txid: string }[]>`
          insert into demo_todos (owner, title, done) values (${owner}, ${title}, false)
          returning pg_current_xact_id()::text as txid
        `;
        txid = rows[0]?.txid;
        mutatedOwner = owner;
      } else if (action === 'delete') {
        const id = Number(body.id);
        if (!Number.isInteger(id)) throw new Error('Invalid id');
        const rows = await sql<{ txid: string; owner: 'ada' | 'bob' }[]>`
          delete from demo_todos where id = ${id}
          returning pg_current_xact_id()::text as txid, owner
        `;
        txid = rows[0]?.txid;
        mutatedOwner = rows[0]?.owner;
      } else if (action === 'reset') {
        const rows = await sql.begin(async (tx) => {
          await tx`delete from demo_todos`;
          for (const row of SEED_ROWS) {
            await tx`insert into demo_todos (owner, title, done) values (${row.owner}, ${row.title}, ${row.done})`;
          }
          return tx<{ txid: string }[]>`select pg_current_xact_id()::text as txid`;
        });
        txid = rows[0]?.txid;
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown action' }));
        return;
      }

      if (txid && actor) recordActor(txid, actor);

      // Wait for all watches to decode this exact WAL transaction; any watch whose runCount did
      // not move genuinely skipped the commit at the index/RLS read-set matcher!
      if (txid) {
        await Promise.all([
          indexLive.awaitTxId(txid),
          groupLive.awaitTxId(txid),
          rlsLive.awaitTxId(txid),
        ]);
        const table = await readTable();
        for (const scenario of ['index', 'group', 'rls'] as ScenarioId[]) {
          if (watches[scenario].runCount === beforeRuns[scenario] && mutatedOwner === 'bob' && scenario !== 'group') {
            skippedCounts[scenario] += 1;
            const recorded = pushEvent({
              scenario,
              kind: 'skipped',
              txids: [txid],
              reason:
                scenario === 'index'
                  ? "owner = 'bob' outside B-tree scan range (owner = 'ada')"
                  : "owner = 'bob' excluded by RLS policy (app.user = 'ada')",
              actor,
            });
            broadcast({
              type: 'event',
              scenario,
              event: recorded,
              data: [...watches[scenario].data],
              runCount: watches[scenario].runCount,
              skipped: skippedCounts[scenario],
              table,
            });
          }
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, txid }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Bad request' }));
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`[kyber-demo] listening on http://${HOST}:${PORT} (real Postgres + kyber extension)`);
});

process.on('SIGINT', async () => {
  server.close();
  await Promise.all([indexLive.close(), groupLive.close(), rlsLive.close()]);
  await sql.end();
  process.exit(0);
});
