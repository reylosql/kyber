import postgres from "kybersql";

type Event =
  | { type: "cursor moved" | "clicked" | "drag started" | "drag ended"; data: { x: number; y: number } }
  | { type: "color changed"; data: { color: string } }
  | { type: "width changed"; data: { width: number } }
  | { type: "canvas cleared"; data: {} };

const sql = postgres(process.env.DATABASE_URL);
const events = await sql<Event[]>`select type, data from events order by id`.watch();

for await (const e of events) {
  console.log(e.row.type, e.row.data);
}
