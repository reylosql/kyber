import { connection } from "next/server";
import { Suspense } from "react";
import { Avatar } from "@/components/avatar";
import { signIn } from "@/lib/actions";
import { sql } from "@/lib/sql";
import type { Person } from "@/lib/types";

export default function SignIn() {
  return (
    <main className="mx-auto flex min-h-full max-w-sm flex-col justify-center px-6 py-16">
      <h1 className="slate mb-6 text-3xl">Who is on set?</h1>
      <Suspense fallback={<div className="h-[408px]" />}>
        <People />
      </Suspense>
    </main>
  );
}

async function People() {
  await connection();
  const people = await sql<Person[]>`select id, name, job, lead from people order by lead desc, name`;
  return (
    <form action={signIn} className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
      {people.map((person) => (
        <button
          key={person.id}
          name="person"
          value={person.id}
          className="flex h-17 w-full items-center gap-3 px-4 text-left hover:bg-well"
        >
          <Avatar person={person} size={36} />
          <span>
            <span className="block font-semibold">{person.name}</span>
            <span className="block text-[13px] text-ink-2">{person.job}</span>
          </span>
        </button>
      ))}
    </form>
  );
}
