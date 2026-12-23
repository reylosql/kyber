// Kyber and hosted Firebase SQL Connect on the same workloads, in rotated rounds from one client machine.
//
//   KYBER_HOSTED_PG=<url> SQL_CONNECT_PROJECT=<project> SQL_CONNECT_API_KEY=<key> SQL_CONNECT_APP_ID=<app> \
//     node sql-connect.mjs [--workloads env,leaderboard,multiwriter,wire,rooms] [--rounds 3] [--out sql-connect-out]
//
// Deploy sql-connect/ to the project first (see README.md). SQL_CONNECT_EMULATOR=127.0.0.1:9399 runs it against the
// emulator instead, which checks the harness and measures nothing worth reporting.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { loadavg } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import postgres from "../../src/index.ts";
import { createConcurrentVerifier, initialScores, verifyBoard, writeForVersion } from "./race.mjs";
import { freshFrames } from "./refresh.mjs";
import { fixture, percentiles } from "./workload.mjs";

// Bytes are counted on the reader's own sockets, by the kernel's count: a listener on `data` never sees a Postgres
// connection's bytes once tls.TLSSocket has wrapped it. Patched before firebase loads, so its WebSockets are caught.
const readerSockets = new Set();
let captureReaderSockets = false;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  if (captureReaderSockets) readerSockets.add(this);
  return connect.apply(this, args);
};
const readerBytes = () => [...readerSockets].reduce((sum, socket) => sum + socket.bytesRead, 0);

const { initializeApp, deleteApp } = await import("firebase/app");
const {
  connectDataConnectEmulator,
  getDataConnect,
  queryRef,
  mutationRef,
  executeQuery,
  executeMutation,
  subscribe,
  makeMemoryCacheProvider,
  terminate,
  QueryFetchPolicy,
} = await import("firebase/data-connect");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "1";
      out[k] = v;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const KYBER_URL = process.env.KYBER_HOSTED_PG;
const EMULATOR = process.env.SQL_CONNECT_EMULATOR;
const PROJECT = process.env.SQL_CONNECT_PROJECT ?? (EMULATOR ? "demo-live-bench" : undefined);
const API_KEY = process.env.SQL_CONNECT_API_KEY;
const APP_ID = process.env.SQL_CONNECT_APP_ID;
if (!KYBER_URL || !PROJECT || (!EMULATOR && (!API_KEY || !APP_ID))) {
  throw new Error("Set KYBER_HOSTED_PG, SQL_CONNECT_PROJECT, SQL_CONNECT_API_KEY and SQL_CONNECT_APP_ID.");
}
const OUT_DIR = args.out ?? "sql-connect-out";
const WORKLOADS = (args.workloads ?? "env,leaderboard,multiwriter,wire,rooms").split(",");
const ROUNDS = Number(args.rounds ?? 3);
const list = (value, fallback) => (value ? value.split(",").map(Number) : fallback);

mkdirSync(OUT_DIR, { recursive: true });

const scCfg = {
  connector: "bench",
  service: process.env.SQL_CONNECT_SERVICE ?? "live-bench",
  location: process.env.SQL_CONNECT_LOCATION ?? "us-east4",
};

let appSeq = 0;
function makeSC(label, withCache = true) {
  const app = initializeApp(
    { projectId: PROJECT, apiKey: API_KEY, appId: APP_ID },
    `${label}-${++appSeq}`,
  );
  const dc = getDataConnect(
    app,
    scCfg,
    withCache ? { cacheSettings: { cacheProvider: makeMemoryCacheProvider(), maxAgeSeconds: 5 } } : undefined,
  );
  if (EMULATOR) {
    const [host, port] = EMULATOR.split(":");
    connectDataConnectEmulator(dc, host, Number(port), false);
  }
  return {
    app,
    dc,
    async close() {
      try { await terminate(dc); } catch {}
      try { await deleteApp(app); } catch {}
    },
  };
}

// The SDK sends mutations over HTTPS until its client holds a subscription, then over that WebSocket, in about half the
// time. A subscription to a row that does not exist holds the writer's open.
async function makeSCWriter(label) {
  const client = makeSC(label, true);
  let ready = false;
  const unsub = subscribe(
    queryRef(client.dc, "OneScore", { id: -1 }),
    () => { ready = true; },
    () => { ready = true; },
  );
  for (let i = 0; i < 100 && !ready; i++) await sleep(50);
  return {
    ...client,
    async close() {
      try { unsub(); } catch {}
      await client.close();
    },
  };
}

function appendJsonl(filename, obj) {
  appendFileSync(`${OUT_DIR}/${filename}`, JSON.stringify(obj) + "\n");
}

async function measureTcpRtt(host, port, samples = 50) {
  const times = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host, port }, () => {
        times.push(performance.now() - t0);
        sock.destroy();
        resolve();
      });
      sock.on("error", reject);
      sock.setTimeout(5000, () => { sock.destroy(); reject(new Error("timeout")); });
    });
    await sleep(10);
  }
  return { samples, ...percentiles(times) };
}

if (WORKLOADS.includes("env")) {
  const kyber = new URL(KYBER_URL);
  const kyberRtt = await measureTcpRtt(kyber.hostname, Number(kyber.port || 5432));
  const [scHost, scPort] = EMULATOR ? EMULATOR.split(":") : ["firebasedataconnect.googleapis.com", 443];
  const sqlConnectRtt = await measureTcpRtt(scHost, Number(scPort));
  const sql = postgres(KYBER_URL, { max: 1, onnotice: () => {} });
  const [kyberServer] = await sql`
    select version(),
           current_setting('ssl') as ssl,
           current_setting('fsync') as fsync,
           current_setting('synchronous_commit') as synchronous_commit,
           current_setting('wal_level') as wal_level,
           current_setting('kyber.read_ahead') as read_ahead
  `;
  await sql.end();
  const env = { timestamp: new Date().toISOString(), node: process.version, kyberRtt, sqlConnectRtt, kyberServer };
  writeFileSync(`${OUT_DIR}/env.json`, JSON.stringify(env, null, 2) + "\n");
}

// ---------- Leaderboard runner (Kyber vs SQL Connect) ----------
async function runLeaderboardBackend(mode, { writers = 1, rates, seconds = 4, isoCount = 50, isoPauseMs = 0 }) {
  const league = 1;
  const initRows = initialScores();
  const trials = [];
  let repeated = 0;
  let version = 0;
  let lastSeenBoard = null;
  let onBoard = null;

  let kyberWriter, kyberReader, kyberLive;
  let scWriters = [], scReader, scUnsub;
  const table = `bench_scores_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  if (mode === "kyber") {
    kyberWriter = postgres(KYBER_URL, { max: writers, onnotice: () => {} });
    kyberReader = postgres(KYBER_URL, { max: 1, onnotice: () => {} });
    await kyberWriter.unsafe(`create table public.${table}(id int primary key, league int not null, score int not null)`);
    await kyberWriter.unsafe(`create index on public.${table}(league, score desc, id)`);
    await kyberWriter.unsafe(
      `insert into public.${table}(id, league, score) select * from unnest($1::int[], $2::int[], $3::int[])`,
      [initRows.map((r) => r.id), initRows.map(() => league), initRows.map((r) => r.score)],
    );
    await kyberWriter.unsafe(`analyze public.${table}`);

    let initRes;
    const initDone = new Promise((r) => { initRes = r; });
    kyberLive = await kyberReader.watch(
      `select id, score from public.${table} where league = $1 order by score desc, id limit 10`,
      [league],
      {
        key: (r) => r.id,
        onValue: (rows) => {
          const norm = rows.map((r) => ({ id: Number(r.id), score: Number(r.score) }));
          if (lastSeenBoard && isDeepStrictEqual(norm, lastSeenBoard)) { repeated++; return; }
          lastSeenBoard = norm;
          if (initRes) { const fn = initRes; initRes = null; fn(norm); }
          if (onBoard) onBoard(norm, performance.now());
        },
        onError: (e) => { throw e; },
      },
    );
    const norm0 = kyberLive.data.map((r) => ({ id: Number(r.id), score: Number(r.score) }));
    if (initRes) { lastSeenBoard = norm0; const fn = initRes; initRes = null; fn(norm0); }
    await initDone;
  } else {
    for (let i = 0; i < writers; i++) scWriters.push(await makeSCWriter(`lb-w${i}`));
    scReader = makeSC("lb-r", true);
    // Seed 1,000 rows in batches of 100
    for (let i = 0; i < initRows.length; i += 100) {
      const batch = initRows.slice(i, i + 100).map((r) => ({ id: r.id, league, score: r.score }));
      await executeMutation(mutationRef(scWriters[0].dc, "SeedScores", { rows: batch }));
    }
    let initRes;
    const initDone = new Promise((r, rej) => {
      const t = setTimeout(() => rej(new Error("SC TopScores init timeout")), 20000);
      initRes = (v) => { clearTimeout(t); r(v); };
    });
    scUnsub = subscribe(
      queryRef(scReader.dc, "TopScores", { league }),
      (res) => {
        const norm = res.data.scores.map((r) => ({ id: Number(r.id), score: Number(r.score) }));
        if (lastSeenBoard && isDeepStrictEqual(norm, lastSeenBoard)) { repeated++; return; }
        lastSeenBoard = norm;
        if (initRes && verifyBoard(norm) === 0) { const fn = initRes; initRes = null; fn(norm); }
        if (onBoard) onBoard(norm, performance.now());
      },
      (err) => { console.error("SC LB SUB ERR:", err); },
    );
    await initDone;
  }

  let wIdx = 0;
  const writeOne = async (id, score) => {
    if (mode === "kyber") {
      await kyberWriter.unsafe(`update public.${table} set score = $1 where id = $2`, [score, id], { prepare: true });
    } else {
      const w = scWriters[(wIdx++) % scWriters.length];
      await executeMutation(mutationRef(w.dc, "SetScore", { id, league, score }));
    }
  };

  try {
    // Warmup 5 writes
    for (let i = 0; i < 5; i++) {
      version++;
      const { id, score } = writeForVersion(version);
      const target = version;
      let done;
      const p = new Promise((r, rej) => {
        const t = setTimeout(() => rej(new Error(`warmup timeout ${mode} v=${target}`)), 15000);
        done = () => { clearTimeout(t); r(); };
      });
      onBoard = (rows) => { if (verifyBoard(rows) === target) done(); };
      await writeOne(id, score);
      await p;
      onBoard = null;
      if (isoPauseMs > 0) await sleep(isoPauseMs);
    }

    // Isolated writes
    if (isoCount > 0) {
      const samples = [];
      const tStart = performance.now();
      if (isoPauseMs > 0) await sleep(isoPauseMs);
      for (let i = 0; i < isoCount; i++) {
        version++;
        const { id, score } = writeForVersion(version);
        const target = version;
        let done;
        const p = new Promise((r, rej) => {
          const t = setTimeout(() => rej(new Error(`iso timeout ${mode} v=${target}`)), 20000);
          done = (at) => { clearTimeout(t); r(at); };
        });
        onBoard = (rows, at) => {
          if (verifyBoard(rows) === target) { onBoard = null; done(at); }
        };
        const sent = performance.now();
        await writeOne(id, score);
        const ack = performance.now();
        const seen = await p;
        samples.push({ v: target, sent, ack, seen });
        if (isoPauseMs > 0) await sleep(isoPauseMs);
      }
      trials.push({
        kind: isoPauseMs > 0 ? `isolated_paused_${isoPauseMs}ms` : "isolated",
        offered: isoCount,
        duration: performance.now() - tStart,
        samples,
      });
    }

    // Scheduled rates
    for (const rate of rates) {
      // Reset table to version 0 before each rate so concurrent verifier starts clean
      version = 0;
      lastSeenBoard = null;
      if (mode === "kyber") {
        await kyberWriter.unsafe(
          `update public.${table} as t set score = v.score from unnest($1::int[], $2::int[]) as v(id, score) where t.id = v.id`,
          [initRows.map((r) => r.id), initRows.map((r) => r.score)],
        );
      } else {
        for (let i = 0; i < initRows.length; i += 100) {
          const batch = initRows.slice(i, i + 100).map((r) => ({ id: r.id, league, score: r.score }));
          await executeMutation(mutationRef(scWriters[0].dc, "SeedScores", { rows: batch }));
        }
        // Trigger one no-op SetScore on id=0 score=0 so TopScores refreshes back to v=0
        await executeMutation(mutationRef(scWriters[0].dc, "SetScore", { id: 0, league, score: 0 }));
      }
      // Wait for v=0 to settle on reader
      if (!lastSeenBoard || verifyBoard(lastSeenBoard) !== 0) {
        await new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error(`reset timeout ${mode} rate=${rate}`)), 20000);
          onBoard = (rows) => { if (verifyBoard(rows) === 0) { clearTimeout(t); onBoard = null; res(); } };
        });
      }
      await sleep(mode === "kyber" ? 250 : 1250);

      const offered = rate * seconds;
      const maxPending = 64;
      const samples = [];
      const sampleByV = new Map();
      const verifier = createConcurrentVerifier();
      let pending = 0;
      let sentCount = 0;
      let ackedPrefix = 0;
      const ackedSet = new Set();
      let writeErrors = 0;
      let drainRes = null;
      const byDoc = new Map();

      let draining = false;
      onBoard = (rows, at) => {
        const checked = verifier.verify(rows, sentCount, ackedPrefix, draining);
        if (checked && checked.v !== null) {
          const s = sampleByV.get(checked.v);
          if (s && s.seen === null) s.seen = at;
        }
        if (drainRes && sentCount > 0 && verifyBoard(rows) === sentCount) {
          const fn = drainRes; drainRes = null; fn();
        }
      };

      const start = performance.now();
      const inflight = [];
      for (let i = 0; i < offered; i++) {
        const due = start + (i * 1000) / rate;
        const waitMs = due - performance.now();
        if (waitMs > 1) await sleep(waitMs);
        if (pending >= maxPending) continue;
        const v = ++sentCount;
        const { id, score } = writeForVersion(v);
        const s = { v, sent: performance.now(), ack: null, seen: null };
        samples.push(s);
        sampleByV.set(v, s);
        pending++;

        // Chain per-id so demotion cannot overtake promotion on the same player
        const prev = byDoc.get(id) ?? Promise.resolve();
        const task = prev.then(async () => {
          s.sent = performance.now();
          try {
            await writeOne(id, score);
            s.ack = performance.now();
            ackedSet.add(v);
            while (ackedSet.has(ackedPrefix + 1)) ackedPrefix++;
          } catch {
            writeErrors++;
            s.ack = performance.now();
          } finally {
            pending--;
          }
        });
        byDoc.set(id, task.catch(() => {}));
        inflight.push(task);
      }
      await Promise.allSettled(inflight);
      const duration = performance.now() - start;
      draining = true;

      // Wait up to 10s for final board to arrive
      if (sentCount > 0 && (!lastSeenBoard || verifyBoard(lastSeenBoard) !== sentCount)) {
        await new Promise((res) => {
          const t = setTimeout(() => { drainRes = null; res(); }, 10000);
          drainRes = () => { clearTimeout(t); res(); };
        });
      }
      if (sentCount > 0 && lastSeenBoard && verifyBoard(lastSeenBoard) === sentCount) {
        const checked = verifier.verify(lastSeenBoard, sentCount, ackedPrefix, true);
        if (checked && checked.v !== null) {
          const s = sampleByV.get(checked.v);
          if (s && s.seen === null) s.seen = performance.now();
        }
      }
      onBoard = null;

      // Ensure final sample marked if verified
      const frames = freshFrames(samples, start, seconds);
      trials.push({
        kind: "paced",
        rate,
        offered,
        duration,
        start,
        frames,
        writeErrors,
        samples,
      });
      const seenCount = samples.filter((s) => s.seen !== null).length;
      const p50 = seenCount ? percentiles(samples.filter((s) => s.seen !== null).map((s) => s.seen - s.sent)).p50 : null;
      console.log(`  [${mode} w=${writers}] rate=${rate}/s: sent=${samples.length}/${offered} seen=${seenCount} (${(100*seenCount/offered).toFixed(1)}%) rate=${(seenCount*1000/duration).toFixed(1)}/s p50=${p50?.toFixed(2)}ms errs=${writeErrors}`);
    }
  } finally {
    if (kyberLive) await kyberLive.close();
    if (kyberReader) await kyberReader.end();
    if (kyberWriter) {
      await kyberWriter.unsafe(`drop table if exists public.${table}`).catch(() => {});
      await kyberWriter.end();
    }
    if (scUnsub) scUnsub();
    if (scReader) await scReader.close();
    for (const w of scWriters) await w.close();
  }
  return { mode, writers, repeated, hostLoad: loadavg(), trials };
}

if (WORKLOADS.includes("leaderboard")) {
  console.log("=== [1] Hosted Top-10 Leaderboard (1 writer, rotated) ===");
  const baseRates = list(args.rates, [60, 120, 240, 480, 960, 1920]);
  for (let r = 0; r < ROUNDS; r++) {
    const order = r % 2 === 0 ? ["kyber", "sqlconnect"] : ["sqlconnect", "kyber"];
    const rates = r % 2 === 0 ? baseRates : [...baseRates].reverse();
    for (const mode of order) {
      const isoCount = mode === "kyber" ? 50 : 15;
      console.log(`-- Round ${r + 1}/${ROUNDS}: ${mode} (1 writer, back-to-back iso n=${isoCount} + scheduled) --`);
      const res = await runLeaderboardBackend(mode, { writers: 1, rates, seconds: 4, isoCount, isoPauseMs: 0 });
      appendJsonl("leaderboard.jsonl", { round: r + 1, ...res });
      // Also run idle-spaced isolated writes (1,250 ms spacing) to clear SQL Connect's 1,000 ms production cooldown
      console.log(`-- Round ${r + 1}/${ROUNDS}: ${mode} (idle isolated with 1250ms spacing, n=15) --`);
      const resPaused = await runLeaderboardBackend(mode, { writers: 1, rates: [], seconds: 0, isoCount: 15, isoPauseMs: 1250 });
      appendJsonl("leaderboard-paused-iso.jsonl", { round: r + 1, ...resPaused });
    }
  }
}

if (WORKLOADS.includes("multiwriter")) {
  console.log("=== [2] Hosted Multi-writer Concurrency (8 writers, rotated) ===");
  const baseRates = list(args["multi-rates"], [240, 480, 960, 1920]);
  for (let r = 0; r < ROUNDS; r++) {
    const order = r % 2 === 0 ? ["kyber", "sqlconnect"] : ["sqlconnect", "kyber"];
    const rates = r % 2 === 0 ? baseRates : [...baseRates].reverse();
    for (const mode of order) {
      console.log(`-- Round ${r + 1}/${ROUNDS}: ${mode} (8 writers) --`);
      const res = await runLeaderboardBackend(mode, { writers: 8, rates, seconds: 4, isoCount: 0, isoPauseMs: 0 });
      appendJsonl("multiwriter.jsonl", { round: r + 1, ...res });
    }
  }
}

// ---------- Wire bandwidth (20 / 100 / 1,000 rows, demote & rename) ----------
async function runWireCell(mode, size, operation, writes = 25) {
  const table = `bench_wire_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let kyberWriter, kyberReader, kyberLive;
  let scWriter, scReader, scUnsub;
  let onBoard = null;
  let current = null;
  let repeats = 0;
  let leader = 1;
  let samples = [];

  if (mode === "kyber") {
    kyberWriter = postgres(KYBER_URL, { max: 1, onnotice: () => {} });
    await kyberWriter.unsafe(`create table public.${table}(id int primary key, name text not null, points int not null)`);
    await kyberWriter.unsafe(`insert into public.${table} select i, 'player-' || i, 5001 - i from generate_series(1, 5000) i`);
    await kyberWriter.unsafe(`create index on public.${table}(points desc, id)`);
    await kyberWriter.unsafe(`analyze public.${table}`);

    readerSockets.clear();
    captureReaderSockets = true;
    kyberReader = postgres(KYBER_URL, { max: 1, onnotice: () => {} });
    let initRes;
    const initDone = new Promise((r) => { initRes = r; });
    kyberLive = await kyberReader.watch(
      `select id, name, points from public.${table} order by points desc, id limit ${size}`,
      [],
      {
        key: (r) => r.id,
        onValue: (rows) => {
          const norm = rows.map((r) => ({ id: Number(r.id), name: r.name, points: Number(r.points) }));
          if (current && isDeepStrictEqual(norm, current)) { repeats++; return; }
          current = norm;
          if (initRes) { const fn = initRes; initRes = null; fn(norm); }
          if (onBoard) onBoard(norm, performance.now());
        },
        onError: (e) => { throw e; },
      },
    );
    captureReaderSockets = false;
    const norm0 = kyberLive.data.map((r) => ({ id: Number(r.id), name: r.name, points: Number(r.points) }));
    if (initRes) { current = norm0; const fn = initRes; initRes = null; fn(norm0); }
    await initDone;
  } else {
    scWriter = await makeSCWriter("wire-w");
    // Reset / seed 5,000 players if needed (only seed once per process or restore changed rows!)
    if (!globalThis.__scBoardSeeded) {
      console.log("  Seeding 5,000 BoardPlayer rows to SQL Connect...");
      for (let i = 1; i <= 5000; i += 100) {
        const batch = [];
        for (let j = i; j < i + 100 && j <= 5000; j++) {
          batch.push({ id: j, name: `player-${j}`, points: 5001 - j });
        }
        await executeMutation(mutationRef(scWriter.dc, "SeedBoard", { rows: batch }));
      }
      globalThis.__scBoardSeeded = true;
    } else {
      // Restore top 100 rows that prior cells might have demoted/renamed
      const restore = [];
      for (let j = 1; j <= 100; j++) restore.push({ id: j, name: `player-${j}`, points: 5001 - j });
      await executeMutation(mutationRef(scWriter.dc, "SeedBoard", { rows: restore }));
    }

    readerSockets.clear();
    captureReaderSockets = true;
    scReader = makeSC("wire-r", true);
    let initRes;
    const initDone = new Promise((r, rej) => {
      const t = setTimeout(() => rej(new Error(`SC wire init timeout size=${size}`)), 30000);
      initRes = (v) => { clearTimeout(t); r(v); };
    });
    scUnsub = subscribe(
      queryRef(scReader.dc, "TopBoard", { limit: size }),
      (res) => {
        const norm = res.data.boardPlayers.map((r) => ({ id: Number(r.id), name: r.name, points: Number(r.points) }));
        if (current && isDeepStrictEqual(norm, current)) { repeats++; return; }
        current = norm;
        if (initRes && norm.length === size && norm[0].id === 1) { const fn = initRes; initRes = null; fn(norm); }
        if (onBoard) onBoard(norm, performance.now());
      },
      (err) => { console.error("SC WIRE SUB ERR:", err); },
    );
    await initDone;
    captureReaderSockets = false;
  }

  try {
    // Wait 1,250 ms before each SQL Connect write so production's 1,000 ms cooldown never inflates wire latency
    await sleep(mode === "kyber" ? 200 : 1250);
    const before = readerBytes();
    for (let i = 0; i < writes; i++) {
      const expectedTopId = operation === "demote" ? leader + 1 : leader;
      const newName = `renamed-${i}`;
      let done;
      const p = new Promise((r, rej) => {
        const t = setTimeout(() => rej(new Error(`wire timeout ${mode} ${operation} size=${size} i=${i}`)), 20000);
        done = (at) => { clearTimeout(t); r(at); };
      });
      onBoard = (rows, at) => {
        if (operation === "demote") {
          if (rows[0]?.id === expectedTopId && rows.length === size) { onBoard = null; done(at); }
        } else {
          if (rows[0]?.id === leader && rows[0]?.name === newName && rows.length === size) { onBoard = null; done(at); }
        }
      };
      const sent = performance.now();
      if (mode === "kyber") {
        if (operation === "demote") {
          await kyberWriter.unsafe(`update public.${table} set points = 0 where id = $1`, [leader], { prepare: true });
        } else {
          await kyberWriter.unsafe(`update public.${table} set name = $1 where id = $2`, [newName, leader], { prepare: true });
        }
      } else {
        if (operation === "demote") {
          await executeMutation(mutationRef(scWriter.dc, "SetBoardPoints", { id: leader, points: 0 }));
        } else {
          await executeMutation(mutationRef(scWriter.dc, "SetBoardName", { id: leader, name: newName }));
        }
      }
      const ack = performance.now();
      const seen = await p;
      samples.push({ i, sent, ack, seen, fromSend: seen - sent, fromAck: seen - ack });
      if (operation === "demote") leader++;
      await sleep(mode === "kyber" ? 50 : 1250);
    }
    const received = readerBytes() - before;
    const perChange = received / writes;
    console.log(`  [wire ${mode}] op=${operation} size=${size}: ${perChange.toFixed(1)} B/change (total=${received}B, p50=${percentiles(samples.map((s) => s.fromSend)).p50.toFixed(2)}ms, readerSockets=${readerSockets.size})`);
    return { mode, operation, size, writes, received, repeats, readerSocketCount: readerSockets.size, samples };
  } finally {
    captureReaderSockets = false;
    if (kyberLive) await kyberLive.close();
    if (kyberReader) await kyberReader.end();
    if (kyberWriter) {
      await kyberWriter.unsafe(`drop table if exists public.${table}`).catch(() => {});
      await kyberWriter.end();
    }
    if (scUnsub) scUnsub();
    if (scReader) await scReader.close();
    if (scWriter) await scWriter.close();
  }
}

if (WORKLOADS.includes("wire")) {
  console.log("=== [3] Wire Bandwidth (20, 100, 1,000 rows, demote + rename, rotated) ===");
  const specs = [
    ["demote", 20],
    ["demote", 100],
    ["demote", 1000],
    ["rename", 1000],
  ];
  for (const [op, size] of specs) {
    for (let r = 0; r < ROUNDS; r++) {
      const order = r % 2 === 0 ? ["kyber", "sqlconnect"] : ["sqlconnect", "kyber"];
      for (const mode of order) {
        try {
          const wCount = mode === "kyber" ? 25 : 10;
          const res = await runWireCell(mode, size, op, wCount);
          appendJsonl("wire.jsonl", { round: r + 1, ...res });
        } catch (err) {
          console.error(`  [wire ${mode}] op=${op} size=${size} FAILED:`, err.message);
          appendJsonl("wire.jsonl", { round: r + 1, mode, operation: op, size, error: err.message });
        }
      }
    }
  }
}

// ---------- 1,000-room join (Kyber vs SQL Connect routed vs SQL Connect unrouted) ----------
async function ensureSCRoomsSeeded(data) {
  if (globalThis.__scRoomsSeeded) return;
  console.log(`  Seeding ${data.authors.length} authors and ${data.messages.length} messages to SQL Connect...`);
  const w = makeSC("rooms-seed", false);
  try {
    // Run 8 concurrent batch upserts of 100 rows so 40,000 rows seed in ~15 seconds
    const batchesA = [];
    for (let i = 0; i < data.authors.length; i += 100) batchesA.push(data.authors.slice(i, i + 100));
    const runPool = async (items, fn, conc = 8) => {
      let idx = 0;
      await Promise.all(Array.from({ length: conc }, async () => {
        while (idx < items.length) {
          const cur = items[idx++];
          await fn(cur);
        }
      }));
    };
    await runPool(batchesA, (batch) => executeMutation(mutationRef(w.dc, "SeedAuthors", { rows: batch })), 8);

    const batchesM = [];
    for (let i = 0; i < data.messages.length; i += 100) {
      batchesM.push(data.messages.slice(i, i + 100).map((m) => ({
        id: m.id, room: m.room, authorId: m.author, body: m.body,
      })));
    }
    await runPool(batchesM, (batch) => executeMutation(mutationRef(w.dc, "SeedMessages", { rows: batch })), 8);
    globalThis.__scRoomsSeeded = true;
    console.log("  SQL Connect rooms seeded.");
  } finally {
    await w.close();
  }
}

async function runRoomsBackend(mode, data, writes) {
  const names = data.authors.map((a) => a.name);
  const expected = (room) => data.rooms[room].map(({ id, author, body }) => [id, names[author], body]);
  const current = new Map();
  let pending = null;
  let extraSnapshots = 0;
  let initialRes;
  const initialDone = new Promise((r, rej) => {
    const t = setTimeout(() => rej(new Error(`rooms init timeout ${mode} (got ${current.size}/${data.rooms.length})`)), 180_000);
    initialRes = () => { clearTimeout(t); r(); };
  });

  function emit(room, rows) {
    const at = performance.now();
    const value = rows.map(({ id, name, body }) => [Number(id), name, body]);
    if (current.has(room)) {
      if (isDeepStrictEqual(value, current.get(room))) {
        extraSnapshots++;
        return;
      }
      if (pending?.waiting.has(room)) {
        assert.deepEqual(value, expected(room), `wrong result in room ${room}`);
        pending.waiting.delete(room);
        pending.arrivals.push({ room, at });
        if (!pending.waiting.size) pending.done.resolve();
      }
    }
    current.set(room, value);
    if (current.size === data.rooms.length && initialRes) {
      const fn = initialRes; initialRes = null; fn();
    }
  }

  let kyberWriter, kyberReader, kyberLives = [];
  let scWriter, scReaders = [], scUnsubs = [];
  const prefix = `bench_rm_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  if (mode === "kyber") {
    kyberWriter = postgres(KYBER_URL, { max: 1, onnotice: () => {} });
    kyberReader = postgres(KYBER_URL, { max: 1, onnotice: () => {} });
    await kyberWriter.unsafe(`create table public.${prefix}_authors(id int primary key, name text not null)`);
    await kyberWriter.unsafe(`create table public.${prefix}_messages(id int primary key, room int not null, author int not null references public.${prefix}_authors(id), body text not null)`);
    await kyberWriter.unsafe(`create index on public.${prefix}_messages(room, id)`);
    await kyberWriter.unsafe(`create index on public.${prefix}_messages(author)`);
    await kyberWriter.unsafe(
      `insert into public.${prefix}_authors(id, name) select * from unnest($1::int[], $2::text[])`,
      [data.authors.map((a) => a.id), data.authors.map((a) => a.name)],
    );
    await kyberWriter.unsafe(
      `insert into public.${prefix}_messages(id, room, author, body) select * from unnest($1::int[], $2::int[], $3::int[], $4::text[])`,
      [data.messages.map((m) => m.id), data.messages.map((m) => m.room), data.messages.map((m) => m.author), data.messages.map((m) => m.body)],
    );
    await kyberWriter.unsafe(`analyze public.${prefix}_authors, public.${prefix}_messages`);

    const q = `select m.id, a.name, m.body from public.${prefix}_messages m join public.${prefix}_authors a on a.id = m.author where m.room = $1 order by m.id`;
    const subStart = performance.now();
    for (let room = 0; room < data.rooms.length; room++) {
      const live = await kyberReader.watch(q, [room], {
        key: (r) => r.id,
        onValue: (rows) => emit(room, rows),
        onError: (e) => { throw e; },
      });
      kyberLives.push(live);
      emit(room, live.data);
    }
    await initialDone;
    console.log(`  [rooms kyber] subscribed 1,000 rooms in ${(performance.now() - subStart).toFixed(0)}ms`);
  } else {
    await ensureSCRoomsSeeded(data);
    scWriter = await makeSCWriter("rm-w");
    // Reset authors that might have been renamed
    const qName = mode === "sqlconnect-routed" ? "RoomMessagesRouted" : "RoomMessages";
    // Spread 1,000 subscriptions across 20 WebSockets (50 subs/WS) for steelmanned concurrency
    const readerCount = 20;
    for (let i = 0; i < readerCount; i++) scReaders.push(makeSC(`rm-r${i}`, true));
    const subStart = performance.now();
    for (let room = 0; room < data.rooms.length; room++) {
      const reader = scReaders[room % readerCount];
      const u = subscribe(
        queryRef(reader.dc, qName, { room }),
        (res) => {
          const rows = res.data.messages.map((m) => ({ id: m.id, name: m.author.name, body: m.body }));
          emit(room, rows);
        },
        (err) => { console.error(`SC ROOM ${room} ERR:`, err.message); },
      );
      scUnsubs.push(u);
      if (room % 50 === 49) await sleep(50);
    }
    await initialDone;
    console.log(`  [rooms ${mode}] subscribed ${data.rooms.length} rooms in ${(performance.now() - subStart).toFixed(0)}ms`);
  }

  try {
    // Wait for initial refreshes to quiet down (>1,000ms cooldown)
    await sleep(1250);
    extraSnapshots = 0;
    const samples = [];
    const lastRoomTouch = new Map();
    const warmup = mode === "sqlconnect-unrouted" ? 2 : 5;
    for (let i = -warmup; i < writes; i++) {
      const author = ((i + warmup) * 7919) % (names.length - 1);
      const name = `renamed-${mode}-${Date.now()}-${i + warmup}`;
      const roomsForAuthor = [...new Set(data.messages.slice(author * 3, author * 3 + 3).map((m) => m.room))];
      assert.equal(roomsForAuthor.length, 3);
      if (mode === "sqlconnect-routed") {
        // Ensure none of the 3 target rooms is within SQL Connect's 1,000 ms cooldown
        const now = performance.now();
        let waitNeed = 0;
        for (const rm of roomsForAuthor) {
          const prev = lastRoomTouch.get(rm);
          if (prev !== undefined) waitNeed = Math.max(waitNeed, 1250 - (now - prev));
        }
        if (waitNeed > 0) await sleep(waitNeed);
      }
      names[author] = name;
      pending = { waiting: new Set(roomsForAuthor), arrivals: [], done: Promise.withResolvers() };
      const extraBefore = extraSnapshots;
      const sent = performance.now();
      let lookupMs = 0;
      let ack;
      if (mode === "kyber") {
        await kyberWriter.unsafe(`update public.${prefix}_authors set name = $1 where id = $2`, [name, author], { prepare: true });
        ack = performance.now();
      } else if (mode === "sqlconnect-routed") {
        const lookupRes = await executeQuery(
          queryRef(scWriter.dc, "AuthorRooms", { authorId: author }),
          { fetchPolicy: QueryFetchPolicy.SERVER_ONLY },
        );
        const foundRooms = [...new Set(lookupRes.data.messages.map((m) => Number(m.room)))];
        lookupMs = performance.now() - sent;
        await executeMutation(mutationRef(scWriter.dc, "RenameAuthorRouted", { id: author, name, rooms: foundRooms }));
        ack = performance.now();
      } else {
        await executeMutation(mutationRef(scWriter.dc, "RenameAuthor", { id: author, name }));
        ack = performance.now();
      }
      await Promise.race([
        pending.done.promise,
        sleep(60_000).then(() => { throw new Error(`room rename timeout ${mode} i=${i} remaining=${[...pending.waiting]}`); }),
      ]);
      const last = pending.arrivals.at(-1).at;
      for (const rm of roomsForAuthor) lastRoomTouch.set(rm, last);
      // For unrouted mode, let the 997 spurious refreshes drain briefly so we count them accurately
      if (mode === "sqlconnect-unrouted") await sleep(3000);
      const extraDelta = extraSnapshots - extraBefore;
      if (i >= 0) {
        samples.push({
          author, sent, ack, lookupMs,
          fromSend: last - sent,
          fromLookup: last - (sent + lookupMs),
          fromAck: last - ack,
          extraDuringRename: extraDelta,
        });
      }
      pending = null;
      await sleep(mode === "kyber" ? 20 : mode === "sqlconnect-unrouted" ? 2000 : 100);
    }
    const p50 = percentiles(samples.map((s) => s.fromSend)).p50;
    const p95 = percentiles(samples.map((s) => s.fromSend)).p95;
    const wP50 = percentiles(samples.map((s) => s.ack - s.sent)).p50;
    const rP50 = percentiles(samples.map((s) => s.fromAck)).p50;
    console.log(`  [rooms ${mode}] writes=${writes}: p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms write=${wP50.toFixed(2)}ms replyToLast=${rP50.toFixed(2)}ms extraSnapshots=${extraSnapshots}`);
    return { mode, rooms: data.rooms.length, writes, extraSnapshots, hostLoad: loadavg(), samples };
  } finally {
    for (const l of kyberLives) await l.close().catch(() => {});
    if (kyberReader) await kyberReader.end();
    if (kyberWriter) {
      await kyberWriter.unsafe(`drop table if exists public.${prefix}_messages, public.${prefix}_authors`).catch(() => {});
      await kyberWriter.end();
    }
    for (const u of scUnsubs) { try { u(); } catch {} }
    for (const r of scReaders) await r.close();
    if (scWriter) await scWriter.close();
  }
}

if (WORKLOADS.includes("rooms")) {
  console.log("=== [4] 1,000-room Chat Join (Kyber vs SQL Connect routed vs SQL Connect unrouted) ===");
  const data = fixture(1000);
  for (let r = 0; r < ROUNDS; r++) {
    const order = r % 2 === 0 ? ["kyber", "sqlconnect-routed"] : ["sqlconnect-routed", "kyber"];
    for (const mode of order) {
      try {
        const res = await runRoomsBackend(mode, data, 50);
        appendJsonl("rooms.jsonl", { round: r + 1, ...res });
      } catch (err) {
        console.error(`  [rooms ${mode}] FAILED:`, err.message);
        appendJsonl("rooms.jsonl", { round: r + 1, mode, error: err.message });
      }
    }
  }
  // One dedicated measurement of unrouted SQL Connect (5 warm renames, since each rename refreshes all 1,000 rooms)
  try {
    const resUnrouted = await runRoomsBackend("sqlconnect-unrouted", data, 5);
    appendJsonl("rooms.jsonl", { round: 1, ...resUnrouted });
  } catch (err) {
    console.error("  [rooms sqlconnect-unrouted] FAILED:", err.message);
    appendJsonl("rooms.jsonl", { round: 1, mode: "sqlconnect-unrouted", error: err.message });
  }
}

console.log("=== ALL REQUESTED WORKLOADS COMPLETE ===");
process.exit(0);
