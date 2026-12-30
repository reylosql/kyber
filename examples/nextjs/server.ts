// Next.js, and the WebSocket its route handlers can't accept, on one port.
import { createServer } from "node:http";
import next from "next";
import { WebSocketServer } from "ws";
import { clearPresence, onPresenceSocket } from "./lib/presence.ts";
import { sql } from "./lib/sql.ts";

const port = Number(process.env.PORT ?? 3500);
const dev = process.env.NODE_ENV !== "production";

const server = createServer();
const app = next({ dev, port, httpServer: server });
await app.prepare();
const handle = app.getRequestHandler();
const upgradeNext = app.getUpgradeHandler();

const sockets = new WebSocketServer({ noServer: true });
sockets.on("connection", (socket, req) => {
  onPresenceSocket(socket, req).catch((error) => {
    console.error("presence:", error);
    socket.close(1011);
  });
});

server.on("request", (req, res) => {
  void handle(req, res);
});
server.on("upgrade", (req, socket, head) => {
  if (!req.url?.startsWith("/live/presence")) return void upgradeNext(req, socket, head); // hot reload
  sockets.handleUpgrade(req, socket, head, (ws) => {
    sockets.emit("connection", ws, req);
  });
});

await clearPresence();
// Anybody can sign in as anybody, so only this machine can reach it.
server.listen(port, "127.0.0.1", () => {
  console.log(`Callsheet is on http://localhost:${port}`);
});

// Every open page holds a request open, and Node waits for those before it exits. Ending the client
// ends them, and the pages reconnect to the next server.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    await sql.end();
    process.exit();
  });
}
