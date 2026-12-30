import { sse } from "kybersql";
import { asPerson, readSession } from "@/lib/session";
import type { Activity, Crew, Member, Person } from "@/lib/types";

// Everything around the board, over one connection: who you are, your crews, the roster and the feed.
export async function GET(req: Request) {
  const claims = await readSession(req.headers.get("cookie"));
  if (!claims) return new Response("Sign in first", { status: 401 });

  const sql = asPerson(claims);
  return sse(req, {
    me: sql<Person[]>`select id, name, job, lead from people where id = ${claims.sub}`,
    crews: sql<Crew[]>`
      select c.id, c.name,
        count(j.id) filter (where j.status <> 'done')::int as open,
        count(j.id)::int as total
      from crews c left join jobs j on j.crew_id = c.id
      group by c.id, c.name, c.place
      order by c.place
    `,
    people: sql<Person[]>`select id, name, job, lead from people order by name, id`,
    members: sql<Member[]>`select crew_id, person_id from members order by crew_id, person_id`,
    activity: sql<Activity[]>`
      select id::text, crew_id, person_id, verb, title, at
      from activity order by activity.id desc limit 30
    `,
    mine: sql<{ open: number; urgent: number }[]>`
      select count(*)::int as open, count(*) filter (where urgent)::int as urgent
      from jobs where owner_id = ${claims.sub} and status <> 'done'
    `,
  });
}
