// Clear every page, even if no stroke has finished yet. This takes the database's own URL.
import { postgres } from "kybersql";

const sql = postgres(process.env.DATABASE_URL);
await sql.begin(async (tx) => {
  const [tables] = await tx`select to_regclass('draw_frames') is not null as frames, to_regclass('cursors') is not null as cursors`;
  // Take the same row locks as a flush before deleting: this sees anything a flush ahead of us just finished.
  if (tables!.frames) await tx`update draw_frames set generation = generation + 1, body = '[]', at = clock_timestamp()`;
  // A previous release can still be serving during a switch.
  if (tables!.cursors) await tx`update cursors set stroke = null where stroke is not null`;
  await tx`delete from strokes`;
});
await sql.end();
