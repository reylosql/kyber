import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { setTimeout } from "node:timers/promises";
import { websocket } from "kybersql";
import type { WebSocket } from "ws";
import { asPerson, readSession, type Claims } from "./session.ts";
import { sql } from "./sql.ts";
import type { Presence } from "./types.ts";

/** Who has the board open, and which job each of them is looking at, where it's one you can see. */
export function presence(socket: WebSocket, claims: Claims) {
  const user = asPerson(claims);
  return websocket(socket, user<Presence[]>`
    select tab_id, person_id, case when job_id in (select id from jobs) then job_id end as job_id
    from presence order by tab_id
  `);
}

/** One open tab: its row lasts exactly as long as its socket. */
export async function onPresenceSocket(socket: WebSocket, req: IncomingMessage) {
  const url = new URL(req.url!, "http://localhost");
  const tab = url.searchParams.get("tab") ?? "";

  // A browser sends cookies with a WebSocket from any site, so check which site this one is.
  const origin = req.headers.origin && new URL(req.headers.origin).host;
  if (origin !== req.headers.host) return socket.close(1008, "wrong origin");

  const claims = await readSession(req.headers.cookie);
  if (!claims) return socket.close(1008, "sign in first");
  if (!/^[0-9a-f-]{36}$/.test(tab)) return socket.close(1008, "bad tab id");
  if (socket.readyState !== socket.OPEN) return; // It closed meanwhile, and "close" won't be said again.

  // A tab that reconnects keeps its id, and its old socket may close after the new one has opened.
  // The socket's own id stops that late close from deleting the new socket's row.
  const id = randomUUID();
  let gone = false;
  // A Postgres crash empties an unlogged table, and the socket stays open right through one, so
  // nothing says when to write the row again. Try every few seconds: mostly it's still there.
  const again = setInterval(() => {
    const user = asPerson(claims);
    user`
      insert into presence (tab_id, socket_id, person_id) values (${tab}, ${id}, ${claims.sub})
      on conflict do nothing
    `.catch(() => {}); // Postgres is away: the next turn will do.
  }, 5000);
  socket.on("close", () => {
    gone = true;
    clearInterval(again);
    void leave(id);
  });

  await asPerson(claims)`
    insert into presence (tab_id, socket_id, person_id) values (${tab}, ${id}, ${claims.sub})
    on conflict (tab_id) do update set socket_id = excluded.socket_id
  `;
  if (gone) return leave(id);
  await presence(socket, claims);
}

/** Keeps trying: a tab closed while Postgres was away would otherwise look present forever. */
async function leave(socketId: string) {
  for (;;) {
    try {
      await sql`delete from presence where socket_id = ${socketId}`;
      return;
    } catch {
      await setTimeout(1000);
    }
  }
}

/** Rows a server that crashed left behind. */
export async function clearPresence() {
  await sql`delete from presence`;
}
