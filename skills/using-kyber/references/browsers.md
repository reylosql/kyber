# Serving browsers

Send a live query to a browser with `sse()` or `websocket()`, and read it with `useLive()`, `watch()`, or a TanStack DB collection. They share one live query across viewers, send only row edits, and reconnect by themselves, so write no fan-out, reducer, or `EventSource` code of your own.

## Contents

- [Routes](#routes)
- [React and plain JavaScript](#react-and-plain-javascript)
- [Signed-in users](#signed-in-users)
- [Signing out](#signing-out)
- [TanStack DB](#tanstack-db)
- [tRPC and oRPC](#trpc-and-orpc)
- [Next.js](#nextjs)
- [Limits](#limits)

## Routes

`sse()` takes a fetch `Request` and returns a `Response` (Next.js, Hono's `c.req.raw`), or takes a Node `ServerResponse` and writes to it (Express, Fastify's `reply.raw` after `reply.hijack()`):

```ts
import { sse } from "kybersql";

export async function GET(req: Request) {
  return sse(req, sql<Todo[]>`select id, title from todos order by id`);
}
```

- **Return type:** Leave the handler's return type inferred. `useLive<typeof GET>` reads the rows from it, a `Response` for a 401 beside it included.
- **Several queries:** `sse(req, { todos, lists })` sends them over one connection and shows each commit at once.
- **ORMs:** Pass `sql` first: `sse(req, sql, live(db.select().from(todos)))`.
- **Options:** `throttle`, `expiresAt`, and `onError`, as the last argument. `onError` hears a query that ends. One that cannot start rejects `sse(req, ...)` instead, and the browser keeps retrying.

`websocket()` takes an accepted socket (Hono, `ws`, Bun, Deno) and the same arguments. Check the `Origin` header before accepting, and refuse with `socket.close(1008)`:

```ts
import { websocket } from "kybersql";

export function todos(socket: WebSocket) {
  return websocket(socket, sql<Todo[]>`select id, title from todos order by id`);
}
```

## React and plain JavaScript

```tsx
"use client";
import { useLive } from "kybersql/react";
import type { GET } from "./api/todos/route";

export function Todos() {
  const { data: todos, status, error } = useLive<typeof GET>("/api/todos");
  if (status === "error") return <p>Could not load ({error.status})</p>;
  if (!todos) return <p>Loading…</p>;
  return <ul>{todos.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}
```

- **Status:** `"connecting"` keeps the last `data` while the browser or its server reconnects. `"error"` is a `4xx` (or a WebSocket closed with 1008), and is final.
- **Values:** Rows arrive as JSON, so a `Date` or `bigint` column is a string, and the inferred type says so.
- **First render:** `useLive(url, { initialData: rows })` shows rows a server component already read, in its HTML too, until the first live result. `status` is `"connecting"` meanwhile. A component takes only the first `initialData` it gets, so give it a new `key` for another URL's rows.
- **URLs:** A falsy URL connects to nothing: `useLive(id && ...)`. A WebSocket URL must be absolute (`wss://...`).
- **Without React:** `const stop = watch<Todo[]>("/api/todos", render, { onStatus })` from `kybersql/browser`.

## Signed-in users

Verify the session in the route, then run the query as that user:

```ts
const user = sql.as({
  role: "authenticated",
  settings: { "request.jwt.claims": JSON.stringify(claims) },
  expiresAt: claims.exp,
});
return sse(req, user<Todo[]>`select id, title from todos order by id`);
```

A same-origin cookie is sent by itself. For a token, pass `headers` as a function, which is called again at each reconnect: `useLive(url, { headers: async () => ({ authorization: ... }) })`. A browser cannot send headers on a WebSocket.

## Signing out

Load a new page on sign-out with `window.location.replace("/sign-in")`. `redirect()` and `router.push()` keep the page's connections, and the next person to sign in could see the last person's rows.

## TanStack DB

```ts
import { createCollection } from "@tanstack/react-db";
import { kyberCollectionOptions } from "kybersql/tanstack-db";

export const todos = createCollection(
  kyberCollectionOptions<typeof GET>({
    url: "/api/todos",
    getKey: (todo) => todo.id,
    onInsert: ({ transaction }) => {
      return addTodos(transaction.mutations.map((m) => m.modified)); // resolves to { txid }
    },
  }),
);
```

- **Writes:** Return `pg_current_xact_id()::text` as `txid` from the endpoint, so the write settles without asking for the list again. Under row-level security every write makes one small request either way.
- **Several rows:** One `insert()` can carry several mutations. Save them all, never `mutations[0]` alone.
- **Lost connection:** `status` stays `"ready"`. `health?.hasErrors` from `useLiveQuery()` says the rows may be out of date.
- **Failures:** A handler that throws rolls the row back. Catch it with `todos.insert(row).when("settled").catch(...)`.

## tRPC and oRPC

Return `generator(query, { signal })` from a subscription, and always pass the `signal`. It sends the whole result on each change, so use `sse()` for long lists.

## Next.js

Keep the client on `globalThis`, since `next dev` runs the file again after each edit:

```ts
import { postgres, type Sql } from "kybersql";

const shared = globalThis as { sql?: Sql };

export const sql = (shared.sql ??= postgres(process.env.DATABASE_URL!));
```

- **Server-rendered rows:** In the page, `await connection()` (from `next/server`), read the rows with the route's query as the same user, and pass them to the client component as `initialData`. `Date` and `bigint` columns need no conversion. Wrap `bytea` in `new Uint8Array()`. Without `connection()` or `cookies()`, Next.js reads the rows once at build time.
- **WebSockets:** A route cannot accept one. Run `websocket()` from a server of its own.
- **Shutdown:** `next start` does not exit while a live page is open. Call `await sql.end()`, then `process.exit()`, on `SIGTERM` and `SIGINT` from `instrumentation.ts`.

## Limits

- **Six connections:** Over HTTP/1.1 (`next dev` and `next start` included), a browser opens six connections to a site across all its tabs, and each live URL in each tab holds one. At six, every other request waits. Serve a page's queries from one route, and put an HTTP/2 proxy in front in production.
- **Per-user queries:** Each `sql.as()` identity is a live query of its own. Serve a big shared room as one shared role after checking membership.
