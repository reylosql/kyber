import postgres from "kybersql";

const sql = postgres(process.env.DATABASE_URL);
const events = await sql`select type, data from events order by id`.watch();

for await (const e of events) {
  console.log(e.row.type, e.row.data);
}
