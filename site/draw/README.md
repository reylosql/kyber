# Kyber drawing demo

The drawing app at [/draw](http://127.0.0.1:3411/draw) writes every click, drag and the points along it, color and width change, and clear to Postgres. `watch.ts` prints each one as Postgres commits it:

```ts title="watch.ts"
import postgres from "kybersql";

type Event =
  | { type: "clicked"; data: { x: number; y: number } }
  | { type: "drag_started"; data: { x: number; y: number } }
  | { type: "drag_moved"; data: { x: number; y: number } }
  | { type: "drag_ended"; data: { x: number; y: number } }
  | { type: "color_changed"; data: { color: string } }
  | { type: "width_changed"; data: { width: number } }
  | { type: "canvas_cleared"; data: {} };

const sql = postgres(process.env.DATABASE_URL);
const events = await sql<Event[]>`select type, data from events order by id`.watch();

for await (const e of events) {
  console.log(e.row.type, e.row.data);
}
```

The site's own Vite server, `nub run dev` or `nub run start`, takes the app's events at `/api/draw/events` (`server/draw-events.ts`). It writes them to `DRAW_DATABASE_URL`, else `DATABASE_URL` in `.env.local`, else the local database `./db.sh start` makes, and reads `.env.local` again on every batch. The production site has no such endpoint, so there the app draws and sends nothing.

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

## Recording

The canvas fills the window, with its toolbar inside its top edge. A click draws a dot and logs `clicked { x, y }`. Moving 3px with the button down starts a drag instead. Holding <kbd>D</kbd> over the canvas draws as the button does, from wherever the pointer is.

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

In it, load the URL with `set -a; . ./.env.local; set +a` before you start recording. Then type `cat watch.ts`, then `node watch.ts`. Between takes, stop it with <kbd>⌃</kbd><kbd>C</kbd>, run `./db.sh reset`, and press <kbd>⌘</kbd><kbd>K</kbd> to clear the screen and scrollback. Record with <kbd>⌘</kbd><kbd>⇧</kbd><kbd>5</kbd>.
