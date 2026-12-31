# Callsheet

A film crew's day board, live on every screen. Next.js, Postgres, and [kybersql](https://kybersql.com/docs).

## Run it

Start Postgres with the Kyber extension, in Docker:

```sh
docker run -d --name kyber -p 5432:5432 -e POSTGRES_PASSWORD=postgres ghcr.io/reylosql/kyber:18
```

Then run the app, with Node 24 or later and [nub](https://nubjs.com). `db:setup` makes the `callsheet` database, and builds it again each time you run it:

```sh
cd examples/nextjs
nub -C ../../kybersql install && nub -C ../../kybersql run build
nub install
cp .env.example .env.local   # both URLs point at that container
nub run db:setup
nub run dev   # or: nub run build && nub run start
```

Open <http://localhost:3500> and pick a person. Be somebody else in a second browser, or in a private window.

Keep to one tab for each person. A tab holds two connections, and a third while a job is open. Over HTTP/1.1 a browser opens six to a site, and once they're all held, nothing saves. [An HTTP/2 proxy](https://kybersql.com/docs/recipes/nextjs#open-connections) lifts that.

## Things to try

Ines sees every crew. Mateo sees catering only, because row-level security decides what each query returns.

- Drag a job as one person and watch it move for the others.
- Open the same job twice. Each side says who else is looking, and the notes are live.
- As Ines, open **Edit crews** and take somebody off a crew. Its jobs leave their board.
- Stop Postgres, or the app's server. The page says it is reconnecting, then catches up with whatever it missed.

Changes made outside the app show up too:

```sh
docker exec kyber psql -U postgres callsheet \
  -c "update jobs set status = 'done' where title like 'Charge the%'"
```

## Where each function is used

| Function | File | What it does here |
| --- | --- | --- |
| `sse()` | `app/api/home/route.ts` | Six queries on one connection: crews, people, the feed, your counts |
| `sse()` | `app/api/jobs/route.ts` | The board's list of jobs |
| `websocket()` | `lib/presence.ts` | Who has the board open, and which job they are on |
| `generator()` | `lib/trpc-server.ts` | A job's notes, as a tRPC subscription |
| `useLive()` | `lib/use-home.ts`, `lib/use-presence.ts` | Reads the home route and the presence socket in React |
| `watch()` | `lib/tab-badge.ts` | The tab's title and icon, with no React |
| `kyberCollectionOptions()` | `lib/jobs.ts` | The board as a TanStack DB collection, with optimistic writes |

A WebSocket needs a server of its own, since a Next.js route can't accept one. `server.ts` runs both on one port.

## Signing in

There are no passwords, so the server listens on `127.0.0.1` alone. Picking a person sets a cookie holding a signed JWT, and `lib/session.ts` turns it into the Postgres role every query runs as. The policies are in `db/schema.sql`.
