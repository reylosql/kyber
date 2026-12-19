// kyber.watch_exec, which kyber-proxy runs each live query through, held to the worker's rules: the
// position a run reports covers only commits its rows show; a run writes nothing and leaves nothing
// on the session it ran in; it runs as its role's own session; a transaction that wrote before the
// run's watch locks were in place still reaches the query when it commits; and the proxy runs
// nothing for a client Postgres has not authenticated.
//
// KYBER_CORE_PG (a patched Postgres, the commit ring) or KYBER_TEST_PG names the server, on which
// the database kyber_test_guards is made and dropped. The cases that need the commit ring skip
// without it, and those that need kyber-proxy skip until `cargo build --release` in proxy/.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { after, before, describe, test } from "node:test";
import { Postgres } from "./reference/index.ts";
import { KyberProxyClient } from "../src/proxy.ts";
import { dropWithWorker, liveSkip, restartWorker } from "./helpers.ts";

const serverUrl = process.env.KYBER_CORE_PG ?? process.env.KYBER_TEST_PG;
const skip = await liveSkip(serverUrl);
const proxyBin = process.env.KYBER_PROXY_BIN ?? path.resolve(import.meta.dirname, "../../proxy/target/release/kyber-proxy");
const skipProxy = skip || (fs.existsSync(proxyBin) ? false : "kyber-proxy binary is not built");
// What a case that needs the commit ring says on a server without it: CI allows the first, and the second is a server set up wrong.
const noRing = process.env.KYBER_CORE_PG ? "the server KYBER_CORE_PG names has no commit ring" : "KYBER_CORE_PG is not set";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = promisify(execFile);

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const up = await new Promise<boolean>((resolve) => {
      const s = net.createConnection({ host: "127.0.0.1", port }, () => {
        s.destroy();
        resolve(true);
      });
      s.once("error", () => resolve(false));
    });
    if (up) return;
    await sleep(50);
  }
  throw new Error(`nothing listened on port ${port}`);
}

describe("kyber.watch_exec and kyber-proxy hold to the worker's rules", { skip }, () => {
  const name = "kyber_test_guards";
  const dbUrl = serverUrl ? Object.assign(new URL(serverUrl), { pathname: `/${name}` }).href : "";
  const admin = new Postgres(serverUrl!, { max: 1 });
  let db: Postgres;
  let ring = false;
  const proxies: ChildProcess[] = [];
  const clients: KyberProxyClient[] = [];

  /** A session's watch on the ring is its kyber-proxy instance's, so it registers as one first, as kyber-proxy's do. */
  async function register(conn: Postgres): Promise<void> {
    if (ring) await conn.query("select kyber.watch_register('guard-test')");
  }

  async function watchExec(conn: Postgres, sql: string, role: string | null = null): Promise<any> {
    const roleSql = role === null ? "null" : `'${role}'::regrole`;
    return conn.transaction(async (tx) => {
      if (ring) await tx.query("select kyber.watch_register('guard-test')");
      const [{ j }] = (await tx.query<{ j: string }>(
        `select kyber.watch_exec(${Math.floor(Math.random() * 1e9) + 1}, $$${sql}$$, null, null, ${roleSql})::text as j`,
      )) as [{ j: string }];
      return JSON.parse(j);
    });
  }

  /** A proxy for this database. The test cluster lets its superuser in with no password (trust), which a proxy counts only with --allow-passwordless. */
  async function startProxy({ passwordless = true }: { passwordless?: boolean } = {}): Promise<number> {
    const port = await freePort();
    const flags = passwordless ? ["--allow-passwordless"] : [];
    const p = spawn(proxyBin, ["--pg", dbUrl, "--listen", `127.0.0.1:${port}`, "--executors", "2", ...flags], { stdio: ["ignore", "ignore", "pipe"] });
    p.stderr!.on("data", () => {});
    proxies.push(p);
    await waitForPort(port);
    return port;
  }

  before(async () => {
    await dropWithWorker(admin, name);
    await admin.query(`create database ${name} template template0`);
    db = new Postgres(dbUrl, { max: 4 });
    await db.query("create extension kyber");
    const [{ info }] = (await db.query<{ info: string }>("select kyber.core_info()::text as info")) as [{ info: string }];
    ring = JSON.parse(info).core_hooks === true;
    if (ring) await db.query("select kyber.core_enable(true)");
  });

  after(async () => {
    for (const c of clients) c.close();
    await Promise.all(proxies.map((p) => (p.exitCode !== null || p.signalCode !== null ? null : new Promise((r) => (p.once("exit", r), p.kill("SIGTERM"))))));
    await db?.end();
    // Without the ring, a proxy's feed holds a temporary slot in the database, which keeps DROP DATABASE out until its session has ended. On Postgres 14 an ending session leaves pg_stat_activity before its slot goes, so a slot counts whoever holds it, but for the worker, whose slot the drop ends.
    try {
      for (let t = 0; t < 200; t++) {
        const held = await admin.query(
          `select 1 from pg_replication_slots s left join pg_stat_activity a on a.pid = s.active_pid where s.database = '${name}' and s.active_pid is not null and a.backend_type is distinct from 'kyber worker'`,
        );
        if (held.length === 0) break;
        await sleep(50);
      }
      await dropWithWorker(admin, name);
    } finally {
      // Left open, it keeps this file from ending, and every file after it from its turn.
      await admin.end();
    }
  });

  test("a failed rerun releases the binary client's subscriptions, not the connection", { skip: skipProxy, timeout: 15000 }, async () => {
    await db.query("create table guard_divisor (id int primary key)");
    await db.query("insert into guard_divisor values (1)");
    const port = await startProxy();
    const client = await KyberProxyClient.connect("127.0.0.1", port, { user: "postgres" });
    clients.push(client);
    const counts = async () => {
      const { queries, subscriptions } = await client.stats();
      return [queries, subscriptions];
    };
    const sql = "select 10 / id from guard_divisor";
    const errors: string[] = [];
    const handles = await Promise.all([1, 2].map(() => client.watch(sql, [], { onError: (e) => errors.push(e.message) })));
    assert.deepEqual(await counts(), [1, 2]);
    await db.query("insert into guard_divisor values (0)");
    await client.sync();
    assert.equal(errors.length, 2);
    for (const message of errors) assert.match(message, /division by zero/);
    assert.deepEqual(await counts(), [0, 0]);
    for (const h of handles) await h.close();
    assert.deepEqual(await counts(), [0, 0]);
    await db.query("delete from guard_divisor where id = 0");
    const next = await client.watch(sql);
    assert.deepEqual(next.rows, [["10"]]);
    await assert.rejects(client.watchSql("WATCH SELECT missing FROM guard_divisor"), /missing/);
    assert.deepEqual(await counts(), [1, 1]);
    await db.query("update guard_divisor set id = 2");
    await client.sync();
    assert.deepEqual(next.rows, [["5"]]);
    await next.close();
  });

  test("concurrent raw WATCH calls return their own rows", { skip: skipProxy, timeout: 15000 }, async () => {
    const port = await startProxy();
    const client = await KyberProxyClient.connect("127.0.0.1", port, { user: "postgres" });
    clients.push(client);
    const handles = await Promise.all([11, 22].map((n) => client.watchSql(`WATCH SELECT ${n}`)));
    assert.deepEqual(handles.map((h) => h.rows), [[["11"]], [["22"]]]);
    for (const h of handles) await h.close();
  });

  test("disconnect releases a sync even if its target is never reached", { skip: skipProxy, timeout: 15000 }, async () => {
    const port = await startProxy();
    const observer = await KyberProxyClient.connect("127.0.0.1", port, { user: "postgres" });
    const client = await KyberProxyClient.connect("127.0.0.1", port, { user: "postgres" });
    clients.push(observer, client);
    await client.watch("select 1");
    const pending = client.sync(Number.MAX_SAFE_INTEGER);
    assert.equal((await client.stats()).clients, 2);
    client.close();
    client.close();
    await assert.rejects(pending, /kyber-proxy connection closed/);
    const deadline = Date.now() + 5000;
    while ((await observer.stats()).clients > 1 && Date.now() < deadline) await sleep(10);
    const { clients: connected, subscriptions } = await observer.stats();
    assert.deepEqual([connected, subscriptions], [1, 0]);
  });

  test("the position a run reports covers only commits its rows show", async (t) => {
    if (!ring) return t.skip(noRing);
    await db.query("create table guard_pos (id int primary key)");
    await db.query("grant select on guard_pos to public");
    const watcher = new Postgres(dbUrl, { max: 1 });
    const writer = new Postgres(dbUrl, { max: 1 });
    try {
      await register(watcher);
      // The calling statement's snapshot is taken before the sleep; the insert commits during it.
      const pending = watcher.query<{ j: string }>(
        "with s as materialized (select pg_sleep(0.4)) select kyber.watch_exec(7, 'select id from guard_pos order by id', null, null, null)::text as j from s",
      );
      await sleep(150);
      await writer.query("insert into guard_pos values (1)");
      const [{ info }] = (await writer.query<{ info: string }>("select kyber.core_info()::text as info")) as [{ info: string }];
      const committed = BigInt(JSON.parse(info).latest_csn);
      const [{ j }] = (await pending) as [{ j: string }];
      const r = JSON.parse(j);
      if (BigInt(r.csn) >= committed) assert.deepEqual(r.rows, [["1"]], `the run reports position ${r.csn}, past the insert's ${committed}, so its rows must show it`);
      await watcher.query("select kyber.watch_unregister(7)").catch(() => {});
    } finally {
      await watcher.end();
      await writer.end();
    }
  });

  test("a run writes nothing, through any function it calls", async () => {
    await db.query("create table guard_log (n int)");
    await db.query("create function guard_write() returns int language plpgsql as $$ begin insert into guard_log values (1); return 1; end $$");
    await assert.rejects(watchExec(db, "select guard_write()"), /cannot write|read-only/);
    const [{ n }] = (await db.query<{ n: number }>("select count(*)::int as n from guard_log")) as [{ n: number }];
    assert.equal(n, 0);
  });

  test("a run leaves nothing on the session that ran it, for the next subscriber's run there", async () => {
    // kyber-proxy runs every subscriber's live queries on a few connections, as the worker does in its one session.
    await db.query("create function guard_prepare() returns int language plpgsql as $$ begin execute 'prepare guard_p as select 1'; return 1; end $$");
    await db.query("create function guard_cursor() returns int language plpgsql as $$ begin execute 'declare guard_c cursor with hold for select 1'; return 1; end $$");
    await db.query("create function guard_temp() returns int language plpgsql as $$ begin create temp table guard_tmp (x int); return 1; end $$");
    await db.query("create function guard_lock() returns int language plpgsql as $$ begin perform pg_advisory_lock(4242); return 1; end $$");
    const one = new Postgres(dbUrl, { max: 1 });
    const count = async (sql: string) => ((await one.query<{ n: number }>(`select count(*)::int as n from ${sql}`)) as [{ n: number }])[0].n;
    try {
      for (const f of ["guard_prepare", "guard_cursor", "guard_temp", "guard_lock"]) await watchExec(one, `select ${f}()`).catch(() => {});
      assert.equal(await count("pg_prepared_statements where name = 'guard_p'"), 0, "a statement a run prepared");
      assert.equal(await count("pg_cursors where name = 'guard_c'"), 0, "a cursor a run held, whose rows another subscriber's run could fetch");
      assert.equal(await count("pg_class where relname = 'guard_tmp'"), 0, "a temporary table a run made");
      assert.equal(await count("pg_locks where locktype = 'advisory' and pid = pg_backend_pid()"), 0, "an advisory lock a run took, even one whose call the run was then refused");
    } finally {
      await one.end();
    }
  });

  test("a transaction that wrote before a run's watch locks reaches the query when it commits", { skip: skipProxy }, async (t) => {
    if (!ring) return t.skip(noRing);
    await db.query("create table guard_settle (id int primary key)");
    const port = await startProxy();
    const client = await KyberProxyClient.connect("127.0.0.1", port, { user: "postgres", password: "" });
    clients.push(client);
    const writer = new Postgres(dbUrl, { max: 1 });
    try {
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let inserted!: () => void;
      const didInsert = new Promise<void>((r) => (inserted = r));
      const tx = writer.transaction(async (q) => {
        await q.query("insert into guard_settle values (1)");
        inserted();
        await released;
      });
      await didInsert;
      const deltas: unknown[] = [];
      const h = await client.watch("select id from guard_settle order by id", [], { onDelta: (d) => deltas.push(d) });
      assert.deepEqual(h.rows, []);
      release();
      await tx;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && h.rows.length === 0) await sleep(25);
      assert.deepEqual(h.rows, [["1"]], "the commit reached the live query");
      await h.close();
    } finally {
      await writer.end();
    }
  });

  test("the proxy runs nothing for a client Postgres has not authenticated", { skip: skipProxy }, async () => {
    const port = await startProxy({ passwordless: false });
    const psql = path.join(execPath(), "psql");
    const as = (user: string, password: string, sql: string, at = port) =>
      run(psql, ["-h", "127.0.0.1", "-p", String(at), "-U", user, "-d", name, "-XAtc", sql], { env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: "5" } });
    await assert.rejects(as("kyber_scram", "wrong", "select current_user"), "a wrong password is refused");
    const { stdout } = await as("kyber_scram", "secret", "select current_user");
    assert.equal(stdout.trim(), "kyber_scram", "a statement runs as the client, not as the proxy's own user");

    // Postgres sees the proxy's OS user and address, not the client's: a sign-in it let in on those alone (trust here,
    // as peer or ident would) proves nothing about the client, and is refused unless the proxy allows it.
    await assert.rejects(as("postgres", "", "select current_user"), /checked its password/, "a sign-in Postgres asked no password of is refused");
    await assert.rejects(KyberProxyClient.connect("127.0.0.1", port, { user: "postgres" }), /checked its password/);
    await assert.rejects(KyberProxyClient.connect("127.0.0.1", port, { user: "postgres", password: "anything" }), /checked its password/, "a password Postgres never asked for proves nothing");

    // The binary protocol: nothing before a sign-in, and a sign-in Postgres refuses ends the connection.
    assert.match(await unsignedReply(port), /HELLO/, "a frame before the HELLO is answered with an error alone");
    await assert.rejects(KyberProxyClient.connect("127.0.0.1", port, { user: "kyber_scram", password: "wrong" }), /password/);
    const scram = await KyberProxyClient.connect("127.0.0.1", port, { user: "kyber_scram", password: "secret" });
    clients.push(scram);
    const h = await scram.watch("select current_user::text");
    assert.deepEqual(h.rows, [["kyber_scram"]], "a watch runs as the client");
    await h.close();
    await assert.rejects(scram.watch("select 1", [], { asRole: "postgres" }), /permission|role/i, "a client may watch only as a role it could SET ROLE to");

    // A role's name is its exact name: "GuardCase" is not the role guardcase.
    await admin.query(`drop role if exists "GuardCase"`);
    await admin.query(`drop role if exists guardcase`);
    await admin.query(`create role "GuardCase" login`);
    await admin.query(`create role guardcase login`);
    const trusting = await startProxy();
    try {
      const mixed = await KyberProxyClient.connect("127.0.0.1", trusting, { user: "GuardCase" });
      clients.push(mixed);
      const m = await mixed.watch("select current_user::text");
      assert.deepEqual(m.rows, [["GuardCase"]]);
      await m.close();
      mixed.close();
    } finally {
      await sleep(100);
      await admin.query(`drop role if exists "GuardCase"`).catch(() => {});
      await admin.query(`drop role if exists guardcase`).catch(() => {});
    }
  });

  test("a Postgres-wire client cannot forge its role by shadowing a name the watch-context query reads in its search_path", { skip: skipProxy }, async () => {
    // The proxy reads the session's role and settings on the client's own connection, under its search_path, to run its
    // watch as. Every name there is qualified with pg_catalog, so a role cannot answer for Postgres: here a pg_temp.text
    // domain over varchar(4) that would cut current_user to a role that is not this one. Unqualified, the watch would
    // run as the cut role or fail; qualified, it runs as the whole one and returns its row.
    const port = await startProxy();
    const psql = path.join(execPath(), "psql");
    await admin.query(`drop role if exists guard_v11`);
    await admin.query(`create role guard_v11 login`);
    await db.query("create table guard_v11_tbl (v text primary key)");
    await db.query("insert into guard_v11_tbl values ('seen')");
    await db.query("grant select on guard_v11_tbl to guard_v11");
    try {
      const args = ["-h", "127.0.0.1", "-p", String(port), "-U", "guard_v11", "-d", name, "-XAt",
        "-c", "CREATE DOMAIN pg_temp.text AS varchar(4)",
        "-c", "WATCH SELECT v FROM guard_v11_tbl"];
      const out = await new Promise<string>((resolve) => execFile(psql, args, { env: { ...process.env, PGCONNECT_TIMEOUT: "5" } }, (_, stdout, stderr) => resolve(`${stdout}${stderr}`)));
      assert.match(out, /^seen$/m, out);
      assert.doesNotMatch(out, /ERROR|FATAL|does not exist/, out);
    } finally {
      await db.query("drop table if exists guard_v11_tbl");
      await admin.query(`drop role if exists guard_v11`).catch(() => {});
    }
  });

  test("a live query with a deadline is refused, as kyber-proxy ends none at one, whether its settings or its session name it", { skip: skipProxy }, async () => {
    const one = new Postgres(dbUrl, { max: 1 });
    const run = (at: string) => one.query("select kyber.watch_exec(8804, 'select 1 as x', null, array['kyber.expires_at', $1], null)", [at]);
    try {
      await register(one);
      await assert.rejects(run("2099-01-01T00:00:00Z"), /cannot have a deadline \(kyber\.expires_at\)/);
      await run("");
    } finally {
      await one.end();
    }
    const port = await startProxy();
    const args = ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", name, "-XAt", "-c", "set kyber.expires_at = '2099-01-01T00:00:00Z'", "-c", "WATCH SELECT 1 AS x"];
    const out = await new Promise<string>((resolve) => execFile(path.join(execPath(), "psql"), args, { env: { ...process.env, PGCONNECT_TIMEOUT: "5" } }, (_, stdout, stderr) => resolve(`${stdout}${stderr}`)));
    assert.match(out, /cannot have a deadline/, out);
  });

  test("a client starts a live query through the proxy only where it may execute kyber.subscribe", { skip: skipProxy }, async () => {
    const port = await startProxy();
    const psql = path.join(execPath(), "psql");
    const subscribe = "kyber.subscribe(bigint, text, text[], text[], regrole)";
    await admin.query(`drop role if exists guard_nolive`);
    await admin.query(`create role guard_nolive login`);
    // As the extension's install script says to let only some roles start live queries.
    await db.query(`revoke execute on function ${subscribe} from public`);
    try {
      const one = new Postgres(dbUrl, { max: 1 });
      try {
        await one.query("set role guard_nolive");
        await assert.rejects(one.query("select * from kyber.subscribe(1, 'select 1')"), /permission denied/, "kyber.subscribe refuses it");
      } finally {
        await one.end();
      }
      const c = await KyberProxyClient.connect("127.0.0.1", port, { user: "guard_nolive" });
      clients.push(c);
      await assert.rejects(c.watch("select 1"), /may not execute kyber\.subscribe/, "so does a binary watch");
      await assert.rejects(
        run(psql, ["-h", "127.0.0.1", "-p", String(port), "-U", "guard_nolive", "-d", name, "-XAtc", "WATCH SELECT 1"], { env: { ...process.env, PGCONNECT_TIMEOUT: "5" } }),
        /may not execute kyber\.subscribe/,
        "and a WATCH over the Postgres wire",
      );
      await db.query(`grant execute on function ${subscribe} to guard_nolive`);
      const h = await c.watch("select current_user::text");
      assert.deepEqual(h.rows, [["guard_nolive"]], "granted it, the role watches");
      await h.close();
      c.close();
    } finally {
      await db.query(`grant execute on function ${subscribe} to public`);
      await sleep(100);
      await db.query(`revoke all on function ${subscribe} from guard_nolive`).catch(() => {});
      await admin.query(`drop role if exists guard_nolive`).catch(() => {});
    }
  });

  test("a client loses what it holds through the proxy once it loses the right to it: a role, EXECUTE on kyber.subscribe, its login", { skip: skipProxy, timeout: 60000 }, async () => {
    // It checks its clients' rights each second.
    const port = await startProxy();
    const psql = path.join(execPath(), "psql");
    const subscribe = "kyber.subscribe(bigint, text, text[], text[], regrole)";
    const roles = ["guard_alice", "guard_bob", "guard_reader"];
    const until = async (what: string, ok: () => boolean) => {
      for (const deadline = Date.now() + 10000; !ok(); await sleep(20)) if (Date.now() > deadline) throw new Error(`no ${what} within 10 s`);
    };
    for (const r of roles) await admin.query(`drop role if exists ${r}`);
    for (const q of [
      "create role guard_reader",
      "create role guard_alice login",
      "create role guard_bob login",
      "grant guard_reader to guard_alice",
    ])
      await admin.query(q);
    await db.query("create table guard_team (v text primary key)");
    await db.query("create table guard_mine (v text primary key)");
    await db.query("grant select on guard_team to guard_reader");
    await db.query("grant select on guard_mine to guard_alice, guard_bob");
    try {
      // A role it watches as: that watch ends with the reason, and its own goes on.
      const alice = await KyberProxyClient.connect("127.0.0.1", port, { user: "guard_alice" });
      clients.push(alice);
      const errors: string[] = [];
      const asReader = await alice.watch("select v from guard_team order by v", [], { asRole: "guard_reader", onError: (e) => errors.push(`reader: ${e.message}`) });
      const own = await alice.watch("select v from guard_mine order by v", [], { onError: (e) => errors.push(`own: ${e.message}`) });
      await admin.query("revoke guard_reader from guard_alice");
      await until("refusal of the watch as guard_reader", () => errors.length > 0);
      assert.deepEqual(errors, ['reader: permission denied to watch as role "guard_reader": "guard_alice" cannot SET ROLE to it']);
      await db.query("insert into guard_team values ('after the revoke')");
      await db.query("insert into guard_mine values ('after the revoke')");
      await alice.sync();
      assert.deepEqual(own.rows, [["after the revoke"]], "its own watch goes on");
      assert.deepEqual(asReader.rows, [], "the other takes nothing after the revoke");
      // EXECUTE on kyber.subscribe, which a lock-down grants to the roles that may start live queries.
      await db.query(`revoke execute on function ${subscribe} from public`);
      try {
        await until("refusal of the client's own watch", () => errors.length > 1);
        assert.match(errors[1]!, /^own: permission denied to start a live query: "guard_alice" may not execute kyber\.subscribe/);
      } finally {
        await db.query(`grant execute on function ${subscribe} to public`);
      }
      // Its login: every watch ends, then the client.
      const again = await alice.watch("select v from guard_mine order by v", [], { onError: (e) => errors.push(`again: ${e.message}`) });
      assert.deepEqual(again.rows, [["after the revoke"]]);
      await admin.query("alter role guard_alice nologin");
      await until("the end of the client", () => errors.length > 2);
      assert.deepEqual(errors.slice(2), ['again: role "guard_alice" is not permitted to log in']);
      // The request can be written before this client has read the close: the socket then says so itself.
      await assert.rejects(alice.stats(), /connection closed|EPIPE|ECONNRESET/, "and the connection closes");
      // A Postgres-wire client's watch is its session role's, and its login ends its session, as Postgres says no more.
      const out = new Promise<string>((resolve) =>
        execFile(psql, ["-h", "127.0.0.1", "-p", String(port), "-U", "guard_bob", "-d", name, "-X", "-c", "WATCH SELECT v FROM guard_mine", "-c", "select pg_sleep(4)", "-c", "select 'went on'"], { env: { ...process.env, PGCONNECT_TIMEOUT: "5" } }, (_, stdout, stderr) =>
          resolve(`${stdout}${stderr}`),
        ),
      );
      await sleep(700);
      await admin.query("alter role guard_bob nologin");
      const said = await out;
      assert.match(said, /FATAL: {2}role "guard_bob" is not permitted to log in/, said);
      assert.doesNotMatch(said, /went on/, said);
    } finally {
      await sleep(200);
      await db.query("drop table if exists guard_team, guard_mine");
      for (const r of roles) await admin.query(`drop role if exists ${r}`).catch(() => {});
    }
  });

  test("a Postgres-wire client whose session Postgres ends is told so and disconnected, never moved to a new session", { skip: skipProxy }, async () => {
    const port = await startProxy();
    const psql = path.join(execPath(), "psql");
    // A new session would not hold the role, the settings or the open transaction the client set on the lost one.
    const args = ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", name, "-XAt"];
    for (const sql of ["set app.mark = 'kept'", "begin", "select pg_terminate_backend(pg_backend_pid())", "select 'after: ' || coalesce(current_setting('app.mark', true), '')"]) args.push("-c", sql);
    const out = await new Promise<string>((resolve) => execFile(psql, args, { env: { ...process.env, PGCONNECT_TIMEOUT: "5" } }, (_, stdout, stderr) => resolve(`${stdout}${stderr}`)));
    assert.doesNotMatch(out, /after: /, "no statement runs in another session");
    assert.match(out, /lost this client's connection to Postgres/);
  });

  test("states through the proxy are each a state Postgres could return, and end at a fresh run's", { skip: skipProxy }, async () => {
    await db.query("create table guard_acct (id int primary key, balance int not null)");
    await db.query("insert into guard_acct select g, 100 from generate_series(1, 20) g");
    const total = 2000;
    const port = await startProxy();
    const client = await KyberProxyClient.connect("127.0.0.1", port, { user: "postgres", password: "" });
    clients.push(client);
    const sums: number[] = [];
    const sumOf = (rows: (string | null)[][]) => rows.reduce((s, r) => s + Number(r[1]), 0);
    const h = await client.watch("select id, balance from guard_acct order by id", [], {
      onDelta: () => sums.push(sumOf(h.rows)),
    });
    sums.push(sumOf(h.rows));
    const writers = Array.from({ length: 4 }, () => new Postgres(dbUrl, { max: 1 }));
    try {
      await Promise.all(
        writers.map(async (w, i) => {
          for (let n = 0; n < 150; n++) {
            const a = 1 + ((n * 7 + i) % 20);
            const b = 1 + ((n * 11 + i * 3 + 5) % 20);
            if (a === b) continue;
            // Rows in id order, so that no two writers wait on each other.
            const [lo, hi, dlo] = a < b ? [a, b, -1] : [b, a, 1];
            await w.transaction(async (q) => {
              await q.query(`update guard_acct set balance = balance + ${dlo} where id = ${lo}`);
              await q.query(`update guard_acct set balance = balance - ${dlo} where id = ${hi}`);
            });
          }
        }),
      );
      const fresh = (await db.query<{ id: number; balance: number }>("select id::text, balance::text from guard_acct order by guard_acct.id")).map((r: any) => [r.id, r.balance]);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && JSON.stringify(h.rows) !== JSON.stringify(fresh)) await sleep(25);
      assert.deepEqual(h.rows, fresh, "the last state is a fresh run's");
      assert.deepEqual(sums.filter((s) => s !== total), [], "every state delivered sums as every state Postgres can return does");
    } finally {
      await h.close();
      for (const w of writers) await w.end();
    }
  });

  test("exit_on_error is blocked in kyber.watch_exec and cannot kill executor backends", async () => {
    const one = new Postgres(dbUrl, { max: 1 });
    try {
      await register(one);
      const [{ pid: pid0 }] = (await one.query<{ pid: number }>("select pg_backend_pid() as pid")) as [{ pid: number }];
      const [{ j }] = (await one.query<{ j: string }>(
        "select kyber.watch_exec(8801, $$select current_setting('exit_on_error')$$, null, array['exit_on_error', 'on'], null)::text as j",
      )) as [{ j: string }];
      assert.deepEqual(JSON.parse(j).rows, [["off"]], "exit_on_error must remain off in watch_exec");

      await assert.rejects(
        one.query("select kyber.watch_exec(8802, 'select 1/0', null, array['exit_on_error', 'on'], null)"),
        /division by zero/,
      );
      const [{ pid: pid1 }] = (await one.query<{ pid: number }>("select pg_backend_pid() as pid")) as [{ pid: number }];
      assert.equal(pid1, pid0, "watch_exec with exit_on_error=on must NOT kill the Postgres backend");
      // Nor can a function the run calls set it. The session itself may again once the run has ended.
      await one.query("create or replace function guard_ends() returns int language plpgsql as $$ begin perform set_config('exit_on_error', 'on', false); raise exception 'gone'; end $$");
      await assert.rejects(one.query("select kyber.watch_exec(8803, 'select guard_ends() as x', null, null, null)"), /parameter "exit_on_error" cannot be changed/);
      await one.query("set exit_on_error = on");
      await one.query("reset exit_on_error");
      const [{ pid: pid2 }] = (await one.query<{ pid: number }>("select pg_backend_pid() as pid")) as [{ pid: number }];
      assert.equal(pid2, pid0);
    } finally {
      await one.end();
    }
  });

  test("a run in kyber.watch_exec calls none of kyber's own functions, as the worker's runs call none", async () => {
    // kyber.next would hold the session the proxy shares among its clients for its whole wait, and a run inside the run would end the hooks' refusals for the rest of it.
    for (const sql of ["select count(*) as n from kyber.next(1, 0, 3000, 0)", "select kyber.position() as p", "select kyber.watch_exec(2, 'select 1') as j"]) {
      await assert.rejects(watchExec(db, sql), /a live query cannot call kyber's own functions/, sql);
    }
  });

  test("kyber.core_info shows the commit ring's counters to a role that reads all statistics or uses kyber-proxy's functions", async (t) => {
    if (!ring) return t.skip(noRing);
    const suffix = Math.floor(Math.random() * 1e9);
    const [plain, proxy] = [`guard_info_${suffix}`, `guard_info_proxy_${suffix}`];
    await admin.query(`create role ${plain}`);
    // kyber-proxy's role: REPLICATION, which its functions need, and no pg_read_all_stats.
    await admin.query(`create role ${proxy} replication`);
    try {
      const info = (as: string) =>
        db.transaction(async (tx) => {
          await tx.query(`set local role ${as}`);
          const [{ i }] = (await tx.query<{ i: string }>("select kyber.core_info() as i")) as [{ i: string }];
          return JSON.parse(i) as Record<string, unknown>;
        });
      // Every database's commits move them: an ordinary role learns of others' writes from them.
      assert.deepEqual(Object.keys(await info(plain)).sort(), ["core_hooks", "ring_enabled"]);
      // A proxy reads its cursor and sync target from them, and would read 0 without them.
      const seen = await info(proxy);
      assert.equal(typeof seen.latest_csn, "number");
      assert.equal(typeof seen.write_pos, "number");
    } finally {
      await admin.query(`drop role ${plain}`);
      await admin.query(`drop role ${proxy}`);
    }
  });

  // The commit ring's WatchLocks are each owner's: a database's worker's, or a kyber-proxy instance's, whose sessions
  // register under one name (kyber.watch_register). An instance numbers its queries itself, and its sessions name its
  // queries alone by those numbers: they can't run, drop or clear another owner's, nor hear of their hits. Every query's
  // WatchLocks take their id from the one counter the worker numbers its own from.
  describe("WatchLocks are each owner's own", () => {
    const sessions: Postgres[] = [];
    after(async () => {
      for (const c of sessions) await c.end();
    });

    async function subscribe(sql: string): Promise<{ channel: number; id: string; epoch: string; seq: string }> {
      const channel = Math.floor(Math.random() * 1e9) + 1;
      const [{ id, epoch }] = (await db.query<{ id: string; epoch: string }>(
        `select id::text, epoch::text from kyber.subscribe(${channel}, $1)`,
        [sql],
      )) as [{ id: string; epoch: string }];
      const first = await next({ channel, id, epoch, seq: "0" }, 5000);
      assert.ok(first.length > 0, "the live query's first result");
      return { channel, id, epoch, seq: first.at(-1)!.seq };
    }

    async function next(s: { channel: number; id: string; epoch: string; seq: string }, waitMs: number) {
      const rows = await db.query<{ seq: string; sub: string; body: string }>(
        "select seq::text, sub::text, body from kyber.next($1, $2, $3, $4)",
        [s.channel, s.seq, waitMs, s.epoch],
      );
      return rows.filter((r) => r.sub === s.id);
    }

    /** A session of its own, registered as kyber-proxy instance `name`, and the ring's position as its want of it begins. */
    async function instance(name: string, url = dbUrl): Promise<[Postgres, string]> {
      const c = new Postgres(url, { max: 1 });
      sessions.push(c);
      await c.query("select kyber.watch_register($1)", [name]);
      const [{ pos }] = (await c.query<{ pos: string }>("select kyber.core_enable(true)::text as pos")) as [{ pos: string }];
      return [c, pos];
    }

    /** A live query of the session's instance, which numbers it `n`: the number its hits come back as. */
    async function watch(c: Postgres, n: number, sql: string): Promise<string> {
      await c.query("select kyber.watch_exec($1, $2)", [n, sql]);
      return String(n);
    }

    /** How many queries hold WatchLocks on the server. */
    async function watched(): Promise<number> {
      const [{ n }] = (await admin.query<{ n: number }>("select (kyber.core_info()::json->>'watch_active_queries')::int as n")) as [{ n: number }];
      return n;
    }

    async function hits(c: Postgres, pos: string): Promise<string[]> {
      const rows = await c.query<{ hit_ids: string[] | null }>("select hit_ids::text[] from kyber.ring_poll($1, 2000)", [pos]);
      return rows.flatMap((r) => r.hit_ids ?? []);
    }

    before(async () => {
      if (!ring) return;
      await db.query("create table guard_ids (id int primary key, v int)");
      await db.query("insert into guard_ids values (1, 1), (2, 2)");
    });

    test("a session registered as no instance acts on no WatchLocks", async (t) => {
      if (!ring) return t.skip(noRing);
      const c = new Postgres(dbUrl, { max: 1 });
      sessions.push(c);
      // What a kyber-proxy older than the extension does: refused, with what to do, rather than taking another's.
      for (const call of ["kyber.watch_exec(1, 'select 1')", "kyber.watch_unregister(1)", "kyber.watch_clear()"])
        await assert.rejects(c.query(`select ${call}`), /registered with kyber\.watch_register\(\) first/, call);
    });

    test("another instance's sessions neither run, drop, clear nor hear an instance's queries", async (t) => {
      if (!ring) return t.skip(noRing);
      const [a, pos] = await instance("guard-a");
      const [b] = await instance("guard-b");
      const id = await watch(a, 1, "select id, v from guard_ids where id = 1");
      // A second proxy on the database numbers its queries from 1 too: its query 1 is its own, not the first's.
      await watch(b, 1, "select id, v from guard_ids where id = 2");
      await b.query("select kyber.watch_unregister(1)");
      await b.query("select kyber.watch_clear()");
      await db.query("update guard_ids set v = 10 where id = 1");
      assert.ok((await hits(a, pos)).includes(id), "the instance's query must still hear a write to what it read");
      assert.deepEqual(await hits(b, pos), [], "another instance hears none of its hits");
      await a.query("select kyber.watch_clear()");
    });

    test("an instance's sessions share its queries, which go with its last session", async (t) => {
      if (!ring) return t.skip(noRing);
      const before = await watched();
      const [a1] = await instance("guard-shared");
      const [a2, pos] = await instance("guard-shared");
      const id = await watch(a1, 5, "select id, v from guard_ids where id = 2");
      await watch(a2, 5, "select id, v from guard_ids where id = 2");
      assert.equal(await watched(), before + 1, "another session of the instance runs the same query again");
      await a1.end();
      await db.query("update guard_ids set v = 11 where id = 2");
      assert.ok((await hits(a2, pos)).includes(id), "its WatchLocks outlast a session while another holds the instance");
      await a2.end();
      let after = await watched();
      for (let i = 0; i < 40 && after !== before; i++) {
        await sleep(50);
        after = await watched();
      }
      assert.equal(after, before, "with the instance's last session gone, its query's WatchLocks went too");
    });

    test("a worker's query is its own: no instance runs, drops or clears it", async (t) => {
      if (!ring) return t.skip(noRing);
      const s = await subscribe("select id, v from guard_ids where id = 1");
      const [a] = await instance("guard-a");
      // The worker numbers its query from the counter, just after the subscription's id: an instance's numbers name its own.
      for (let id = Math.max(1, Number(s.id) - 20); id <= Number(s.id) + 20; id++) {
        await a.query(`select kyber.watch_exec(${id}, 'select id from guard_ids where id = 2')`);
        await a.query(`select kyber.watch_unregister(${id})`);
      }
      await a.query("select kyber.watch_clear()");
      await db.query("update guard_ids set v = 12 where id = 1");
      const got = await next(s, 5000);
      assert.ok(got.some((r) => r.body.includes('"12"')), `the live query must hear the update, got ${JSON.stringify(got)}`);
      await db.query(`select kyber.unsubscribe(${s.id})`);
    });

    test("a worker that ends leaves an instance's WatchLocks, and the ring on", async (t) => {
      if (!ring) return t.skip(noRing);
      const [a, pos] = await instance("guard-a");
      const id = await watch(a, 7, "select id, v from guard_ids where id = 2");
      // A worker for the database, which any role may start with a live query of its own, then its end.
      const s = await subscribe("select id from guard_ids where id = 1");
      await db.query(`select kyber.unsubscribe(${s.id})`);
      await restartWorker(admin, name);
      await db.query("update guard_ids set v = 20 where id = 2");
      assert.ok((await hits(a, pos)).includes(id), "kyber-proxy's query must still hear a write to what it read");
      await a.query("select kyber.watch_clear()");
    });

    test("an instance of the same name in another database leaves this one's WatchLocks alone", async (t) => {
      if (!ring) return t.skip(noRing);
      const [a, pos] = await instance("guard-a");
      const id = await watch(a, 8, "select id, v from guard_ids where id = 2");
      const [other] = await instance("guard-a", serverUrl!);
      await other.query(`select kyber.watch_unregister(${id})`);
      await other.query("select kyber.watch_clear()");
      await db.query("update guard_ids set v = 30 where id = 2");
      assert.ok((await hits(a, pos)).includes(id), "a query of this database must not be another database's to drop");
      await a.query("select kyber.watch_clear()");
    });

    test("one session's kyber.core_enable(false) leaves the ring on for another's", async (t) => {
      if (!ring) return t.skip(noRing);
      // The admin database, where no worker keeps the ring on: its frames are kept while any session wants them.
      const enabled = async () =>
        Number(((await admin.query<{ n: string }>("select (kyber.core_info()::json->>'enabled_dbs') as n")) as [{ n: string }])[0].n);
      const [a] = await instance("guard-want-a", serverUrl!);
      const [b] = await instance("guard-want-b", serverUrl!);
      const on = await enabled();
      await b.query("select kyber.core_enable(false)");
      assert.equal(await enabled(), on, "the database stays on while another session still wants its frames");
      await a.query("select kyber.core_enable(false)");
    });
  });

  // kyber.ring_poll reads from whatever position its caller hands it, and a row's own bytes can look like a frame's header.
  test("kyber.ring_poll hands over whole frames alone: a position inside a row's bytes finds none", async (t) => {
    if (!ring) return t.skip(noRing);
    const c = new Postgres(dbUrl, { max: 1 });
    try {
      await register(c);
      await c.query("select kyber.core_enable(true)");
      await db.query("create table guard_frames (id int, b bytea)");
      await c.query("select kyber.watch_exec(10, 'select id, b from guard_frames')");
      const [{ dboid }] = (await db.query<{ dboid: number }>("select oid::int as dboid from pg_database where datname = current_database()")) as [{ dboid: number }];
      // A frame's header as the ring writes one (KyberRingTxnHeader, little-endian): magic, DDL, csn 1, total_len 64,
      // xid, its database, lsn, 4 hits and no changes; then the ring's wrap mark, so that a read stops after it.
      const fake = Buffer.alloc(68);
      fake.writeUInt32LE(0x4b594252, 0);
      fake.writeUInt32LE(0x4, 4);
      fake.writeBigUInt64LE(1n, 8);
      fake.writeBigUInt64LE(64n, 16);
      fake.writeUInt32LE(dboid, 28);
      fake.writeUInt32LE(4, 40);
      fake.writeUInt32LE(0x57524150, 64);
      const [{ start }] = (await c.query<{ start: string }>("select (kyber.core_info()::json->>'write_pos') as start")) as [{ start: string }];
      await db.query("insert into guard_frames values (1, $1)", [`\\x${fake.toString("hex")}`]);
      const [{ end }] = (await c.query<{ end: string }>("select (kyber.core_info()::json->>'write_pos') as end")) as [{ end: string }];
      const found = await c.query<{ k: string }>(
        "select k::text from generate_series($1::bigint, $2::bigint - 1) k, lateral kyber.ring_poll(k, 0) p where not p.overrun",
        [start, end],
      );
      assert.deepEqual(found.map((r) => r.k), [start], "only the position a frame starts at reads one");
      await c.query("select kyber.watch_unregister(10)");
    } finally {
      await c.end();
    }
  });

  test("SAVEPOINT subxid settle race delivers commits across worker and kyber-proxy", { skip: skipProxy }, async (t) => {
    if (!ring) return t.skip(noRing);
    await db.query("create table guard_subxid (id int primary key, val int not null)");
    await db.query("create table guard_subxid_other (id int primary key)");
    await db.query("insert into guard_subxid values (1, 10)");

    const port = await startProxy();
    const cPlain = await KyberProxyClient.connect("127.0.0.1", port, { user: "postgres", password: "" });
    clients.push(cPlain);

    const writer = new Postgres(dbUrl, { max: 1 });
    const workerLive = await db.watch<{ id: number; val: number }>(
      "select id, val from guard_subxid order by id",
      [],
      { key: (r) => r.id },
    );
    await workerLive.close();

    try {
      let updated!: () => void;
      const didUpdate = new Promise<void>((r) => (updated = r));
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));

      const tx = writer.transaction(async (q) => {
        await q.query("update guard_subxid set val = 99 where id = 1");
        updated();
        await released;
        await q.query("savepoint sp1");
        await q.query("insert into guard_subxid_other values (1)");
        await q.query("release savepoint sp1");
      });
      await didUpdate;

      const live = await db.watch<{ id: number; val: number }>(
        "select id, val from guard_subxid order by id",
        [],
        { key: (r) => r.id },
      );
      assert.deepEqual(live.data, [{ id: 1, val: 10 }]);

      const hPlain = await cPlain.watch("select id, val from guard_subxid order by id", []);
      assert.deepEqual(hPlain.rows, [["1", "10"]]);

      release();
      await tx;

      await live.sync();
      await cPlain.sync();

      assert.deepEqual(live.data, [{ id: 1, val: 99 }], "Gear 2 worker must catch SAVEPOINT commit");
      assert.deepEqual(hPlain.rows, [["1", "99"]], "kyber-proxy must catch SAVEPOINT commit");

      await live.close();
      await hPlain.close();
    } finally {
      await writer.end();
    }
  });

  test("PG wire v3 honors StartupMessage options, session SET ROLE/search_path/app.*/TimeZone on WATCH, and real ReadyForQuery status", { skip: skipProxy }, async () => {
    const port = await startProxy();
    await admin.query("drop role if exists pgw_app");
    await admin.query("drop role if exists pgw_role_a");
    await admin.query("drop role if exists pgw_role_b");
    await admin.query("create role pgw_role_a nologin");
    await admin.query("create role pgw_role_b nologin");
    await admin.query("create role pgw_app login in role pgw_role_a, pgw_role_b");

    await db.query("create schema pgw_ta");
    await db.query("create schema pgw_tb");
    await db.query("create table public.pgw_sch (id int primary key, src text)");
    await db.query("insert into public.pgw_sch values (1, 'public')");
    await db.query("create table pgw_ta.pgw_sch (id int primary key, src text)");
    await db.query("insert into pgw_ta.pgw_sch values (1, 'tenant_a')");
    await db.query("create table pgw_tb.pgw_sch (id int primary key, src text)");
    await db.query("insert into pgw_tb.pgw_sch values (1, 'tenant_b')");
    await db.query("grant usage on schema pgw_ta, pgw_tb to pgw_app, pgw_role_a, pgw_role_b");
    await db.query("grant select on public.pgw_sch, pgw_ta.pgw_sch, pgw_tb.pgw_sch to pgw_app, pgw_role_a, pgw_role_b");
    await db.query("create table public.pgw_app_only (id int primary key)");
    await db.query("insert into public.pgw_app_only values (1)");
    await db.query("grant select on public.pgw_app_only to pgw_app");

    await db.query("create table public.pgw_rls (id int primary key, tenant text not null, owner_role text not null, body text not null)");
    await db.query("insert into public.pgw_rls values (1, 'a', 'pgw_role_a', 'secret-a'), (2, 'b', 'pgw_role_b', 'secret-b')");
    await db.query("grant select on public.pgw_rls to pgw_app, pgw_role_a, pgw_role_b");
    await db.query("alter table public.pgw_rls enable row level security");
    await db.query("create policy p_rls on public.pgw_rls for select to pgw_app, pgw_role_a, pgw_role_b using (tenant = current_setting('app.tenant', true) and (current_user = owner_role or current_user = 'pgw_app'))");

    const connA = await pgWireConnect(port, {
      user: "pgw_app",
      database: name,
      options: "-c TimeZone=Asia/Tokyo",
    });
    const connB = await pgWireConnect(port, {
      user: "pgw_app",
      database: name,
    });
    try {
      // 1. StartupMessage options (-c TimeZone=Asia/Tokyo) apply to BOTH passthrough and WATCH!
      const tzShow = await connA.query("SHOW TimeZone");
      assert.equal(tzShow.rows[0]?.[0], "Asia/Tokyo");
      assert.equal(tzShow.readyStatus, "I");
      const tzWatch = await connA.query("WATCH SELECT current_setting('TimeZone')");
      assert.equal(tzWatch.rows[0]?.[0], "Asia/Tokyo");

      // 2. ReadyForQuery reflects real PG transaction state: 'T' in BEGIN, 'E' on error, 'I' after ROLLBACK
      const qBegin = await connA.query("BEGIN");
      assert.equal(qBegin.readyStatus, "T", "BEGIN must emit ReadyForQuery 'T'");
      const qErr = await connA.query("SELECT 1/0");
      assert.ok(qErr.error?.includes("division by zero"));
      assert.equal(qErr.readyStatus, "E", "failed statement in tx must emit ReadyForQuery 'E'");
      const qRb = await connA.query("ROLLBACK");
      assert.equal(qRb.readyStatus, "I", "ROLLBACK must emit ReadyForQuery 'I'");

      // 3. SET ROLE, SET app.tenant, SET search_path isolate WATCH and never share deduplicated results
      await connA.query("SET ROLE pgw_role_a");
      await connA.query("SET app.tenant = 'a'");
      await connA.query("SET search_path = pgw_ta, public");

      await connB.query("SET ROLE pgw_role_b");
      await connB.query("SET app.tenant = 'b'");
      await connB.query("SET search_path = pgw_tb, public");

      const roleA = await connA.query("WATCH SELECT current_user::text");
      const roleB = await connB.query("WATCH SELECT current_user::text");
      assert.deepEqual(roleA.rows, [["pgw_role_a"]], "WATCH must run as SET ROLE pgw_role_a, not login user pgw_app");
      assert.deepEqual(roleB.rows, [["pgw_role_b"]], "WATCH must run as SET ROLE pgw_role_b");

      const rlsA = await connA.query("WATCH SELECT id, body FROM public.pgw_rls ORDER BY id");
      const rlsB = await connB.query("WATCH SELECT id, body FROM public.pgw_rls ORDER BY id");
      assert.deepEqual(rlsA.rows, [["1", "secret-a"]]);
      assert.deepEqual(rlsB.rows, [["2", "secret-b"]]);

      const schA = await connA.query("WATCH SELECT src FROM pgw_sch ORDER BY id");
      const schB = await connB.query("WATCH SELECT src FROM pgw_sch ORDER BY id");
      assert.equal(schA.error, undefined);
      assert.equal(schB.error, undefined);
      assert.deepEqual(schA.rows, [["tenant_a"]]);
      assert.deepEqual(schB.rows, [["tenant_b"]]);

      // Privilege drop check: pgw_app has SELECT on pgw_app_only, but after SET ROLE pgw_role_a, WATCH must be denied!
      const denied = await connA.query("WATCH SELECT id FROM public.pgw_app_only");
      assert.ok(denied.error && /permission denied/i.test(denied.error), `expected permission denied after SET ROLE, got: ${JSON.stringify(denied)}`);
    } finally {
      connA.close();
      connB.close();
      await db.query("drop table if exists public.pgw_app_only, public.pgw_rls, public.pgw_sch, pgw_ta.pgw_sch, pgw_tb.pgw_sch").catch(() => {});
      await db.query("drop schema if exists pgw_ta, pgw_tb").catch(() => {});
      await admin.query("drop role if exists pgw_app, pgw_role_a, pgw_role_b").catch(() => {});
    }
  });
});

/** Minimal raw PG wire v3 SimpleQuery client to inspect StartupMessage, WATCH, and exact ReadyForQuery bytes. */
async function pgWireConnect(
  port: number,
  params: Record<string, string>,
): Promise<{
  query(sql: string): Promise<{ rows: (string | null)[][]; readyStatus: string; error?: string | undefined }>;
  close(): void;
}> {
  const sock = net.createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", resolve);
    sock.once("error", reject);
  });

  let buf = Buffer.alloc(0);
  let waiter: (() => void) | null = null;
  let closed = false;
  sock.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  });
  sock.on("close", () => {
    closed = true;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  });

  async function readMsg(): Promise<{ type: string; body: Buffer }> {
    while (true) {
      if (buf.length >= 5) {
        const len = buf.readUInt32BE(1);
        if (buf.length >= 1 + len) {
          const type = String.fromCharCode(buf[0]!);
          const body = buf.subarray(5, 1 + len);
          buf = buf.subarray(1 + len);
          return { type, body };
        }
      }
      if (closed) throw new Error("pg wire socket closed");
      await new Promise<void>((r) => (waiter = r));
    }
  }

  // Build StartupMessage
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(params)) {
    parts.push(Buffer.from(`${k}\0${v}\0`, "utf8"));
  }
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + body.length, 0);
  hdr.writeUInt32BE(196608, 4);
  sock.write(Buffer.concat([hdr, body]));

  while (true) {
    const m = await readMsg();
    if (m.type === "E") throw new Error(`PG startup error: ${m.body.toString("utf8")}`);
    if (m.type === "Z") break;
  }

  return {
    async query(sql: string) {
      const payload = Buffer.from(`${sql}\0`, "utf8");
      const msg = Buffer.alloc(5 + payload.length);
      msg[0] = 0x51; // 'Q'
      msg.writeUInt32BE(4 + payload.length, 1);
      payload.copy(msg, 5);
      sock.write(msg);

      const rows: (string | null)[][] = [];
      let error: string | undefined;
      while (true) {
        const m = await readMsg();
        if (m.type === "D") {
          const ncols = m.body.readInt16BE(0);
          let off = 2;
          const row: (string | null)[] = [];
          for (let i = 0; i < ncols; i++) {
            const flen = m.body.readInt32BE(off);
            off += 4;
            if (flen < 0) {
              row.push(null);
            } else {
              row.push(m.body.subarray(off, off + flen).toString("utf8"));
              off += flen;
            }
          }
          rows.push(row);
        } else if (m.type === "E") {
          error = m.body.toString("utf8");
        } else if (m.type === "Z") {
          return { rows, readyStatus: String.fromCharCode(m.body[0]!), error };
        }
      }
    },
    close() {
      sock.destroy();
    },
  };
}

/** What kyber-proxy answers a binary frame sent before any HELLO: its error's message, once the connection closes. */
async function unsignedReply(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
      // STATS: length 1, opcode 0x04.
      sock.write(Buffer.from([0, 0, 0, 1, 0x04]));
    });
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => (buf = Buffer.concat([buf, chunk])));
    sock.once("error", reject);
    sock.once("close", () => {
      if (buf.length < 5 || buf[4] !== 0x85) return reject(new Error(`expected one ERROR frame, got ${buf.toString("hex")}`));
      resolve(JSON.parse(buf.subarray(5, 4 + buf.readUInt32BE(0)).toString("utf8")).message);
    });
  });
}

/** The bin directory of the server under test, for psql. */
function execPath(): string {
  return process.env.KYBER_TEST_BIN ?? process.env.KYBER_CORE_BIN ?? "/opt/homebrew/opt/postgresql@18/bin";
}
