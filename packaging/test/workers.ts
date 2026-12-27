// A Cloudflare Worker that serves live queries with the packed kybersql. workers.mjs runs it in Cloudflare's own runtime.
import { postgres, sse, websocket } from "kybersql";

interface Todo {
  id: number;
  title: string;
}

export default {
  async fetch(req: Request, env: { DATABASE_URL: string }, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    // A Worker may not use a socket another request opened, so each request has a client of its own.
    const sql = postgres(env.DATABASE_URL, { max: 1 });
    const todos = () => sql<Todo[]>`select id, title from worker_todos order by id`;
    switch (new URL(req.url).pathname) {
      case "/query": {
        const [session] = await sql`select ssl, version as tls, usename as user from pg_stat_ssl join pg_stat_activity using (pid) where pid = pg_backend_pid()`;
        const rows = await sql.begin(async (tx) => {
          await tx`insert into worker_todos values (2, 'from a Worker')`;
          return await tx<Todo[]>`select id, title from worker_todos order by id`;
        });
        ctx.waitUntil(sql.end());
        return Response.json({ session, rows });
      }
      case "/error": {
        const error = await sql`select 1 / 0`.catch((e) => e);
        ctx.waitUntil(sql.end());
        return Response.json({ code: error.code, stack: error.stack });
      }
      case "/sse":
        return sse(req, todos());
      case "/websocket": {
        const [browser, socket] = Object.values(new WebSocketPair());
        socket.accept();
        void websocket(socket, todos());
        return new Response(null, { status: 101, webSocket: browser });
      }
      default:
        return new Response(null, { status: 404 });
    }
  },
};
