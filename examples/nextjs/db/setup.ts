// Drops and rebuilds the demo database: `nub run db:setup`.
import { readFileSync } from "node:fs";
import { postgres } from "kybersql";

const url = new URL(process.env.DATABASE_ADMIN_URL!);
const name = url.pathname.slice(1);
url.pathname = "/postgres";

const server = postgres(url.href, { max: 1, onnotice: false });
await server`drop database if exists ${server(name)} with (force)`;
await server`create database ${server(name)}`;
await server.end();

const admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 1, onnotice: false });
for (const file of ["schema.sql", "seed.sql"]) {
  await admin.unsafe(readFileSync(new URL(file, import.meta.url), "utf8")).simple();
}
await admin.end();
console.log(`Database "${name}" is ready.`);
