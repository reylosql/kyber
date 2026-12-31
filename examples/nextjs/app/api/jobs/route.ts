import { sse } from "kybersql";
import { asPerson, readSession } from "@/lib/session";
import type { Job } from "@/lib/types";

// The board itself. lib/jobs.ts keeps a TanStack DB collection in step with it.
export async function GET(req: Request) {
  const claims = await readSession(req.headers.get("cookie"));
  if (!claims) return new Response("Sign in first", { status: 401 });

  const sql = asPerson(claims);
  return sse(req, sql<Job[]>`
    select id, crew_id, title, status, rank, owner_id, urgent from jobs order by rank, id
  `);
}
