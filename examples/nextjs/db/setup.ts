// Builds the demo database, or builds it again: `nub run db:setup`.
import { readFileSync } from "node:fs";
import { postgres } from "kybersql";

const url = new URL(process.env.DATABASE_ADMIN_URL!);
const name = url.pathname.slice(1);
url.pathname = "/postgres";

// The comment says which databases this script made, so it never drops one of yours.
const MADE_HERE = "kybersql example: callsheet";

const server = postgres(url.href, { max: 1, onnotice: false });
const [existing] = await server<{ comment: string | null }[]>`
  select shobj_description(oid, 'pg_database') as comment from pg_database where datname = ${name}
`;
if (existing && existing.comment !== MADE_HERE) {
  console.error(`Database "${name}" exists, and this script didn't make it. Name another in .env.local.`);
  process.exit(1);
}
await server`drop database if exists ${server(name)} with (force)`;
await server`create database ${server(name)}`;
await server`comment on database ${server(name)} is ${server.unsafe(`'${MADE_HERE}'`)}`;
await server.end();

const admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 1, onnotice: false });
for (const file of ["schema.sql", "seed.sql"]) {
  await admin.unsafe(readFileSync(new URL(file, import.meta.url), "utf8")).simple();
}
await admin.end();
console.log(`Database "${name}" is ready.`);
