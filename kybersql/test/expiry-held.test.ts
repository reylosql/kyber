// Expired rows that refuse to go, more than the sweeper holds (extension/src/sweep.c): three minutes, most of them waits for a table's wait to reach a minute, beside test/expiry.test.ts's other tests. A server of its own, which sweeps every 20 ms.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { Postgres } from "./reference/index.ts";
import { ownServer, ownServerSkip, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await ownServerSkip(url);

const until = async (what: string, ms: number, check: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`Not within ${ms} ms: ${what}`);
    await sleep(20);
  }
};

/** The CPU time a process of this machine's server has spent, in ms: Linux's /proc/<pid>/schedstat, ps elsewhere. */
const cpuMs = (pid: number) => {
  const stat = `/proc/${pid}/schedstat`;
  if (existsSync(stat)) return Number(readFileSync(stat, "utf8").split(" ")[0]) / 1e6;
  const [s, m, h] = execFileSync("ps", ["-o", "time=", "-p", String(pid)]).toString().trim().split(":").reverse().map(Number);
  return (s! + m! * 60 + (h ?? 0) * 3600) * 1000;
};

test("20,000 rows that refuse, past what the sweeper holds, cost it under 5% of a core more once their table's wait reaches a minute: other rows, the table's newer ones and a lapsed proxy's go meanwhile, and the held ones within a minute once free", { skip, timeout: 300_000 }, async (t) => {
  const server = await ownServer(url!);
  server.restart({ "kyber.sweep_interval": "20", max_worker_processes: "24" });
  const admin = new Postgres(server.url, { max: 2 });
  try {
    const count = async (from: string) => Number((await admin.query<{ n: string }>(`select count(*)::text as n from ${from}`))[0]!.n);
    // Before, as many held rows kept the sweeper busy for 29 s of every 30.
    await admin.query("create table ex_flood (id int primary key, ends timestamptz not null)");
    await admin.query("create index on ex_flood (ends)");
    await admin.query("create table ex_flood_holder (held int references ex_flood (id) deferrable initially deferred)");
    await admin.query("create index on ex_flood_holder (held)");
    await admin.query("insert into ex_flood select g, now() + interval '1 hour' from generate_series(1, 20000) g");
    await admin.query("insert into ex_flood_holder select g from generate_series(1, 20000) g");
    await admin.query("create table ex_flood_others (id int, ends timestamptz)");
    await admin.query("create index on ex_flood_others (ends)");
    for (const table of ["ex_flood", "ex_flood_others"]) await admin.query(`select kyber.expiry('${table}', 'ends')`);
    await admin.query("create table ex_flood_presence (c uuid references kyber.connections (id) on delete cascade)");
    const since = readFileSync(server.log, "utf8").length;
    /** The sweeper's, once it runs: kyber.expiry's commit asks for it. */
    const sweeperPid = async () => {
      let pid: number | undefined;
      await until("the sweeper", 5000, async () => (pid = (await admin.query<{ pid: number }>("select pid from pg_stat_activity where backend_type = 'kyber sweeper' and datname = 'postgres'"))[0]?.pid) !== undefined);
      return pid!;
    };
    /** The share of a core a process has taken since a moment: its CPU time then, and when that was. */
    const shareSince = (p: number, then: number, from: number) => (cpuMs(p) - then) / (Date.now() - from);

    // What sweeping every 20 ms costs on this machine, with nothing refused: 1 to 2% of a core on a small cloud machine.
    const quiet = await sweeperPid();
    const [quietCpu, quietFrom] = [cpuMs(quiet), Date.now()];
    await sleep(10_000);
    const idle = shareSince(quiet, quietCpu, quietFrom);
    await admin.query("update ex_flood set ends = now() - interval '1 second'");
    await until("the refusal logged", 10_000, async () => /expired rows of public\.ex_flood: [^\n]*violates foreign key constraint/.test(readFileSync(server.log, "utf8").slice(since)));
    // The table's wait, a second at first, doubles at each turn that still meets more than the sweeper holds: a minute after about 63 s.
    await sleep(70_000);
    const pid = await sweeperPid();
    const cpu = cpuMs(pid);
    const started = Date.now();

    await admin.query("insert into ex_flood_others values (1, now())");
    await until("another table's row", 3000, async () => (await count("ex_flood_others")) === 0);
    // A proxy that lapses in a second, with a connection the row references.
    const [{ token }] = (await admin.query<{ token: string }>("select kyber.open_proxy('1 second') as token")) as [{ token: string }];
    await admin.query("insert into ex_flood_presence select id from kyber.open_connection($1)", [token]);
    await until("a lapsed proxy's connection's row", 4000, async () => (await count("ex_flood_presence")) === 0);
    await admin.query("insert into ex_flood values (30001, now())");
    await until("the table's own row that expired since", 3000, async () => (await count("ex_flood where id = 30001")) === 0);

    // A full turn of the table's, 0.4 s, and then of a late owner's, a second, each minute.
    await sleep(started + 60_000 - Date.now());
    const share = shareSince(pid, cpu, started);
    t.diagnostic(`the sweeper's share of a core: ${(100 * share).toFixed(1)}%, and ${(100 * idle).toFixed(1)}% with nothing refused`);
    assert.ok(share - idle < 0.05, `the sweeper took ${(100 * share).toFixed(1)}% of a core, and ${(100 * idle).toFixed(1)}% with nothing refused`);
    assert.equal(await count("ex_flood"), 20000, "every held row stays");

    // The table's wait, a minute at most, then the 10,000 rows it held, 1,000 a turn.
    const freed = Date.now();
    await admin.query("delete from ex_flood_holder");
    await until("the held rows once free", 80_000, async () => (await count("ex_flood")) === 0);
    t.diagnostic(`the held rows went ${Date.now() - freed} ms after they were freed`);
  } finally {
    await admin.end();
    server.stop();
  }
});
