// The packed kybersql where a bundle gives its modules no address: in Cloudflare's runtime, as `wrangler dev` runs a Worker, and in a CommonJS bundle on Node.
//
//   DATABASE_URL=postgres://postgres@127.0.0.1:<port>/postgres node workers.mjs
//
// Run in a directory with kybersql, wrangler and workers.ts, against a throwaway cluster of scripts/cluster.sh's: it turns TLS on there, and asks the Worker's role for its password.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgres } from "kybersql";
import { watch } from "kybersql/browser";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL names a throwaway server");
const deadline = setTimeout(() => {
  console.error("not done within 240 s");
  process.exit(1);
}, 240_000);
deadline.unref();

const until = async (/** @type {() => unknown} */ met, /** @type {string} */ what, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await met()); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`within ${ms / 1000} s: ${what}`);
};

// An authority, and the server's certificate from it. The runtime checks one even where sslmode is require.
const dir = mkdtempSync(join(tmpdir(), "kyber-workers-"));
const [ca, caKey, cert, key, request, extensions] = ["ca.crt", "ca.key", "server.crt", "server.key", "server.csr", "server.ext"].map((f) => join(dir, f));
const openssl = (/** @type {string[]} */ ...args) => execFileSync("openssl", args, { stdio: "pipe" });
openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=kyber test authority", "-keyout", caKey, "-out", ca);
openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", key, "-out", request);
writeFileSync(extensions, "subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
openssl("x509", "-req", "-in", request, "-CA", ca, "-CAkey", caKey, "-CAcreateserial", "-days", "2", "-extfile", extensions, "-out", cert);
chmodSync(key, 0o600);

const admin = postgres(url, { max: 1, onnotice: () => {} });
const [{ hba }] = await admin`select current_setting('hba_file') as hba`;
const lines = readFileSync(hba, "utf8");
if (!lines.startsWith("hostssl all kyber_scram")) writeFileSync(hba, `hostssl all kyber_scram all scram-sha-256\nhostnossl all kyber_scram all reject\n${lines}`);
for (const [name, value] of [["ssl_cert_file", cert], ["ssl_key_file", key], ["ssl", "on"]]) await admin.unsafe(`alter system set ${name} = '${value}'`);
await admin`select pg_reload_conf()`;
await admin`drop table if exists worker_todos`;
await admin`create table worker_todos (id int primary key, title text not null)`;
await admin`grant select, insert on worker_todos to kyber_scram`;

const { port } = new URL(url);
const as = `postgres://kyber_scram:secret@localhost:${port}/postgres?sslmode=require`;
const held = async () => (await admin`select count(*)::int as n from pg_stat_activity where usename = 'kyber_scram'`)[0].n;

const unused = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });

let log = "";
/** Runs the Worker as of a compatibility date, and calls `check` with its address. */
async function worker(/** @type {string} */ date, /** @type {(base: string) => Promise<void>} */ check) {
  const port = await unused();
  const child = spawn(
    "node_modules/.bin/wrangler",
    ["dev", "workers.ts", "--ip", "127.0.0.1", "--port", `${port}`, "--inspector-port", `${await unused()}`, "--compatibility-date", date, "--compatibility-flags", "nodejs_compat", "--var", `DATABASE_URL:${as}`],
    // The runtime trusts public authorities alone, and this one besides.
    { env: { ...process.env, NODE_EXTRA_CA_CERTS: ca, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  for (const out of [child.stdout, child.stderr]) out.on("data", (d) => void (log += d));
  try {
    const base = `http://127.0.0.1:${port}`;
    await until(() => fetch(base).then((r) => r.status === 404, () => child.exitCode !== null && Promise.reject(new Error("wrangler ended"))), "the Worker answered nothing", 60_000);
    await check(base);
  } finally {
    if (child.exitCode === null && child.pid) {
      const ended = once(child, "exit");
      process.kill(-child.pid, "SIGTERM");
      await ended;
    }
  }
}

/** A page reading `url`: what it holds, and what went wrong. */
function page(/** @type {string} */ url) {
  const at = { url, titles: "", errors: /** @type {unknown[]} */ ([]), leave: () => {} };
  at.leave = watch(url, (v) => (at.titles = /** @type {{ title: string }[]} */ (v).map((t) => t.title).join()), { onStatus: (s) => s.error && at.errors.push(s.error) });
  return at;
}

try {
  // The oldest compatibility date kybersql takes, the first with FinalizationRegistry, whose timers are numbers and whose WebSockets the Worker closes itself; and a recent one.
  for (const date of ["2025-05-05", "2026-10-01"]) {
    await admin`truncate worker_todos`;
    await admin`insert into worker_todos values (1, 'first')`;
    await worker(date, async (base) => {
      const { session, rows } = await (await fetch(`${base}/query`)).json();
      assert.deepEqual({ ssl: session.ssl, user: session.user }, { ssl: true, user: "kyber_scram" });
      assert.deepEqual(rows, [{ id: 1, title: "first" }, { id: 2, title: "from a Worker" }]);
      console.log(`ok: as of ${date}, a query and a transaction, over ${session.tls} with a password`);

      const failed = await (await fetch(`${base}/error`)).json();
      assert.equal(failed.code, "22012");
      assert.match(failed.stack, /^PostgresError: division by zero\n\s+at async Object\.fetch /);
      console.log(`ok: as of ${date}, an error names the Worker's line`);

      // Two pages on each transport at once, each a request of its own to one Worker, which may share nothing that reads, writes or waits.
      const urls = [`${base}/sse`, `${base.replace("http", "ws")}/websocket`];
      // By addresses of their own: one process reads one address over one connection.
      const [first, second] = ["first", "second"].map((which) => urls.map((url) => page(`${url}?${which}`)));
      const pages = [...first, ...second];
      const hold = (/** @type {typeof pages} */ some, /** @type {string} */ titles, ms = 20_000) => until(() => some.every((p) => p.titles === titles), `a page didn't get ${titles}: ${some.map((p) => `${p.url} holds ${p.titles}`).join("; ")}`, ms);
      await hold(pages, "first,from a Worker");
      await new Promise((r) => setTimeout(r, 17_000)); // Past the 15 s heartbeat.
      await admin`insert into worker_todos values (3, 'past a heartbeat')`;
      await hold(pages, "first,from a Worker,past a heartbeat");
      for (const p of first) p.leave();
      await admin`insert into worker_todos values (4, 'after the first left')`;
      await hold(second, "first,from a Worker,past a heartbeat,after the first left");
      assert.deepEqual(pages.flatMap((p) => p.errors), []);
      for (const p of second) p.leave();
      // The runtime says a reader has gone when it is next written to, as the heartbeat does.
      await until(async () => (await held()) === 0, "the pages left connections open", 40_000);
      console.log(`ok: as of ${date}, two pages each on sse() and websocket() got every change, and left no connection`);
    });
  }

  // A CommonJS bundle, as AWS Lambda's tools make by default.
  writeFileSync("commonjs.ts", `import { postgres } from "kybersql";\nconst sql = postgres(process.env.DATABASE_URL!);\nsql\`select 1 as n\`.then(async ([row]) => (console.log("ok: a CommonJS bundle read", row), await sql.end()));\n`);
  execFileSync("node_modules/.bin/esbuild", ["commonjs.ts", "--bundle", "--platform=node", "--format=cjs", "--log-level=error", "--outfile=commonjs.cjs"], { stdio: "inherit" });
  execFileSync(process.execPath, ["commonjs.cjs"], { stdio: "inherit" });
} catch (e) {
  console.error(log);
  throw e;
} finally {
  await admin.end();
}
