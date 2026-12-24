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
- `events` — a rolling log of visitor actions (newest 5,000 rows kept; sampled under load rather than a complete record of movements).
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
| `server.ts` | Writes new movements, finished strokes, and the event log in one statement. Watches `draw_frames`, `strokes`, and `blocks` and sends updates in live files and over SSE. |
| `src/canvas.ts` | Previews the local pen, sends pointer samples, and paints incoming strokes. |
| `src/history.ts` | Saves the starting picture for each live file and puts the strokes back in order as they arrive. |
| `src/main.ts` | Page UI: color palette, stroke widths, peer cursors, and <kbd>D</kbd> to draw. |
| `src/pace.ts` | Chooses when to send the next group of points and which bends to keep. |
| `src/paint.ts` | Smooths strokes, paints the watercolor wash and rim, and caches shapes. |
| `src/paper.ts` | Paints moving and finished strokes in workers when the browser supports it. |
| `src/wet.ts` | Gives other visitors' moving pens their own layer on busy canvases. |
| `src/world.ts` | Shared limits for coordinates, colors, stroke widths, and crowd size. |

Key implementation details:

- **Centered coordinates.** Points are stored as pixel offsets from the canvas center, so wider screens simply reveal more of the canvas.
- **Moving around.** With `roam: true`, two fingers, the wheel or a held <kbd>Space</kbd> pan the canvas, and a pinch zooms. Arrows at the edge point to visitors out of view.
- **Live files.** Pages read `/api/demo/live/<n>.bin` as the server writes it. A CDN can serve one copy to many viewers. In a rush, the server gives newcomers separate file names for their first two files, with the same bytes.
- **Joining.** A page asks for `/api/demo/start/<n>.bin?paths` to get the picture at the start of the file. Open pens and recent ink come first. On a busy canvas, the page catches up with the live file before asking for older strokes. Two pictures can share a file of finished strokes if the lines and their order match.
- **Fading strokes.** Strokes fade out after 60 seconds and are deleted a few seconds later.
- **Playback.** Your own pen draws immediately. Other visitors see your ink through a Postgres live query. Each point keeps the time your browser sampled it, so their pages can play the line back even if many points arrive together.
- **Busy canvases.** Up to 64 hovering cursors are visible. Once more than 40 visitors are drawing, pages stop sending hover-only updates, show up to eight names, and keep drawing everyone's ink. A slower screen can show just four names and use a simpler brush.
- **Longer waits.** Pages send larger groups of points as the crowd grows. They keep bends in preference to straight sections. Other pens can appear later and in less detail. The server can still reject movements at its limits. Older pages see only the last point of a packed run.
- **One frame at a time.** The server checks every 50 ms (up to 200 ms on busy canvases) whether the last frame came back through the live query. Only then does it replace its row in `draw_frames`. The table is unlogged. `kyber.track()` lets live queries watch it anyway.
- **Finished strokes.** A new server watches the IDs of earlier strokes and reads their points through live queries in batches. Clearing the canvas changes the frame generation and deletes the strokes together, so a pending frame can't paint over the clear.

## Deploying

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
