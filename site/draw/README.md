# Kyber drawing demo

The shared canvas at [/draw](http://127.0.0.1:3411/draw), the homepage hero's drawing at full size, writes every click, drag and the points along it, and color and width change to Postgres. `watch.ts` prints each one as Postgres commits it:

```ts title="watch.ts"
import postgres from "kybersql";

type Event =
  | { type: "clicked"; data: { x: number; y: number; color: string; width: number } }
  | { type: "drag_started"; data: { x: number; y: number; color: string; width: number } }
  | { type: "drag_moved"; data: { x: number; y: number } }
  | { type: "drag_ended"; data: { x: number; y: number } }
  | { type: "color_changed"; data: { color: string } }
  | { type: "width_changed"; data: { width: number } };

const sql = postgres(process.env.DATABASE_URL);
const events = await sql<Event[]>`select type, data from events order by id`.watch();

for await (const e of events) {
  if (e.kind === "added") console.log(e.row.type, e.row.data);
}
```

`server/demo.ts` takes every page's events at `/api/demo/events`, writes them to `events` in `DEMO_DATABASE_URL`'s database, and streams each commit back to every page at `/api/demo/stream`, which `curl -N` tails too. A stroke fades after 60 s, and the server deletes its rows a few seconds later. The site's Vite server proxies `/api/demo` to `DEMO_PROXY_TARGET`, `http://127.0.0.1:3415` by default.

## Setup

On a Kyberbase box, mint a credential for a database named `draw`, put its URL in `.env.local`, which git ignores, and create the table:

```sh
nub install
echo "DATABASE_URL='$(kyberbase credential mint draw)'" > .env.local
./db.sh setup
```

Without `.env.local`, build kybersql and the extension from this checkout and start a local Postgres 18 with kyber on port 57431:

```sh
./db.sh build
./db.sh start
```

Run `./db.sh build` again whenever the checkout moves, then `./db.sh stop && ./db.sh start`. `./db.sh stop` also deletes the database.

Then start the canvas server against the same database, and point the site at it:

```sh
DEMO_DATABASE_URL="$DATABASE_URL" DEMO_PORT=3416 node ../server/demo.ts
DEMO_PROXY_TARGET=http://127.0.0.1:3416 nub run dev     # in site/
```

## Recording

The canvas is as large as fits in the window at 16:10, with its toolbar inside its top edge. A click draws a dot and logs `clicked { x, y, color, width }`. Moving 3px with the button down starts a drag instead. Holding <kbd>D</kbd> over the canvas draws as the button does, from wherever the pointer is. Every stroke fades after 60 s, and nobody can clear the canvas.

Put the app across the top half of the screen. In Chrome, that's Window › Move & Resize › Top, or <kbd>fn</kbd><kbd>⌃</kbd><kbd>↑</kbd>.

Then open the terminal beneath it:

```sh
./terminal.sh
```

That opens a separate Ghostty window, 960pt wide and centred under the canvas, with these settings:

| Setting | Value |
| --- | --- |
| Font size | 16pt, with 10% more line height |
| Size | 95 columns, 18 rows on a 1920 × 1080 screen (the rows fit the bottom half) |
| Position | Centred, 8pt below the screen's midline |
| Background | Opaque |
| Folder | This folder |

Each column is 9.5pt and each row 23pt, as measured in Ghostty 1.4 on a 2x screen. The window quits when you close it, and your other Ghostty windows keep their own settings.

In it, load the URL with `set -a; . ./.env.local; set +a` before you start recording. Then type `cat watch.ts`, then `node watch.ts`. Between takes, stop it with <kbd>⌃</kbd><kbd>C</kbd>, run `./db.sh reset`, wait for the last take's strokes to fade, and press <kbd>⌘</kbd><kbd>K</kbd> to clear the screen and scrollback. Record with <kbd>⌘</kbd><kbd>⇧</kbd><kbd>5</kbd>.
