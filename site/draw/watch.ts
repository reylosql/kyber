import postgres from "kybersql";

type Event =
  | { type: "cursor_moved"; data: { x: number; y: number } }
  | { type: "clicked"; data: { x: number; y: number } }
  | { type: "drag_started"; data: { x: number; y: number } }
  | { type: "drag_ended"; data: { x: number; y: number } }
  | { type: "color_changed"; data: { color: string } }
  | { type: "width_changed"; data: { width: number } }
  | { type: "canvas_cleared"; data: {} };

const sql = postgres(process.env.DATABASE_URL);
const events = await sql<Event[]>`select type, data from events order by id`.watch();

for await (const e of events) {
  console.log(e.row.type, e.row.data);
}
