# Draw

A shared canvas everyone draws on at once, live at [draw.kybersql.com](https://draw.kybersql.com). Tail the live query powering every browser:

```sh
curl -N https://draw.kybersql.com/api/demo/stream
```

## Running it

Point the app at a Postgres database with Kyber installed, then start the server and Vite dev server:

```sh
nub install -C ../../kybersql
nub install
echo "DATABASE_URL='postgres://…'" > .env.local
nub run server
nub run dev
```

On startup, the server creates four tables:

- `strokes` — one row per finished stroke.
- `draw_frames` — one tracked unlogged row per Draw server, holding the latest batch of pen movements.
- `events` — a rolling log of visitor actions (newest 5,000 rows kept).
- `blocks` — visitors whose drawing is dropped.

The `tail-prod.ts` script prints each new event as Postgres commits it and ignores pruned rows:

```ts title="tail-prod.ts"
import { postgres } from "kybersql"; // augmented postgres.js

interface Event {
  type: string;
  data: any;
}

const sql = postgres(process.env.DATABASE_URL); // driver


const events = sql<Event[]>`select type, data from events order by id`

console.log("Streaming events from draw.kybersql.com...");
for await (const e of await events.watch()) { // live change stream!
  if (e.kind === "added") console.log(e.row.type, e.row.data);
}
```

Run it alongside the page:

```sh
nub run tail
```

To clear the canvas for everyone, run this with the database URL:

```sh
nub run clear
```

To block a visitor, pass the name on their cursor:

```sh
nub run block c_1a2b3c4d
```

Nobody else sees anything they draw, even after a reload, since the block covers their IP address too. They still see their own strokes. Delete their row from `blocks` to let them back in.

## How it works

| File | What it does |
| --- | --- |
| `server.ts` | Writes new movements, finished strokes and the event log in one statement. Watches `draw_frames`, `strokes` and `blocks` and sends updates in live files and over SSE. |
| `src/canvas.ts` | Renders incoming events onto a `<canvas>` and streams this visitor's own pointer samples. |
| `src/main.ts` | Page UI: color palette, stroke widths, peer cursors, and <kbd>D</kbd> to draw. |
| `src/world.ts` | Shared validation rules for bounds, colors, and stroke widths. |

Key implementation details:

- **Centered coordinates.** Points are stored as pixel offsets from the canvas center, so wider screens simply reveal more of the canvas.
- **Moving around.** With `roam: true`, two fingers, the wheel or a held <kbd>Space</kbd> pan the canvas, and a pinch zooms. Arrows at the edge point to visitors out of view.
- **A feed in files.** Pages read live updates from `/api/demo/live/<n>.bin`, ten seconds each, as the server writes them. Every page gets the same bytes, so a CDN can send one copy to many viewers. New visitors start from `/api/demo/start/<n>.bin`, the 60 seconds of strokes before that file.
- **Fading strokes.** Strokes fade out after 60 seconds and are deleted a few seconds later.
- **Smooth cursor playback.** Each position keeps the time the visitor's browser sampled it. A position can move the cursor and leave ink at once. Other browsers play both back on that clock, slightly behind real time.
- **Busy canvases.** Pages see up to 64 hovering cursors, plus everyone drawing. When more visitors move at once, pages send larger batches less often.
- **One frame at a time.** Every 50 ms, the server checks whether its last frame has come back through the live query. Only then does it replace its row in `draw_frames` with the movements that arrived since. The table is unlogged; `kyber.track` lets live queries watch it anyway.
- **Finished strokes.** A second live query brings back the strokes finished by earlier servers, including one still running during an upgrade. Clearing the canvas changes the frame generation and deletes the strokes together so a pending frame can't paint over the clear.

To deploy, build the frontend and bundled server, then run the server under a restarting supervisor:

```sh
nub run build
node dist-server/server.js
```

By default, a live query may use 10% of its Kyber worker's time, which delays cursors as more people join. On a Postgres that only runs Draw, lift that limit:

```sql
alter system set kyber.rerun_max_share = 100;
select pg_reload_conf();
```

Set it on the standby as well if live queries run there. The server exits on unrecoverable errors. Connected browsers reconnect automatically and replay the last 60 seconds.
