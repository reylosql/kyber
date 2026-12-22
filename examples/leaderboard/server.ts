import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { postgres, serve } from "kybersql";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL to a Postgres database with kyber installed");

const port = Number(process.env.PORT ?? 3000);
const html = readFileSync(new URL("./index.html", import.meta.url));
const sql = postgres(url);

type Leader = { player: string; total: number };

const leaders = () => sql<Leader[]>`
  select player, sum(points)::int as total
  from scores
  group by player
  order by total desc, player
  limit 10
`;

const server = createServer((req, res) => {
  void handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(500).end("Internal error");
  });
});

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }

  if (req.method === "GET" && req.url === "/leaders") return serve(res, leaders());

  // kybersql's browser client, as index.html's import map names it, and the modules it imports: a bundler does this for an app that has one.
  const module = /^\/kybersql\/([a-z-]+)\.js$/.exec(req.url ?? "");
  if (req.method === "GET" && module) {
    const code = readFileSync(new URL(`./${module[1]}.js`, import.meta.resolve("kybersql/browser")));
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(code);
    return;
  }

  if (req.method === "POST" && req.url === "/score") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let parsed: { player?: unknown; points?: unknown };
    try {
      parsed = JSON.parse(body) as { player?: unknown; points?: unknown };
    } catch {
      res.writeHead(400).end("Invalid JSON");
      return;
    }
    const { player, points } = parsed;
    if (typeof player !== "string" || !player.trim() || typeof points !== "number" || !Number.isInteger(points)) {
      res.writeHead(400).end("Expected { player: string, points: integer }");
      return;
    }
    await sql`insert into scores (player, points) values (${player.trim()}, ${points})`;
    res.writeHead(204).end();
    return;
  }

  res.writeHead(404).end();
}

server.listen(port, "127.0.0.1", () => {
  console.log(`Leaderboard listening on http://127.0.0.1:${port}`);
});

async function shutdown() {
  server.close();
  await sql.end(); // ends every stream it serves
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
