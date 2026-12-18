import { probationBuilt } from "../test/helpers.ts";
import { Postgres } from "../test/reference/index.ts";
import { standbyFor } from "../test/standby.ts";

/** Without the preload the worker's active slot refuses DROP DATABASE, even WITH (FORCE): closing the database ends the worker, and the drop goes once its slot has. */
async function dropDatabase(admin: Postgres, name: string): Promise<void> {
  if ((await admin.query("select 1 from pg_database where datname = $1", [name])).length > 0) await admin.query(`alter database ${name} allow_connections false`);
  for (let t = 0; ; t++) {
    try {
      await admin.query(`drop database if exists ${name} with (force)`);
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== "55006" || t >= 600) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

export async function freshDatabase(cleanup: AsyncDisposableStack, name: string) {
  const base = process.env.FUZZ_PG;
  if (!base) throw new Error("FUZZ_PG names no server");
  const admin = new Postgres(base, { max: 1 });
  cleanup.defer(() => admin.end());
  await dropDatabase(admin, name);
  await admin.query(`create database ${name}`);
  cleanup.defer(() => dropDatabase(admin, name));
  // Hold the path's own work against a fresh run, before a scrub can repair it.
  if (await probationBuilt(admin)) await admin.query(`alter database ${name} set kyber.delta_probation = 0`);
  await admin.query(`alter database ${name} set kyber.delta_scrub_share = 0`);
  const url = Object.assign(new URL(base), { pathname: "/" + name }).href;
  const replica = standbyFor(url);
  if (replica) cleanup.defer(() => replica.worker.end());
  const db = new Postgres(url, { max: 6, ...(replica && { watchUrl: replica.url }) });
  cleanup.defer(() => db.end());
  await db.query("create extension kyber");
  return { db, replica };
}
