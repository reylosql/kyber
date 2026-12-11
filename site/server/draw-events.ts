/**
 * `POST /api/draw/events` in the site's own Vite server, dev and preview alike, for the drawing app at /draw: each
 * batch it sends becomes rows of `events` in the demo's database, which `draw/watch.ts` prints as Postgres commits
 * them. The production site has no such endpoint, so there the app draws and sends nowhere.
 *
 * The database is `DRAW_DATABASE_URL`, else `DATABASE_URL` in `draw/.env.local`, else `draw/db.sh`'s, read again on
 * every batch, so pointing `.env.local` at another database needs no restart.
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin } from 'vite';

const DEFAULT_URL = 'postgres://postgres@127.0.0.1:57431/postgres';

export function drawEvents(siteRoot: string): Plugin {
  const envFile = path.join(siteRoot, 'draw/.env.local');
  const url = () => {
    if (process.env.DRAW_DATABASE_URL) return process.env.DRAW_DATABASE_URL;
    try {
      const line = readFileSync(envFile, 'utf8').match(/^DATABASE_URL=(.+)$/m);
      if (line) return line[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    } catch {}
    return DEFAULT_URL;
  };
  // kybersql as built from this checkout (`node scripts/build.mjs` in kybersql/), loaded on the first event, and a
  // client for each URL in turn: a new URL ends the last one's.
  let current: { url: string; sql: Promise<any> } | undefined;
  const client = () => {
    const want = url();
    if (current?.url !== want) {
      void current?.sql.then((sql) => sql.end()).catch(() => {});
      const sql = import(pathToFileURL(path.join(siteRoot, '../kybersql/dist/index.js')).href).then(({ default: postgres }) => postgres(want));
      current = { url: want, sql };
    }
    return current.sql;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.method !== 'POST' || req.url !== '/api/draw/events') return next();
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { events } = JSON.parse(body);
      const db = await client();
      await db`insert into events (type, data) select type, data from jsonb_to_recordset(${db.json(events)}) as e(type text, data jsonb)`;
      res.writeHead(204).end();
    } catch (error) {
      res.writeHead(503, { 'content-type': 'text/plain' }).end(`${(error as Error).message}\n`);
    }
  };

  return {
    name: 'draw-events',
    configureServer: (server) => void server.middlewares.use(handle),
    configurePreviewServer: (server) => void server.middlewares.use(handle),
  };
}
