"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { asPerson, COOKIE, SESSION_SECONDS, signSession, verifySession } from "./session";
import { sql } from "./sql";
import type { Job } from "./types";

/** The transaction a write was made in, which tells the page when its own list holds it. */
export type Written = { txid: string };

export async function signIn(form: FormData) {
  const id = String(form.get("person"));
  const [person] = await sql<{ id: string }[]>`select id from people where id = ${id}`;
  if (!person) redirect("/sign-in");

  const jar = await cookies();
  jar.set(COOKIE, await signSession(person.id), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_SECONDS,
  });
  redirect("/");
}

export async function signOut() {
  const jar = await cookies();
  jar.delete(COOKIE);
}

async function currentPerson() {
  const jar = await cookies();
  const claims = await verifySession(jar.get(COOKIE)?.value);
  if (!claims) throw new Error("Signed out");
  return asPerson(claims);
}

export async function addJob(job: Job) {
  const user = await currentPerson();
  const [row] = await user<Written[]>`
    insert into jobs (id, crew_id, title, status, rank, owner_id, urgent)
    values (${job.id}, ${job.crew_id}, ${job.title}, ${job.status}, ${job.rank}, ${job.owner_id}, ${job.urgent})
    returning pg_current_xact_id()::text as txid
  `;
  return row!;
}

const EDITABLE = ["title", "status", "rank", "owner_id", "urgent"] as const;

/** Writes only what changed, so two people can edit different parts of a job at once. */
export async function saveJob(id: string, changes: Partial<Job>) {
  const user = await currentPerson();
  const columns = EDITABLE.filter((column) => column in changes);
  if (!columns.length) throw new Error("Nothing to save"); // Given no columns, user(changes) writes them all.
  const [row] = await user<Written[]>`
    update jobs set ${user(changes, ...columns)} where id = ${id}
    returning pg_current_xact_id()::text as txid
  `;
  if (!row) throw new Error("That job is gone");
  return row;
}

export async function strikeJob(id: string) {
  const user = await currentPerson();
  const [row] = await user<Written[]>`
    with struck as (delete from jobs where id = ${id})
    select pg_current_xact_id()::text as txid
  `;
  return row!; // Somebody else may have struck it first, which is as good.
}

/** Records which job a tab has open, for everyone else's board. */
export async function lookAt(tabId: string, jobId: string | null) {
  const user = await currentPerson();
  await user`update presence set job_id = ${jobId} where tab_id = ${tabId}`;
}

export async function setMember(crewId: string, personId: string, member: boolean) {
  const user = await currentPerson();
  if (member) {
    await user`
      insert into members (crew_id, person_id) values (${crewId}, ${personId}) on conflict do nothing
    `;
  } else {
    await user`delete from members where crew_id = ${crewId} and person_id = ${personId}`;
  }
}
