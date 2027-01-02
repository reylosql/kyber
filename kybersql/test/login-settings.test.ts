// What a server and a database set for every login (ALTER SYSTEM, ALTER DATABASE … SET) reaches Kyber's background processes too, which log in as any session does. None of it stops their work: expired rows go, with the triggers their deletes fire and the rows that reference them, coalesced writes land, and a live query holds what a session of that database reads. So every setting a session can have is put at values chosen with none of that in mind, all of them at once. A server of its own, which it restarts under them.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { Postgres } from "./reference/index.ts";
import { type OwnServer, ownServer, ownServerSkip, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await ownServerSkip(url);
const quick = { "kyber.sweep_interval": "20", max_worker_processes: "64" };

type Setting = { name: string; vartype: "bool" | "enum" | "integer" | "real" | "string"; boot_val: string; min_val: string; max_val: string; enumvals: string[] };
type Settings = Record<string, string>;

/** How many times each setting is put at another value than its default: enough for a number's least, a small one and its most, and for all but the longest enums. */
const ROUNDS = 4;

/** Values for the settings that take text, which pg_settings gives no range for. Not here: the libraries a login loads and where Postgres looks for them, as no session starts, or runs PL/pgSQL, with one missing. */
const TEXT: Record<string, string[]> = {
  application_name: ["app"],
  client_encoding: ["LATIN1", "SQL_ASCII"],
  DateStyle: ["German, DMY", "SQL, MDY"],
  default_tablespace: ["ls_gone", "ls_private"],
  default_text_search_config: ["pg_catalog.french"],
  // A list since Postgres 19, an enum before.
  log_min_messages: ["debug5", "panic"],
  restrict_nonsystem_relation_kind: ["view, foreign-table"],
  search_path: ["ls_evil, pg_catalog", ""],
  temp_tablespaces: ["ls_gone", "ls_private", "ls_private, ls_gone, ls_open", ""],
  TimeZone: ["Asia/Kathmandu", "America/St_Johns"],
  timezone_abbreviations: ["India"],
  wal_consistency_checking: ["all"],
};

/** A small value for a number. Not 1 ms for transaction_timeout: a server's counts from the start of a login, before the session's own takes its place, and ends a client's or a parallel worker's now and then. This one lets each in, and is over before the slow delete is. */
const small = (s: Setting) => (s.name === "transaction_timeout" ? "500" : "1");

/** The values to put a setting at, other than its default. */
function values(s: Setting): string[] {
  if (s.vartype === "string") return TEXT[s.name] ?? [];
  const all = s.vartype === "bool" ? ["on", "off"] : s.vartype === "enum" ? s.enumvals : [s.min_val, small(s), s.max_val].filter((v) => Number(v) >= Number(s.min_val) && Number(v) <= Number(s.max_val));
  return all.filter((v) => v !== s.boot_val);
}

/** Every setting at its value for this round, the longest enums' spread over the rounds. */
function hostile(settings: Map<string, string[]>, round: number): Settings {
  return Object.fromEntries([...settings].map(([name, v]) => [name, v.length > ROUNDS ? v[Math.round((round * (v.length - 1)) / (ROUNDS - 1))]! : v[round % v.length]!]));
}

describe("settings every login takes", { skip, concurrency: false }, () => {
  let server: OwnServer;
  /** Every setting a session can have, and the values it is put at. */
  let settings: Map<string, string[]>;
  /** What a client has to set for itself to run at all under these: its time limits. */
  let limits: Settings;

  /** A client that runs whatever its login gives it: as its user, with no time limits, and with these set. */
  const client = (db: string, user: string, set: Settings = {}) =>
    new Postgres(server.url.replace("postgres@", `${user}@`).replace(/\/postgres$/, `/${db}`), { max: 2, connection: { ...limits, session_authorization: user, role: "none", ...set } });
  const quoted = (v: string) => `'${v.replaceAll("'", "''")}'`;
  /** ALTER DATABASE … SET takes a list as names, and an empty one as a string. */
  const literal = (name: string, v: string) => (["search_path", "temp_tablespaces"].includes(name) && v !== "" ? v : quoted(v));

  before(async () => {
    server = await ownServer(url!);
    server.restart(quick);
    // One script, as each connection of it needs its own (in-place tablespaces, the template's database).
    server.psql(`
      create role ls_owner login;
      create role ls_app login;
      create role ls_other;
      set allow_in_place_tablespaces = on;
      create tablespace ls_private location '';
      create tablespace ls_open location '';
      grant create on tablespace ls_open to public;
      create database ls_template;
      \\c ls_template
      create extension kyber;
      grant create on schema public to ls_owner;
      create schema ls_evil;
      grant usage on schema ls_evil to public;
      create function ls_evil.now() returns timestamptz language sql as $$ select '1900-01-01'::timestamptz $$;
      set role ls_owner;
      -- What fired, in which process, and under which isolation level.
      create table fired (tab text, process text, isolation text);
      create function fire() returns trigger language plpgsql as $$
        begin
          perform pg_catalog.pg_sleep(tg_argv[0]::float8);
          insert into public.fired values (tg_table_name, current_setting('application_name'), current_setting('transaction_isolation'));
          return old;
        end $$;
      create table lease (id int primary key, until timestamptz not null);
      create index on lease (until);
      create table held (id int primary key, lease int not null references lease on delete cascade);
      create trigger fire before delete on lease for each row execute function fire(0);
      -- Past what the sweeper gives a statement, so that a process of its own deletes it.
      create table slow (id int primary key, until timestamptz not null);
      create index on slow (until);
      create trigger fire before delete on slow for each row execute function fire(1.2);
      create table seen (id int primary key, who text not null, x int);
      alter table seen enable row level security;
      create policy own on seen using (who = current_user) with check (who = current_user);
      grant select, insert, update, delete on seen to ls_app;
      create table feed (id int primary key, at timestamptz not null, size float8 not null);
      insert into feed values (1, '2020-02-03 04:05:06+00', 0.1), (2, '2021-02-03 04:05:06+00', 1e30);
      grant select on feed to ls_app;
      select kyber.expiry('lease', 'until'), kyber.expiry('slow', 'until'), kyber.loss_window('seen', '20 ms', coalesced => true);
    `);
    const admin = new Postgres(server.url, { max: 1 });
    // Not here: an extension's, Kyber's own limits among them, which do what they say; a transaction's own; what a connection to a client has; log_statement_stats, which the server refuses beside the three it takes the place of; and the cache an assertion build can throw away at every lookup, which makes each statement take minutes.
    const all = await admin.query<Setting>(
      "select name, vartype, boot_val, min_val, max_val, enumvals from pg_settings where context in ('user', 'superuser') and name !~ '[.]|^transaction_(deferrable|isolation|read_only)$|^tcp_|^log_statement_stats$|^debug_discard_caches$'",
    );
    // Some of a range Postgres refuses all the same, by its version and its machine: more stack than the kernel allows, a size between 0 and its least.
    await admin.query(`create function pg_temp.refused(name text, value text) returns boolean language plpgsql as $$
      begin
        execute format('alter database ls_template set %I = %L', name, value);
        raise exception using errcode = 'LS000';
      exception when sqlstate 'LS000' then return false; when others then return true;
      end $$`);
    const pairs = all.flatMap((s) => values(s).map((v) => [s.name, v] as const));
    const refused = await admin.query<{ n: string; v: string }>("select n, v from unnest($1::text[], $2::text[]) u (n, v) where pg_temp.refused(n, v)", [pairs.map((p) => p[0]), pairs.map((p) => p[1])]);
    assert.ok(refused.length < 5, JSON.stringify(refused));
    settings = new Map();
    for (const [n, v] of pairs) if (!refused.some((r) => r.n === n && r.v === v)) settings.set(n, [...(settings.get(n) ?? []), v]);
    limits = Object.fromEntries(["statement_timeout", "lock_timeout", "transaction_timeout", "idle_session_timeout", "idle_in_transaction_session_timeout"].filter((n) => settings.has(n)).map((n) => [n, "0"]));
    limits.exit_on_error = "off";
    await admin.end();
  });
  after(() => server?.stop());

  /** A database of the test's own, which its processes meet with these set. */
  const database = (name: string, set: Settings) =>
    server.psql(`
      create database ${name} template ls_template allow_connections false;
      begin;
      ${Object.entries(set).map(([k, v]) => `alter database ${name} set ${k} = ${literal(k, v)};`).join("\n")}
      commit;
      alter database ${name} allow_connections true;
    `);

  /** Everything the background processes do in a database, done in it, whatever its sessions' settings are. */
  const works = async (db: string) => {
    const from = readFileSync(server.log, "utf8").length;
    const owner = client(db, "postgres", { default_transaction_read_only: "off" });
    const app = client(db, "ls_app", { default_transaction_read_only: "off", row_security: "on" });
    const reader = client(db, "ls_app");
    try {
      const feed = "select id, at::text as at, size::text as size, current_user::text as who from public.feed order by id";
      // The worker's slot waits for the transactions open as it is made, longer than any lock_timeout here allows a client.
      const opening = await owner.transaction(async (tx) => {
        await tx.query("select pg_catalog.pg_current_xact_id()::text");
        const watched = reader.watch<Record<string, unknown>>(feed);
        watched.catch(() => {});
        await sleep(300);
        return { watched };
      });
      const live = await opening.watched;
      assert.equal(live.data.length, 2);
      await owner.query("insert into public.feed values (3, '2022-02-03 04:05:06+00', 0.3)");
      await owner.query("with l as (insert into public.lease select g, pg_catalog.now() from generate_series(1, 5) g returning id) insert into public.held select id, id from l");
      await owner.query("insert into public.slow values (1, pg_catalog.now())");
      await app.query("insert into public.seen values (1, 'ls_app', 1), (2, 'ls_app', 2)");

      const [{ isolation }] = (await reader.query<{ isolation: string }>("select current_setting('default_transaction_isolation') as isolation")) as [{ isolation: string }];
      const expected = { lease: 0, held: 0, slow: 0, seen: 2, live: 3, fired: `${"lease kyber sweeper; ".repeat(5)}slow kyber delete` };
      let state: Record<string, unknown> = {};
      for (const deadline = Date.now() + 30_000; ; await sleep(50)) {
        const [row] = await owner.query<Record<string, unknown>>(
          `select (select count(*)::int4 from public.lease) as lease, (select count(*)::int4 from public.held) as held, (select count(*)::int4 from public.slow) as slow, (select count(*)::int4 from public.seen) as seen,
             ${live.data.length} as live, (select string_agg(tab || ' ' || process, '; ' order by tab, process) from public.fired) as fired`,
        );
        state = row!;
        if (JSON.stringify(state) === JSON.stringify(expected) || Date.now() > deadline) break;
      }
      const said = readFileSync(server.log, "utf8").slice(from).split("\n").filter((l) => /(LOG|WARNING|ERROR):.*kyber/.test(l)).slice(0, 10).join("\n");
      assert.deepEqual(state, expected, said);
      // The database's own isolation level is the one its triggers run at.
      assert.deepEqual(await owner.query("select distinct isolation from public.fired"), [{ isolation }]);
      // What the live query holds is what its session reads, setting by setting.
      assert.deepEqual(live.data, [...(await reader.query<Record<string, unknown>>(feed))]);
      await live.close();
    } finally {
      await Promise.all([owner.end(), app.end(), reader.end()]);
    }
  };

  describe("a database's (ALTER DATABASE … SET)", { concurrency: true }, () => {
    // Each of these alone stopped something once: every write; coalesced ones under a policy; a cascade and its triggers; every live query.
    for (const [name, value] of [["default_transaction_read_only", "on"], ["row_security", "off"], ["session_replication_role", "replica"], ["temp_tablespaces", "ls_private, ls_gone"]] as const) {
      test(`${name} = ${value}`, async () => {
        database(`ls_${name}`, { [name]: value });
        await works(`ls_${name}`);
      });
    }

    for (let round = 0; round < ROUNDS; round++) {
      test(`every setting at another value than its default, ${round + 1} of ${ROUNDS}`, async () => {
        database(`ls_round_${round}`, { ...hostile(settings, round), session_authorization: "ls_other", role: "ls_other" });
        await works(`ls_round_${round}`);
      });
    }
  });

  describe("a server's (ALTER SYSTEM … SET)", () => {
    for (let round = 0; round < ROUNDS; round++) {
      test(`every setting at another value than its default, ${round + 1} of ${ROUNDS}`, async () => {
        // The file ALTER SYSTEM writes, all at once. A default_tablespace that is gone fails every parallel query of a server that sets it, in any session, and the triggers here run some.
        const set = { ...hostile(settings, round), default_tablespace: "ls_private" };
        writeFileSync(server.log.replace(/[.]log$/, "/postgresql.auto.conf"), Object.entries(set).map(([k, v]) => `${k} = ${quoted(v)}\n`).join(""));
        server.restart(quick);
        const admin = client("postgres", "postgres", { default_transaction_read_only: "off" });
        await admin.query(`create database ls_server_${round} template ls_template`);
        await admin.end();
        await works(`ls_server_${round}`);
      });
    }

    // Postgres has a snapshot under all three wait until no serializable transaction that writes is open.
    test("serializable, read-only and deferrable, with a serializable transaction open: a launcher that starts then gives a database its sweeper", async () => {
      writeFileSync(server.log.replace(/[.]log$/, "/postgresql.auto.conf"), ["isolation = 'serializable'", "read_only = on", "deferrable = on"].map((s) => `default_transaction_${s}\n`).join(""));
      server.restart(quick);
      const admin = client("postgres", "postgres", { default_transaction_read_only: "off" });
      const launcher = async () => (await admin.query<{ pid: number }>("select pid from pg_stat_activity where backend_type = 'kyber launcher'"))[0]?.pid;
      const until = async (what: string, check: () => Promise<boolean>) => {
        for (const deadline = Date.now() + 20_000; !(await check()); await sleep(50)) if (Date.now() > deadline) assert.fail(`Not within 20 s: ${what}`);
      };
      await until("a launcher", async () => (await launcher()) !== undefined);
      const first = await launcher();
      await admin.transaction(async (tx) => {
        await tx.query("select pg_catalog.pg_current_xact_id()::text");
        await admin.query("select pg_terminate_backend($1)", [first!]);
        await admin.query("create database ls_deferrable template ls_template");
        const db = client("ls_deferrable", "postgres", { default_transaction_read_only: "off" });
        try {
          await db.query("insert into public.lease values (1, pg_catalog.now())");
          await until("the expired row gone", async () => (await db.query("select 1 from public.lease")).length === 0);
          assert.notEqual(await launcher(), first);
        } finally {
          await db.end();
        }
      });
      await admin.end();
    });
  });
});
