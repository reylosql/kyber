# Leaderboard

Live top-10 leaderboard backed by a single grouped `SELECT`, streamed to browsers with `serve()` from `kybersql` and read with `live()` from `kybersql/browser`.

## What it shows

- Serving a grouped `ORDER BY ... LIMIT 10` aggregate query straight to a Node `ServerResponse` with `serve(res, leaders())` in `server.ts`.
- Sharing one Postgres subscription and one JSON encoding across every connected browser automatically.
- Subscribing in `index.html` with `live("/leaders", render)` from `kybersql/browser`, with no custom Server-Sent Events parser or reconnect loop.

## Run it

Start Postgres with `kyber` installed (for example `ghcr.io/reylosql/kyber:18`), set `DATABASE_URL`, and load the schema:

```sh
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
psql "$DATABASE_URL" -f setup.sql
```

Build the workspace `kybersql` package once (when running from this repository), install dependencies, and start the server:

```sh
nub install -C ../../kybersql && nub run -C ../../kybersql build
nub install
nub run start
```

Open `http://127.0.0.1:3000` in your browser, then submit points in the form or insert directly from `psql`:

```sh
psql "$DATABASE_URL" -c "insert into scores (player, points) values ('Jo', 25), ('Ada', 5)"
```

Every open tab updates on commit without polling.
