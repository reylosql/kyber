#!/usr/bin/env node
// Zero-dependency offline verifier for benchmarks/README.md, the site's
// charts (site/lib/bench-data.ts) and the site pages that copy its tables.
// Recomputes every table cell and chart value directly from
// benchmarks/data/*.jsonl.gz and env*.json, checks raw sample invariants
// (monotonic timestamps, full sample counts, round rotation, and zero spurious
// updates), and exits nonzero on any discrepancy.
//
// Usage:
//   node benchmarks/verify.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { freshFrames } from "../kybersql/bench/rooms/refresh.mjs";
import { percentiles } from "../kybersql/bench/rooms/workload.mjs";

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(BENCH_DIR, "data");
const README_PATH = join(BENCH_DIR, "README.md");

function readJsonlGz(filename) {
  const full = join(DATA_DIR, filename);
  assert.ok(existsSync(full), `Missing archive: ${filename}`);
  const text = gunzipSync(readFileSync(full)).toString("utf8");
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function readJson(filename) {
  const full = join(DATA_DIR, filename);
  assert.ok(existsSync(full), `Missing metadata: ${filename}`);
  return JSON.parse(readFileSync(full, "utf8"));
}

function checkRotation(rows, expectedSystems, label) {
  const n = expectedSystems.length;
  assert.equal(rows.length % n, 0, `${label}: line count ${rows.length} not divisible by ${n}`);
  const rounds = rows.length / n;
  const want = [...expectedSystems].sort().join(",");
  for (let r = 0; r < rounds; r++) {
    const slice = rows.slice(r * n, (r + 1) * n).map((x) => x.mode ?? x.label);
    assert.equal([...slice].sort().join(","), want, `${label} round ${r + 1}: missing/duplicate system (${slice.join(",")})`);
  }
  return rounds;
}

function summarizeLeaderboard(rows, expectedSystems, label, { expectedIso = 100, checkRot = true } = {}) {
  const rounds = checkRot ? checkRotation(rows, expectedSystems, label) : rows.length;
  const groups = new Map();
  for (const row of rows) {
    const w = row.writers ?? 1;
    if (row.mode !== "changes" && w === 1) {
      assert.equal(row.repeated, 0, `${label} ${row.mode}: expected 0 repeated snapshots, got ${row.repeated}`);
    }
    for (const t of row.trials) {
      if (t.kind === "serial") continue;
      const key = `${t.kind}:${w}:${t.rate ?? "iso"}:${row.mode}`;
      if (!groups.has(key)) {
        groups.set(key, {
          mode: row.mode, w, kind: t.kind, rate: t.rate, offered: 0, writes: 0, duration: 0,
          seconds: 0, frames: 0, send: [], write: [], reply: [], gaps: [], runs: [],
        });
      }
      const g = groups.get(key);
      assert.ok(t.samples.length > 0 && t.samples.length <= t.offered, `${label}: invalid sample count`);
      assert.ok(t.samples.at(-1).seen !== null, `${label}: final write not delivered`);
      const seen = t.samples.filter((s) => s.seen !== null);
      for (const s of seen) {
        assert.ok(s.seen >= s.sent && s.ack >= s.sent, `${label}: non-monotonic timestamp`);
      }
      if (t.kind === "isolated") {
        assert.equal(seen.length, expectedIso, `${label} ${row.mode}: expected ${expectedIso} isolated writes`);
        g.runs.push(percentiles(seen.map((s) => s.seen - s.sent)).p50.toFixed(2));
      } else {
        const sec = t.offered / t.rate;
        const frames = freshFrames(t.samples, t.start, sec);
        g.frames += frames;
        g.seconds += sec;
        g.runs.push((frames / sec).toFixed(1));
        const byArrival = [...seen].sort((a, b) => a.seen - b.seen);
        for (let i = 1; i < byArrival.length; i++) g.gaps.push(byArrival[i].seen - byArrival[i - 1].seen);
      }
      g.offered += t.offered;
      g.writes += t.samples.length;
      g.duration += t.duration;
      g.send.push(...seen.map((s) => s.seen - s.sent));
      g.write.push(...t.samples.map((s) => s.ack - s.sent));
      g.reply.push(...seen.map((s) => s.seen - s.ack));
    }
  }
  return { rounds, groups };
}

function summarizeRooms(rows, expectedSystems, label) {
  const rounds = checkRotation(rows, expectedSystems, label);
  const byMode = new Map();
  for (const r of rows) {
    assert.equal(r.rooms, 1000, `${label}: expected 1000 rooms`);
    assert.equal(r.samples.length, r.writes, `${label}: sample count mismatch`);
    assert.equal(r.extraSnapshots, 0, `${label} ${r.mode}: expected 0 extra snapshots, got ${r.extraSnapshots}`);
    if (!byMode.has(r.mode)) byMode.set(r.mode, { send: [], write: [], ack: [], runs: [] });
    const g = byMode.get(r.mode);
    const runSend = [];
    for (const s of r.samples) {
      assert.equal(new Set(s.arrivals.map((a) => a.room)).size, 3, `${label}: expected 3 distinct rooms`);
      g.send.push(s.fromSend);
      g.write.push(s.ack - s.sent);
      g.ack.push(s.fromAck);
      runSend.push(s.fromSend);
    }
    g.runs.push(percentiles(runSend).p50.toFixed(2));
  }
  return { rounds, byMode };
}

function summarizeWire(rows, expectedSystems, label) {
  const bySpec = new Map();
  for (const r of rows) {
    const spec = `${r.operation ?? "demote"}:${r.size}`;
    if (!bySpec.has(spec)) bySpec.set(spec, []);
    bySpec.get(spec).push(r);
  }
  const byKey = new Map();
  for (const [spec, list] of bySpec) {
    checkRotation(list, expectedSystems, `${label} (${spec})`);
    for (const r of list) {
      assert.ok(r.writes > 0 && r.samples.length === r.writes && r.received > 0);
      assert.equal(r.repeats ?? 0, 0, `${label} ${r.mode}: unexpected repeats`);
      const k = `${spec}:${r.mode}`;
      if (!byKey.has(k)) byKey.set(k, { writes: 0, received: 0, send: [] });
      const g = byKey.get(k);
      g.writes += r.writes;
      g.received += r.received;
      for (const s of r.samples) g.send.push(s.fromSend);
    }
  }
  return byKey;
}

function summarizeOverhead(rows, label) {
  const labels = ["plain-replica", "plain-logical", "kyber-idle", "kyber-1000"];
  const rounds = checkRotation(rows, labels, label);
  const byLabel = new Map();
  for (const r of rows) {
    if (r.label === "kyber-1000") {
      assert.equal(r.activeQueries, 1000);
      assert.equal(r.spuriousNotifications, 0, `${label}: expected 0 spurious notifications`);
    }
    if (!byLabel.has(r.label)) byLabel.set(r.label, { isoP50: [], isoP95: [], susRate: [], susP50: [] });
    const g = byLabel.get(r.label);
    g.isoP50.push(r.isolated.p50);
    g.isoP95.push(r.isolated.p95);
    g.susRate.push(r.sustained.writesPerSec);
    g.susP50.push(r.sustained.p50);
  }
  return { rounds, byLabel };
}

function summarizeNotify(rows, label) {
  const modes = ["plain", "notify", "kyber"];
  const rounds = checkRotation(rows, modes, label);
  const byKey = new Map();
  for (const r of rows) {
    assert.equal(r.workload, "concurrent", `${label}: unexpected workload ${r.workload}`);
    assert.equal(r.fsync, "on", `${label}: expected fsync=on`);
    assert.equal(r.synchronous_commit, "on", `${label}: expected synchronous_commit=on`);
    if (r.mode === "kyber") {
      assert.equal(r.wal_level, "logical", `${label}: expected wal_level=logical for kyber`);
      assert.equal(r.hasKyber, true, `${label}: expected kyber extension installed`);
    } else {
      assert.equal(r.wal_level, "replica", `${label}: expected wal_level=replica for ${r.mode}`);
      assert.equal(r.hasKyber, false, `${label}: expected stock Postgres without kyber for ${r.mode}`);
    }
    assert.deepEqual([...r.order].sort((a, b) => a - b), [1, 8, 32, 64], `${label}: missing concurrency level`);
    for (const e of r.results) {
      assert.ok(e.ops > 0 && e.writesPerSec > 0, `${label}: invalid ops`);
      if (r.mode === "notify") {
        assert.equal(e.notifications, e.ops, `${label}: expected 100% drained notifications`);
      } else if (r.mode === "kyber") {
        assert.equal(e.activeQueries, 1000, `${label}: expected 1,000 active live queries`);
        assert.ok(e.deliveries > 0, `${label}: expected active Kyber deliveries`);
      }
      const key = `${e.concurrency}:${r.mode}`;
      if (!byKey.has(key)) byKey.set(key, { wps: [], p50: [], p95: [] });
      const g = byKey.get(key);
      g.wps.push(e.writesPerSec);
      g.p50.push(e.commitLatency.p50);
      g.p95.push(e.commitLatency.p95);
    }
  }
  return { rounds, byKey };
}

// Parse every Markdown table grouped under its heading path (preserving multiple tables per heading).
function parseMarkdownTables(md) {
  const lines = md.split("\n");
  let h2 = "";
  let h3 = "";
  const tables = new Map();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("## ")) { h2 = line.slice(3).trim(); h3 = ""; i++; continue; }
    if (line.startsWith("### ")) { h3 = line.slice(4).trim(); i++; continue; }
    if (line.startsWith("| ") && lines[i + 1]?.startsWith("| ---")) {
      const headers = line.split("|").slice(1, -1).map((c) => c.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].startsWith("| ")) {
        const cells = lines[i].split("|").slice(1, -1).map((c) => c.trim().replaceAll("**", ""));
        rows.push(Object.fromEntries(headers.map((h, idx) => [h, cells[idx]])));
        i++;
      }
      const key = h3 ? `${h2} > ${h3}` : h2;
      if (!tables.has(key)) tables.set(key, []);
      tables.get(key).push({ headers, rows });
      continue;
    }
    i++;
  }
  return tables;
}

const MODE_LABELS = {
  kyber: /^Kyber/,
  neon: /^Neon Realtime/,
  firestore: /^Cloud Firestore/,
  convex: /^Convex/,
  changes: /^(Hosted )?Supabase( Postgres Changes)?(\s*\(|$)/,
  broadcast: /^Supabase Broadcast/,
};

function findRow(rows, mode, extraFilter = () => true) {
  const re = MODE_LABELS[mode];
  const found = rows.find((r) => re.test(r.System ?? r.Endpoint ?? "") && extraFilter(r));
  assert.ok(found, `Missing table row for mode=${mode}`);
  return found;
}

const fmt = (n, d = 2) => n.toFixed(d);
const fmtInt = (n) => Math.round(n).toLocaleString("en-US");
const fmtNum = (n, d = 1) => {
  const [whole, frac] = n.toFixed(d).split(".");
  const withCommas = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac !== undefined ? `${withCommas}.${frac}` : withCommas;
};

let cellsChecked = 0;
function eq(actual, expected, ctx) {
  assert.equal(actual, expected, `Table mismatch at ${ctx}: README has "${actual}", raw data gives "${expected}"`);
  cellsChecked++;
}

function verifyPivotedAndDetails(sectionTables, groups, systems, rates, w, tag) {
  assert.equal(sectionTables.length, 3, `${tag}: expected 3 tables (delivered %, latency, details), got ${sectionTables.length}`);
  const [tPct, tLat, tDetails] = sectionTables;
  for (const mode of systems) {
    const rb = findRow(tPct.rows, mode);
    const rl = findRow(tLat.rows, mode);
    for (const rate of rates) {
      const col = `${fmtInt(rate)}/s`;
      const g = groups.get(`paced:${w}:${rate}:${mode}`);
      eq(rb[col], `${fmtNum(100 * g.send.length / g.offered, 1)}%`, `${tag} delivered% ${mode} ${col}`);
      eq(rl[col], fmtNum(percentiles(g.send).p50, 2), `${tag} latency ${mode} ${col}`);
      const rd = findRow(tDetails.rows, mode, (r) => r["Scheduled/s"] === fmtInt(rate));
      eq(rd["Writes sent"], `${Math.round(100 * g.writes / g.offered)}%`, `${tag} details ${rate} ${mode} sent%`);
      eq(rd["Updates/s"], fmtNum(g.send.length * 1000 / g.duration, 1), `${tag} details ${rate} ${mode} rate`);
      eq(rd["Median from send (ms)"], fmtNum(percentiles(g.send).p50, 2), `${tag} details ${rate} ${mode} p50`);
      eq(rd["Reply to result (ms)"], fmtNum(percentiles(g.reply).p50, 2), `${tag} details ${rate} ${mode} reply`);
      eq(rd["Median gap (ms)"], fmtNum(percentiles(g.gaps).p50, 2), `${tag} details ${rate} ${mode} gap`);
    }
  }
}

function highestMeeting(groups, mode, w, rates, pctThreshold) {
  let best = null;
  for (const rate of rates) {
    const g = groups.get(`paced:${w}:${rate}:${mode}`);
    if ((100 * g.send.length / g.offered) >= pctThreshold) best = rate;
  }
  if (best === null) return `< ${fmtInt(rates[0])}/s`;
  if (best === rates.at(-1)) {
    const g = groups.get(`paced:${w}:${best}:${mode}`);
    if (pctThreshold === 50 && (100 * g.send.length / g.offered) >= 50) return `> ${fmtInt(best)}/s`;
  }
  return `${fmtInt(best)}/s`;
}

const tables = parseMarkdownTables(readFileSync(README_PATH, "utf8"));
const envHosted = readJson("env-hosted.json");
const envSh = readJson("env.json");
assert.equal(envSh.kyberSettings.readAhead, "on");
assert.equal(envSh.kyberSettings.fsync, "on");
assert.equal(envSh.kyberSettings.synchronousCommit, "on");
assert.equal(envSh.topology, "two-vm-dedicated-db");
assert.ok(envSh.vpcTcpRtt?.p50Ms > 0, "Missing self-hosted VPC RTT");
assert.equal(envHosted.rotatedFiveWayRun.serverInfo.neon.pooled, false);

// 1. Self-hosted leaderboard + rooms
const shSystems = ["kyber", "convex", "changes", "broadcast"];
const shRates = [60, 120, 240, 480, 960, 1920];
const shLb = summarizeLeaderboard(readJsonlGz("leaderboard-self-hosted.jsonl.gz"), shSystems, "self-hosted leaderboard");
for (const mode of shSystems) {
  const g = shLb.groups.get(`isolated:1:iso:${mode}`);
  const row = findRow(tables.get("Self-hosted leaderboard > One write at a time")[0].rows, mode);
  eq(row["Median (ms)"], fmt(percentiles(g.send).p50), `SH iso ${mode} median`);
  eq(row["p95 (ms)"], fmt(percentiles(g.send).p95), `SH iso ${mode} p95`);
  eq(row["Write reply (ms)"], fmt(percentiles(g.write).p50), `SH iso ${mode} write`);
  eq(row["Reply to board (ms)"], fmt(percentiles(g.reply).p50), `SH iso ${mode} reply`);
}
verifyPivotedAndDetails(tables.get("Self-hosted leaderboard > Writes on a schedule"), shLb.groups, shSystems, shRates, 1, "SH scheduled");
for (const mode of shSystems) {
  const g = shLb.groups.get(`paced:1:60:${mode}`);
  const row = findRow(tables.get("Self-hosted leaderboard > 60 Hz delivery")[0].rows, mode);
  eq(row["60 Hz intervals hit"], `${fmt(100 * g.frames / (g.seconds * 60), 1)}%`, `SH 60Hz ${mode} pct`);
  eq(row["Updates/s"], fmt(g.frames / g.seconds, 1), `SH 60Hz ${mode}`);
}

const shRm = summarizeRooms(readJsonlGz("rooms-self-hosted.jsonl.gz"), shSystems, "self-hosted rooms");
for (const mode of shSystems) {
  const g = shRm.byMode.get(mode);
  const row = findRow(tables.get("Self-hosted 1,000-room join > Warm renames")[0].rows, mode);
  eq(row["Median (ms)"], fmt(percentiles(g.send).p50), `SH rooms ${mode} p50`);
  eq(row["p95 (ms)"], fmt(percentiles(g.send).p95), `SH rooms ${mode} p95`);
  eq(row["p99 (ms)"], fmt(percentiles(g.send).p99), `SH rooms ${mode} p99`);
  eq(row["Write reply (ms)"], fmt(percentiles(g.write).p50), `SH rooms ${mode} write`);
  eq(row["Reply to last room (ms)"], fmt(percentiles(g.ack).p50), `SH rooms ${mode} ack`);
}

// 2. Hosted leaderboard + rooms
const hoSystems = ["kyber", "neon", "firestore", "convex", "changes"];
const hoLb = summarizeLeaderboard(readJsonlGz("leaderboard-hosted.jsonl.gz"), hoSystems, "hosted leaderboard");
const rttMap = {
  kyber: envHosted.rotatedFiveWayRun.tcpRtt.kyberPostgres.p50Ms,
  neon: envHosted.rotatedFiveWayRun.tcpRtt.neonRealtime.p50Ms,
  firestore: envHosted.rotatedFiveWayRun.tcpRtt.firestore.p50Ms,
  convex: envHosted.rotatedFiveWayRun.tcpRtt.convexCloud.p50Ms,
  changes: envHosted.rotatedFiveWayRun.tcpRtt.supabaseRealtime.p50Ms,
};
for (const mode of hoSystems) {
  const g = hoLb.groups.get(`isolated:1:iso:${mode}`);
  const row = findRow(tables.get("Hosted leaderboard > One write at a time")[0].rows, mode);
  eq(row["TCP RTT (ms)"], fmt(rttMap[mode]), `HO iso ${mode} rtt`);
  eq(row["Median (ms)"], fmt(percentiles(g.send).p50), `HO iso ${mode} median`);
  eq(row["p95 (ms)"], fmt(percentiles(g.send).p95), `HO iso ${mode} p95`);
  eq(row["Write reply (ms)"], fmt(percentiles(g.write).p50), `HO iso ${mode} write`);
  eq(row["Reply to board (ms)"], fmt(percentiles(g.reply).p50), `HO iso ${mode} reply`);
}
verifyPivotedAndDetails(tables.get("Hosted leaderboard > Writes on a schedule"), hoLb.groups, hoSystems, shRates, 1, "HO scheduled");
for (const mode of hoSystems) {
  const g = hoLb.groups.get(`paced:1:60:${mode}`);
  const row = findRow(tables.get("Hosted leaderboard > 60 Hz delivery")[0].rows, mode);
  eq(row["60 Hz intervals hit"], `${fmt(100 * g.frames / (g.seconds * 60), 1)}%`, `HO 60Hz ${mode} pct`);
  eq(row["Updates/s"], fmt(g.frames / g.seconds, 1), `HO 60Hz ${mode}`);
}

const hoRm = summarizeRooms(readJsonlGz("rooms-hosted.jsonl.gz"), hoSystems, "hosted rooms");
for (const mode of hoSystems) {
  const g = hoRm.byMode.get(mode);
  const row = findRow(tables.get("Hosted 1,000-room join")[0].rows, mode);
  eq(row["Median (ms)"], fmt(percentiles(g.send).p50), `HO rooms ${mode} p50`);
  eq(row["p95 (ms)"], fmt(percentiles(g.send).p95), `HO rooms ${mode} p95`);
  eq(row["p99 (ms)"], fmt(percentiles(g.send).p99), `HO rooms ${mode} p99`);
  eq(row["Write reply (ms)"], fmt(percentiles(g.write).p50), `HO rooms ${mode} write`);
  eq(row["Reply to last room (ms)"], fmt(percentiles(g.ack).p50), `HO rooms ${mode} ack`);
}

// 3. Multi-writer concurrency (8 writers)
const mwRates = [240, 480, 960, 1920];
const hoMwSystems = ["kyber", "neon", "firestore", "convex", "changes"];
const hoMw = summarizeLeaderboard(readJsonlGz("multiwriter-hosted.jsonl.gz"), hoMwSystems, "hosted multiwriter", { expectedIso: 20 });
verifyPivotedAndDetails(tables.get("Multi-writer concurrency > Hosted (8 concurrent writers)"), hoMw.groups, hoMwSystems, mwRates, 8, "HO 8w");

const shMwSystems = ["kyber", "convex", "changes", "broadcast"];
const shMw = summarizeLeaderboard(readJsonlGz("multiwriter-self-hosted.jsonl.gz"), shMwSystems, "self-hosted multiwriter", { expectedIso: 20 });
verifyPivotedAndDetails(tables.get("Multi-writer concurrency > Self-hosted (8 concurrent writers)"), shMw.groups, shMwSystems, mwRates, 8, "SH 8w");

// 4. Delivery ceilings (uniform 60..1920/s sweeps + Kyber saturation ramps)
for (const mode of hoSystems) {
  const row = findRow(tables.get("Delivery ceilings > Hosted Northern Virginia ceilings")[0].rows, mode);
  eq(row["≥99% delivered"], highestMeeting(hoLb.groups, mode, 1, shRates, 99), `HO ceiling 99 ${mode}`);
  eq(row["≥95% delivered"], highestMeeting(hoLb.groups, mode, 1, shRates, 95), `HO ceiling 95 ${mode}`);
  eq(row["≥50% delivered"], highestMeeting(hoLb.groups, mode, 1, shRates, 50), `HO ceiling 50 ${mode}`);
}
for (const mode of shSystems) {
  const row = findRow(tables.get("Delivery ceilings > Self-hosted ceilings")[0].rows, mode);
  eq(row["≥99% delivered"], highestMeeting(shLb.groups, mode, 1, shRates, 99), `SH ceiling 99 ${mode}`);
  eq(row["≥95% delivered"], highestMeeting(shLb.groups, mode, 1, shRates, 95), `SH ceiling 95 ${mode}`);
  eq(row["≥50% delivered"], highestMeeting(shLb.groups, mode, 1, shRates, 50), `SH ceiling 50 ${mode}`);
}

const rampHo = summarizeLeaderboard(readJsonlGz("ceiling-hosted-kyber.jsonl.gz"), ["kyber"], "hosted kyber ramp", { expectedIso: 10, checkRot: false });
const rampSh = summarizeLeaderboard(readJsonlGz("ceiling-self-hosted.jsonl.gz"), ["kyber"], "self-hosted kyber ramp", { expectedIso: 10, checkRot: false });
const [tRampMat, tRampDet] = tables.get("Delivery ceilings > Kyber saturation ramp");
const rampSpecs = [
  { label: "Hosted TLS (1 writer)", groups: rampHo.groups, w: 1, rates: [960, 1440, 1920, 2880, 3840] },
  { label: "Hosted TLS (8 writers)", groups: rampHo.groups, w: 8, rates: [960, 1440, 1920, 2880, 3840, 5760, 7680] },
  { label: "Self-hosted (1 writer)", groups: rampSh.groups, w: 1, rates: [480, 960, 1440, 1920, 2880, 3840] },
  { label: "Self-hosted (8 writers)", groups: rampSh.groups, w: 8, rates: [480, 960, 1440, 1920, 2880, 3840, 5760, 7680] },
];
for (const spec of rampSpecs) {
  const rm = tRampMat.rows.find((r) => r["Deployment & writers"] === spec.label);
  assert.ok(rm, `Missing ramp matrix row: ${spec.label}`);
  for (const rate of spec.rates) {
    const col = `${fmtInt(rate)}/s`;
    const g = spec.groups.get(`paced:${spec.w}:${rate}:kyber`);
    const deliv = `${fmtNum(100 * g.send.length / g.offered, 1)}%`;
    eq(rm[col], deliv, `ramp matrix ${spec.label} ${col}`);
    const rd = tRampDet.rows.find((r) => r["Deployment & writers"] === spec.label && r["Offered/s"] === fmtInt(rate));
    assert.ok(rd, `Missing ramp detail row: ${spec.label} ${rate}`);
    eq(rd["Writes sent"], `${Math.round(100 * g.writes / g.offered)}%`, `ramp det ${spec.label} ${rate} sent`);
    eq(rd["Delivered %"], deliv, `ramp det ${spec.label} ${rate} deliv`);
    eq(rd["Updates/s"], fmtNum(g.send.length * 1000 / g.duration, 1), `ramp det ${spec.label} ${rate} bps`);
    eq(rd["Median from send (ms)"], fmtNum(percentiles(g.send).p50, 2), `ramp det ${spec.label} ${rate} p50`);
    eq(rd["Reply to result (ms)"], fmtNum(percentiles(g.reply).p50, 2), `ramp det ${spec.label} ${rate} reply`);
  }
}

// 5. Wire bandwidth (hosted + self-hosted)
const hoWire = summarizeWire(readJsonlGz("wire-hosted.jsonl.gz"), hoSystems, "hosted wire");
for (const mode of hoSystems) {
  const row = findRow(tables.get("Wire bandwidth > Hosted (TLS)")[0].rows, mode);
  eq(row["20 rows (B/change)"], fmtNum(hoWire.get(`demote:20:${mode}`).received / hoWire.get(`demote:20:${mode}`).writes, 1), `HO wire 20 ${mode}`);
  eq(row["100 rows (B/change)"], fmtNum(hoWire.get(`demote:100:${mode}`).received / hoWire.get(`demote:100:${mode}`).writes, 1), `HO wire 100 ${mode}`);
  eq(row["1,000 rows demote (B/change)"], fmtNum(hoWire.get(`demote:1000:${mode}`).received / hoWire.get(`demote:1000:${mode}`).writes, 1), `HO wire 1000d ${mode}`);
  eq(row["1,000 rows rename (B/change)"], fmtNum(hoWire.get(`rename:1000:${mode}`).received / hoWire.get(`rename:1000:${mode}`).writes, 1), `HO wire 1000r ${mode}`);
  eq(row["1,000-row demote p50 (ms)"], fmtNum(percentiles(hoWire.get(`demote:1000:${mode}`).send).p50, 2), `HO wire 1000d p50 ${mode}`);
}

const shWire = summarizeWire(readJsonlGz("wire-self-hosted.jsonl.gz"), shSystems, "self-hosted wire");
for (const mode of shSystems) {
  const row = findRow(tables.get("Wire bandwidth > Self-hosted (plain TCP/WS)")[0].rows, mode);
  eq(row["20 rows (B/change)"], fmtNum(shWire.get(`demote:20:${mode}`).received / shWire.get(`demote:20:${mode}`).writes, 1), `SH wire 20 ${mode}`);
  eq(row["100 rows (B/change)"], fmtNum(shWire.get(`demote:100:${mode}`).received / shWire.get(`demote:100:${mode}`).writes, 1), `SH wire 100 ${mode}`);
  eq(row["1,000 rows demote (B/change)"], fmtNum(shWire.get(`demote:1000:${mode}`).received / shWire.get(`demote:1000:${mode}`).writes, 1), `SH wire 1000d ${mode}`);
  eq(row["1,000 rows rename (B/change)"], fmtNum(shWire.get(`rename:1000:${mode}`).received / shWire.get(`rename:1000:${mode}`).writes, 1), `SH wire 1000r ${mode}`);
  eq(row["1,000-row demote p50 (ms)"], fmtNum(percentiles(shWire.get(`demote:1000:${mode}`).send).p50, 2), `SH wire 1000d p50 ${mode}`);
}

// 6. Unwatched-table Postgres overhead
const ovh = summarizeOverhead(readJsonlGz("overhead-self-hosted.jsonl.gz"), "self-hosted overhead");
const tOvh = tables.get("Unwatched-table Postgres overhead")[0].rows;
const ovhMap = {
  "plain-replica": /Plain Postgres.*replica/,
  "plain-logical": /Plain Postgres.*logical/,
  "kyber-idle": /Kyber preloaded, 0 live/,
  "kyber-1000": /Kyber preloaded, 1,000 live/,
};
for (const [k, re] of Object.entries(ovhMap)) {
  const g = ovh.byLabel.get(k);
  const row = tOvh.find((r) => re.test(r.Configuration ?? ""));
  assert.ok(row, `Missing overhead row for ${k}`);
  eq(row["Isolated p50 (ms)"], fmt(percentiles(g.isoP50).p50), `overhead ${k} iso p50`);
  eq(row["Isolated p95 (ms)"], fmt(percentiles(g.isoP95).p50), `overhead ${k} iso p95`);
  eq(row["Sustained writes/s"], fmtNum(percentiles(g.susRate).p50, 1), `overhead ${k} sus rate`);
  eq(row["Sustained p50 (ms)"], fmt(percentiles(g.susP50).p50), `overhead ${k} sus p50`);
}

// 7. Postgres LISTEN/NOTIFY concurrency
const nfy = summarizeNotify(readJsonlGz("notify-self-hosted.jsonl.gz"), "self-hosted notify");
const nfyTables = tables.get("Postgres LISTEN/NOTIFY concurrency");
assert.equal(nfyTables.length, 3, `Expected 3 LISTEN/NOTIFY tables, got ${nfyTables.length}`);
const [tNfyWps, tNfyLat, tNfyDet] = nfyTables;
const nfyMap = {
  plain: /^Plain Postgres/,
  kyber: /^Kyber/,
  notify: /^Bare `NOTIFY`/,
};
for (const [mode, re] of Object.entries(nfyMap)) {
  const rw = tNfyWps.rows.find((r) => re.test(r.Configuration ?? ""));
  const rl = tNfyLat.rows.find((r) => re.test(r.Configuration ?? ""));
  assert.ok(rw && rl, `Missing LISTEN/NOTIFY pivoted row for ${mode}`);
  for (const c of [1, 8, 32, 64]) {
    const col = c === 1 ? "1 writer" : `${c} writers`;
    const g = nfy.byKey.get(`${c}:${mode}`);
    eq(rw[col], fmtInt(percentiles(g.wps).p50), `notify wps ${mode} ${col}`);
    eq(rl[col], fmt(percentiles(g.p50).p50), `notify p50 ${mode} ${col}`);
    const rd = tNfyDet.rows.find((r) => r.Writers === String(c) && re.test(r.Configuration ?? ""));
    assert.ok(rd, `Missing LISTEN/NOTIFY detail row for ${c} ${mode}`);
    eq(rd["Writes/s"], fmtInt(percentiles(g.wps).p50), `notify det wps ${c} ${mode}`);
    eq(rd["Commit p50 (ms)"], fmt(percentiles(g.p50).p50), `notify det p50 ${c} ${mode}`);
    eq(rd["Commit p95 (ms)"], fmt(percentiles(g.p95).p50), `notify det p95 ${c} ${mode}`);
  }
}

// 8. Supabase Broadcast with query refetch (self-hosted two-VM supplement)
const envBref = readJson("env-broadcast-refetch.json");
assert.equal(envBref.topology, "two-vm-dedicated-db");
assert.ok(envBref.vpcTcpRtt?.p50Ms > 0, "Missing Broadcast-refetch VPC RTT");

const brefMw = summarizeLeaderboard(
  readJsonlGz("broadcast-refetch-multiwriter.jsonl.gz"),
  ["broadcast-refetch"],
  "broadcast-refetch multiwriter",
  { expectedIso: 20 },
);
const tBrefMw = tables.get("Supabase Broadcast with query refetch > Top-10 leaderboard (8 concurrent writers)")[0].rows;
for (const rate of mwRates) {
  const g = brefMw.groups.get(`paced:8:${rate}:broadcast-refetch`);
  const row = tBrefMw.find((r) => r["Offered/s"] === fmtInt(rate));
  assert.ok(row, `Missing broadcast-refetch row for ${rate}`);
  eq(row["Writes sent"], `${Math.round(100 * g.writes / g.offered)}%`, `bref mw ${rate} sent`);
  eq(row["Delivered %"], `${fmtNum(100 * g.send.length / g.offered, 1)}%`, `bref mw ${rate} deliv`);
  eq(row["Updates/s"], fmtNum(g.send.length * 1000 / g.duration, 1), `bref mw ${rate} ups`);
  eq(row["Median from send (ms)"], fmtNum(percentiles(g.send).p50, 2), `bref mw ${rate} p50`);
  eq(row["Reply to result (ms)"], fmtNum(percentiles(g.reply).p50, 2), `bref mw ${rate} reply`);
  eq(row["Median gap (ms)"], fmtNum(percentiles(g.gaps).p50, 2), `bref mw ${rate} gap`);
}

const brefRmRaw = readJsonlGz("broadcast-refetch-rooms.jsonl.gz");
const brefRmByMode = new Map();
for (const r of brefRmRaw) {
  assert.equal(r.rooms, 1000, "bref rooms: expected 1000 rooms");
  assert.equal(r.samples.length, r.writes, "bref rooms: sample count mismatch");
  assert.equal(r.extraSnapshots, 0, `bref rooms ${r.mode}: unexpected extra snapshots`);
  if (!brefRmByMode.has(r.mode)) brefRmByMode.set(r.mode, { send: [], write: [], ack: [] });
  const g = brefRmByMode.get(r.mode);
  for (const s of r.samples) {
    assert.equal(new Set(s.arrivals.map((a) => a.room)).size, 3, "bref rooms: expected 3 distinct rooms");
    g.send.push(s.fromSend);
    g.write.push(s.ack - s.sent);
    g.ack.push(s.fromAck);
  }
}
const [tBrefRm, tBrefWire] = tables.get("Supabase Broadcast with query refetch > 1,000-room join and 1,000-row wire bandwidth");
for (const [mode, label] of [
  ["broadcast-refetch-routed", "1,000-room join (SQL-routed, 3 rooms)"],
  ["broadcast-refetch-all", "1,000-room join (refetch all 1,000 rooms)"],
]) {
  const g = brefRmByMode.get(mode);
  const row = tBrefRm.rows.find((r) => r.Workload === label);
  assert.ok(row, `Missing broadcast-refetch rooms row: ${label}`);
  eq(row.Samples, String(g.send.length), `bref rooms ${mode} samples`);
  eq(row["Median (ms)"], fmt(percentiles(g.send).p50), `bref rooms ${mode} p50`);
  eq(row["p95 (ms)"], fmt(percentiles(g.send).p95), `bref rooms ${mode} p95`);
  eq(row["Write reply (ms)"], fmt(percentiles(g.write).p50), `bref rooms ${mode} write`);
  eq(row["Reply to result (ms)"], fmt(percentiles(g.ack).p50), `bref rooms ${mode} ack`);
}

const brefWireRaw = readJsonlGz("broadcast-refetch-wire.jsonl.gz");
for (const [op, label] of [["demote", "1,000-row demote"], ["rename", "1,000-row rename"]]) {
  const rs = brefWireRaw.filter((r) => (r.operation ?? "demote") === op && r.size === 1000 && r.mode === "refetch");
  assert.ok(rs.length > 0, `Missing broadcast-refetch wire runs for ${op}`);
  let writes = 0;
  let received = 0;
  const send = [];
  for (const r of rs) {
    assert.equal(r.samples.length, r.writes, `bref wire ${op}: sample mismatch`);
    assert.equal(r.repeats ?? 0, 0, `bref wire ${op}: unexpected repeats`);
    writes += r.writes;
    received += r.received;
    for (const s of r.samples) send.push(s.fromSend);
  }
  const row = tBrefWire.rows.find((r) => r.Operation === label);
  assert.ok(row, `Missing broadcast-refetch wire row: ${label}`);
  eq(row.Writes, String(writes), `bref wire ${op} writes`);
  eq(row["Bytes per change"], fmtNum(received / writes, 1), `bref wire ${op} bytes`);
  eq(row["Median (ms)"], fmtNum(percentiles(send).p50, 2), `bref wire ${op} p50`);
  eq(row["p95 (ms)"], fmtNum(percentiles(send).p95, 2), `bref wire ${op} p95`);
}

// 9. Hosted RTT table
const tRtt = tables.get("Reproduction > Hosted environment")[0].rows;
const rttRows = [
  ["Kyber VM (Postgres TLS)", "kyberPostgres"],
  ["Cloud Firestore (gRPC/TLS)", "firestore"],
  ["Convex Cloud (WSS)", "convexCloud"],
  ["Supabase Realtime (WSS)", "supabaseRealtime"],
  ["Neon Realtime (WSS)", "neonRealtime"],
  ["Supabase Postgres (session pooler)", "supabasePostgres"],
  ["Neon Postgres (direct)", "neonPostgres"],
];
for (const [label, key] of rttRows) {
  const row = tRtt.find((r) => r.Endpoint === label);
  assert.ok(row, `Missing RTT row: ${label}`);
  const r5 = envHosted.rotatedFiveWayRun.tcpRtt[key];
  eq(row["5-way sweep median / p95 (ms)"], `${fmt(r5.p50Ms)} / ${fmt(r5.p95Ms)}`, `RTT 5-way ${key}`);
  const rmw = envHosted.multiWriterRun.tcpRtt[key];
  eq(row["8-writer sweep median / p95 (ms)"], rmw ? `${fmt(rmw.p50Ms)} / ${fmt(rmw.p95Ms)}` : "—", `RTT 8w ${key}`);
}

// 10. Firebase SQL Connect (hosted, against Kyber alone)
const scSystems = ["kyber", "sqlconnect"];
const scLabels = { kyber: "Kyber (cloud VM, TLS)", sqlconnect: "Firebase SQL Connect" };
const envSc = readJson("env-sql-connect.json");
for (const db of [
  { fsync: envSc.kyber.fsync, synchronousCommit: envSc.kyber.synchronousCommit },
  { fsync: envSc.sqlConnect.cloudSql.fsync, synchronousCommit: envSc.sqlConnect.cloudSql.synchronousCommit },
]) {
  assert.deepEqual(db, { fsync: "on", synchronousCommit: "on" }, "SQL Connect run: durability settings");
}
const scIntro = readFileSync(README_PATH, "utf8");
eq(
  /TCP RTT was ([\d.]+) ms to Kyber and ([\d.]+) ms to SQL Connect/.exec(scIntro)?.slice(1).join(" / "),
  `${fmt(envSc.tcpRtt.kyberPostgres.p50Ms)} / ${fmt(envSc.tcpRtt.sqlConnect.p50Ms)}`,
  "SC RTTs",
);

const scGroups = new Map();
for (const [file, kinds] of [
  ["leaderboard-sql-connect.jsonl.gz", { isolated: { kyber: 50, sqlconnect: 15 } }],
  ["leaderboard-sql-connect-idle.jsonl.gz", { isolated_paused_1250ms: { kyber: 15, sqlconnect: 15 } }],
  ["multiwriter-sql-connect.jsonl.gz", {}],
]) {
  const rows = readJsonlGz(file);
  assert.equal(checkRotation(rows, scSystems, file), 3, `${file}: expected 3 rounds`);
  for (const row of rows) {
    for (const t of row.trials) {
      const key = `${row.writers}:${t.kind}:${t.rate ?? "iso"}:${row.mode}`;
      if (!scGroups.has(key)) {
        scGroups.set(key, { offered: 0, writes: 0, elapsed: 0, send: [], write: [], reply: [], gaps: [] });
      }
      const g = scGroups.get(key);
      const seen = t.samples.filter((s) => s.seen !== null);
      assert.ok(t.samples.length > 0 && t.samples.length <= t.offered, `${key}: invalid sample count`);
      assert.ok(t.samples.at(-1).seen !== null, `${key}: final write not delivered`);
      for (const s of t.samples) assert.ok(s.ack >= s.sent, `${key}: unanswered write`);
      for (const s of seen) assert.ok(s.seen >= s.sent, `${key}: non-monotonic timestamp`);
      if (t.kind === "paced") {
        assert.equal(t.writeErrors, 0, `${key}: expected 0 write errors`);
        const floor = (1000 * t.offered) / t.rate;
        // One maximum over thousands of samples: a spread would overflow the stack.
        const last = t.samples.reduce((m, s) => Math.max(m, s.ack, s.seen ?? 0), 0);
        g.elapsed += Math.max(floor, last - t.start);
        const arrivals = seen.map((s) => s.seen).sort((a, b) => a - b);
        for (let i = 1; i < arrivals.length; i++) g.gaps.push(arrivals[i] - arrivals[i - 1]);
      } else {
        assert.equal(seen.length, kinds[t.kind][row.mode], `${key}: isolated sample count`);
      }
      g.offered += t.offered;
      g.writes += t.samples.length;
      g.send.push(...seen.map((s) => s.seen - s.sent));
      g.write.push(...t.samples.map((s) => s.ack - s.sent));
      g.reply.push(...seen.map((s) => s.seen - s.ack));
    }
  }
}

const tScIso = tables.get("Firebase SQL Connect > One write at a time")[0].rows;
assert.equal(tScIso.length, 4);
for (const [pause, kind] of [["1,250 ms", "isolated_paused_1250ms"], ["None", "isolated"]]) {
  for (const mode of scSystems) {
    const g = scGroups.get(`1:${kind}:iso:${mode}`);
    const row = tScIso.find((r) => r.Pause === pause && r.System === scLabels[mode]);
    assert.ok(row, `Missing SQL Connect isolated row: ${pause} ${mode}`);
    eq(row.Writes, String(g.send.length), `SC iso ${pause} ${mode} writes`);
    eq(row["Median (ms)"], fmtNum(percentiles(g.send).p50, 2), `SC iso ${pause} ${mode} median`);
    eq(row["p95 (ms)"], fmtNum(percentiles(g.send).p95, 2), `SC iso ${pause} ${mode} p95`);
    eq(row["Write reply (ms)"], fmtNum(percentiles(g.write).p50, 2), `SC iso ${pause} ${mode} write`);
    eq(row["Reply to board (ms)"], fmtNum(percentiles(g.reply).p50, 2), `SC iso ${pause} ${mode} reply`);
  }
}

const [tScPct, tScDet] = tables.get("Firebase SQL Connect > Writes on a schedule");
assert.equal(tScPct.rows.length, 4);
assert.equal(tScDet.rows.length, 2 * (shRates.length + mwRates.length));
let scTopRate = 0;
for (const w of [1, 8]) {
  for (const mode of scSystems) {
    const rp = tScPct.rows.find((r) => r.Writers === String(w) && r.System === scLabels[mode]);
    assert.ok(rp, `Missing SQL Connect scheduled row: ${w} ${mode}`);
    for (const rate of shRates) {
      const g = scGroups.get(`${w}:paced:${rate}:${mode}`);
      const tag = `SC scheduled ${w}w ${rate} ${mode}`;
      eq(rp[`${fmtInt(rate)}/s`], g ? `${fmtNum(100 * g.send.length / g.offered, 1)}%` : "—", `${tag} delivered%`);
      if (!g) continue;
      const rd = tScDet.rows.find((r) => r.Writers === String(w) && r["Scheduled/s"] === fmtInt(rate) && r.System === scLabels[mode]);
      assert.ok(rd, `${tag}: missing details row`);
      const updates = g.send.length * 1000 / g.elapsed;
      eq(rd["Writes sent"], `${Math.round(100 * g.writes / g.offered)}%`, `${tag} sent%`);
      eq(rd["Updates/s"], fmtNum(updates, 1), `${tag} rate`);
      eq(rd["Median from send (ms)"], fmtNum(percentiles(g.send).p50, 2), `${tag} p50`);
      eq(rd["Reply to result (ms)"], fmtNum(percentiles(g.reply).p50, 2), `${tag} reply`);
      eq(rd["Median gap (ms)"], fmtNum(percentiles(g.gaps).p50, 2), `${tag} gap`);
      if (mode === "sqlconnect") {
        scTopRate = Math.max(scTopRate, updates);
        assert.ok(Math.min(...g.gaps) > 990, `${tag}: two refreshes less than a second apart`);
      }
    }
  }
}
const scSlowest = readJsonlGz("multiwriter-sql-connect.jsonl.gz")
  .filter((r) => r.mode === "sqlconnect")
  .flatMap((r) => r.trials.flatMap((t) => t.samples))
  .reduce((slowest, s) => Math.max(slowest, s.ack - s.sent), 0);
eq(/a SQL Connect write took ([\d.]+) s to reply/.exec(scIntro)?.[1], fmt(scSlowest / 1000, 1), "SC slowest write");
eq(/SQL Connect delivered at most ([\d.]+) updates a second/.exec(scIntro)?.[1], fmtNum(scTopRate, 1), "SC top rate");

const scRooms = new Map();
for (const r of readJsonlGz("rooms-sql-connect.jsonl.gz")) {
  if (r.error) {
    eq(/refused more connections with (\d+) rooms loaded/.exec(scIntro)?.[1], /got (\d+)\/1000/.exec(r.error)?.[1], "SC rooms loaded in the failed round");
    assert.equal(envSc.sqlConnect.roomsRound1.loaded, 991);
    assert.equal(`${r.mode} ${r.round}`, "sqlconnect-routed 1");
    continue;
  }
  assert.equal(r.rooms, 1000);
  assert.equal(r.samples.length, r.writes, "SC rooms: sample count mismatch");
  if (!scRooms.has(r.mode)) scRooms.set(r.mode, { send: [], write: [], ack: [], lookup: [], extra: [] });
  const g = scRooms.get(r.mode);
  for (const s of r.samples) {
    assert.ok(s.ack >= s.sent && s.fromAck >= 0, "SC rooms: non-monotonic timestamp");
    g.send.push(s.fromSend);
    g.lookup.push(s.lookupMs);
    g.write.push(s.ack - s.sent - s.lookupMs);
    g.ack.push(s.fromAck);
    g.extra.push(s.extraDuringRename);
  }
}
const tScRooms = tables.get("Firebase SQL Connect > 1,000-room join")[0].rows;
assert.equal(tScRooms.length, 3);
for (const [mode, label] of [
  ["kyber", scLabels.kyber],
  ["sqlconnect-routed", `${scLabels.sqlconnect} (rooms looked up first)`],
  ["sqlconnect-unrouted", `${scLabels.sqlconnect} (every room refreshed)`],
]) {
  const g = scRooms.get(mode);
  const row = tScRooms.find((r) => r.System === label);
  assert.ok(row, `Missing SQL Connect rooms row: ${label}`);
  eq(row.Renames, String(g.send.length), `SC rooms ${mode} renames`);
  eq(row["Median (ms)"], fmtNum(percentiles(g.send).p50, 2), `SC rooms ${mode} p50`);
  eq(row["p95 (ms)"], fmtNum(percentiles(g.send).p95, 2), `SC rooms ${mode} p95`);
  eq(row["Room lookup (ms)"], mode === "sqlconnect-routed" ? fmtNum(percentiles(g.lookup).p50, 2) : "—", `SC rooms ${mode} lookup`);
  eq(row["Write reply (ms)"], fmtNum(percentiles(g.write).p50, 2), `SC rooms ${mode} write`);
  eq(row["Reply to last room (ms)"], fmtNum(percentiles(g.ack).p50, 2), `SC rooms ${mode} ack`);
  assert.equal(new Set(g.extra).size, 1, `SC rooms ${mode}: refreshes differ between renames`);
  eq(row["Rooms refreshed"], fmtInt(3 + g.extra[0]), `SC rooms ${mode} refreshed`);
}

// Kyber's bytes are in the second pass's archive, and SQL Connect's in the first's, which timed both.
const scWire = new Map();
for (const r of readJsonlGz("wire-sql-connect.jsonl.gz")) {
  assert.equal(r.samples.length, r.writes, "SC wire: sample count mismatch");
  const key = `${r.operation}:${r.size}:${r.mode}`;
  if (!scWire.has(key)) scWire.set(key, { rounds: 0, writes: 0, received: 0, send: [] });
  const g = scWire.get(key);
  g.rounds++;
  g.send.push(...r.samples.map((s) => s.fromSend));
  if (r.mode === "sqlconnect") {
    g.writes += r.writes;
    g.received += r.received;
  }
}
const scWireChecks = new Map();
for (const r of readJsonlGz("wire-sql-connect-bytes.jsonl.gz")) {
  const key = `${r.operation}:${r.size}:${r.mode}`;
  assert.ok(r.received > 0 && scWire.has(key), `SC wire bytes: unexpected cell ${key}`);
  const g = r.mode === "kyber" ? scWire.get(key) : scWireChecks.get(key) ?? { writes: 0, received: 0 };
  g.writes += r.writes;
  g.received += r.received;
  if (r.mode !== "kyber") scWireChecks.set(key, g);
}
const perChange = (g) => g.received / g.writes;
for (const [key, g] of scWireChecks) {
  assert.ok(Math.abs(perChange(g) / perChange(scWire.get(key)) - 1) < 0.01, `SC wire ${key}: the two passes disagree`);
}
const tScWire = tables.get("Firebase SQL Connect > Bytes on the wire")[0].rows;
assert.equal(tScWire.length, 2);
for (const mode of scSystems) {
  const row = tScWire.find((r) => r.System === scLabels[mode]);
  assert.ok(row, `Missing SQL Connect wire row: ${mode}`);
  for (const [col, cell] of [
    ["20 rows (B/change)", "demote:20"],
    ["100 rows (B/change)", "demote:100"],
    ["1,000 rows demote (B/change)", "demote:1000"],
    ["1,000 rows rename (B/change)", "rename:1000"],
  ]) {
    const g = scWire.get(`${cell}:${mode}`);
    assert.equal(g.rounds, 3, `SC wire ${cell} ${mode}: expected 3 rounds`);
    eq(row[col], fmtNum(perChange(g), 1), `SC wire ${cell} ${mode}`);
  }
  eq(row["1,000-row demote p50 (ms)"], fmtNum(percentiles(scWire.get(`demote:1000:${mode}`).send).p50, 2), `SC wire p50 ${mode}`);
}

// 11. The site's charts (site/lib/bench-data.ts), on the homepage and under /benchmarks
const CHARTS_PATH = join(BENCH_DIR, "..", "site", "lib", "bench-data.ts");
let chartsChecked = 0;
// Without the site beside it, the archive is checked alone. With it, a chart file that has moved is a failure, not a skip.
if (existsSync(join(BENCH_DIR, "..", "site"))) {
  assert.ok(existsSync(CHARTS_PATH), "site/lib/bench-data.ts is gone, so nothing checks the site's charts");
  const { BENCH_CHARTS, BENCH_VERSUS, benchRowKey } = await import(pathToFileURL(CHARTS_PATH));
  // A system's best run: its highest updates a second at any write rate, with that many writers, or with one or eight where
  // none is given. Broadcast's is the better of its two clients, one that patches the top 10 and one that runs the query again.
  const best = (runs, mode, writers) => {
    const modes = mode === "broadcast" ? [mode, "broadcast-refetch"] : [mode];
    const paced = runs.flatMap((groups) => [...groups.values()]).filter((g) => g.kind === "paced" && modes.includes(g.mode));
    assert.ok(paced.some((g) => g.w === 1) && paced.some((g) => g.w === 8), `${mode}: no runs with both one writer and eight`);
    const g = paced.filter((g) => !writers || g.w === writers).reduce((a, b) => (b.send.length / b.duration > a.send.length / a.duration ? b : a));
    const perSecond = g.send.length * 1000 / g.duration;
    return { updates: Number(perSecond.toFixed(perSecond < 10 ? 2 : 1)), rate: g.rate, writers: g.w };
  };
  // An updates chart holds every system to one number of writers: the one they all did best with, or eight where that differs.
  const sharedWriters = (sides) => {
    const counts = new Set(sides.map(([runs, mode]) => best(runs, mode).writers));
    return counts.size === 1 ? [...counts][0] : 8;
  };
  const writersOn = new Map();
  const withWriters = (writers, figuresOf) => {
    const figures = figuresOf((runs, mode) => best(runs, mode, writers).updates);
    writersOn.set(figures, writers);
    return figures;
  };
  const rename = (byMode, mode) => Number(percentiles(byMode.get(mode).send).p50.toFixed(2));
  const bytes = (map, mode) => {
    const g = map.get(`demote:1000:${mode}`);
    return Number((g.received / g.writes).toFixed(1));
  };
  const commits = (mode) => Math.round(percentiles(nfy.byKey.get(`64:${mode}`).wps).p50);
  const commitMs = (mode) => Number(percentiles(nfy.byKey.get(`64:${mode}`).p50).p50.toFixed(2));
  // Hosted unless the row says self-hosted.
  const lineup = (figure, hosted, selfHosted) => ({
    Kyber: figure(hosted, "kyber"),
    "Neon Realtime": figure(hosted, "neon"),
    "Cloud Firestore": figure(hosted, "firestore"),
    "Convex Cloud": figure(hosted, "convex"),
    "Convex (self-hosted)": figure(selfHosted, "convex"),
    "Postgres Changes (Supabase self-hosted)": figure(selfHosted, "changes"),
  });
  // Convex sends the same bytes either way, so it has one row there.
  const { "Convex (self-hosted)": _, ...bytesLineup } = lineup(bytes, hoWire, shWire);
  const [hoRuns, shRuns] = [[hoLb.groups, hoMw.groups], [shLb.groups, shMw.groups]];
  const everySystem = Object.values(lineup((runs, mode) => [runs, mode], hoRuns, shRuns));
  const expected = {
    throughput: withWriters(sharedWriters(everySystem), (figure) => lineup(figure, hoRuns, shRuns)),
    latency: lineup(rename, hoRm.byMode, shRm.byMode),
    bandwidth: bytesLineup,
  };
  // Each page's measurements, in the order its card shows them. Kyber is measured where its rival was: hosted, self-hosted
  // on the same hardware, or in SQL Connect's own session.
  const against = (figure, runs, rivals) => ({ Kyber: figure(runs, "kyber"), ...Object.fromEntries(Object.entries(rivals).map(([name, mode]) => [name, figure(runs, mode)])) });
  const updates = (runs, rivals) => {
    const sides = Object.values(against((side, mode) => [side, mode], runs, rivals));
    return withWriters(sharedWriters(sides), (figure) => against(figure, runs, rivals));
  };
  const three = (runs, rivals) => [updates(runs.mw, rivals), against(rename, runs.rm, rivals), against(bytes, runs.wire, rivals)];
  const hosted = { mw: hoRuns, rm: hoRm.byMode, wire: hoWire };
  const selfHosted = { mw: [shLb.groups, shMw.groups, brefMw.groups], rm: shRm.byMode, wire: shWire };
  // SQL Connect's session timed its trials itself.
  const scPaced = new Map([...scGroups].map(([key, g]) => {
    const [w, kind, rate, mode] = key.split(":");
    return [key, { ...g, w: Number(w), kind, rate: Number(rate), mode, duration: g.elapsed }];
  }));
  const notify = (figure) => ({ "Kyber (1,000 live queries)": figure("kyber"), "NOTIFY trigger (no refetch)": figure("notify") });
  const matchups = {
    neon: three(hosted, { "Neon Realtime": "neon" }),
    convex: three(selfHosted, { Convex: "convex" }),
    supabase: three(selfHosted, { Broadcast: "broadcast", "Postgres Changes": "changes" }),
    firestore: three(hosted, { "Cloud Firestore": "firestore" }),
    "sql-connect": [
      updates([scPaced], { "SQL Connect": "sqlconnect" }),
      { Kyber: rename(scRooms, "kyber"), "SQL Connect": rename(scRooms, "sqlconnect-routed") },
      against(bytes, scWire, { "SQL Connect": "sqlconnect" }),
    ],
    "listen-notify": [notify(commits), notify(commitMs)],
  };
  const charts = Object.entries(BENCH_CHARTS).map(([id, chart]) => [id, chart, expected[id]]);
  assert.deepEqual(Object.keys(BENCH_CHARTS).sort(), Object.keys(expected).sort(), "bench-data.ts: a chart nothing checks, or one that is gone");
  assert.deepEqual(Object.keys(BENCH_VERSUS).sort(), Object.keys(matchups).sort(), "bench-data.ts: a matchup nothing checks, or one that is gone");
  for (const [id, { metrics }] of Object.entries(BENCH_VERSUS)) {
    assert.equal(metrics.length, matchups[id].length, `matchup ${id}: a measurement nothing checks, or one that is gone`);
    metrics.forEach((chart, i) => charts.push([`${id}: ${chart.title}`, chart, matchups[id][i]]));
  }
  // Broadcast's bars take the better of its two clients on every measurement: `best` sees both, and patching wins the other two.
  const [, patchedJoins, patchedBytes] = matchups.supabase.map((figures) => figures.Broadcast);
  assert.ok(patchedJoins < percentiles(brefRmByMode.get("broadcast-refetch-routed").send).p50, "Broadcast's join bar is not its better client's");
  const rerunWire = brefWireRaw.filter((r) => (r.operation ?? "demote") === "demote" && r.size === 1000 && r.mode === "refetch");
  assert.ok(patchedBytes < Math.min(...rerunWire.map((r) => r.received / r.writes)), "Broadcast's bytes bar is not its better client's");
  // Where each page says a system's best run was.
  const page = (id) => readFileSync(join(BENCH_DIR, "..", "site", "content", "docs", `benchmarks${id}.mdx`), "utf8");
  const run = (runs, mode, writers) => { const b = best(runs, mode, writers); return [fmtNum(b.updates, 1), fmtInt(b.rate), b.writers === 1 ? "one" : "eight"]; };
  const bestRuns = [
    ["-neon", /had (?<w1>one) writer\. Neon delivered (?<u1>[\d.,]+) updates a second at (?<r1>[\d,]+) writes a second, and Kyber (?<u2>[\d.,]+) at (?<r2>[\d,]+)/, [run(hosted.mw, "neon"), run(hosted.mw, "kyber")]],
    ["-convex", /had (?<w1>one) writer and (?<r1>[\d,]+) writes a second\. Convex delivered (?<u1>[\d.,]+) updates a second, and Kyber (?<u2>[\d,]+\.\d)/, [run(selfHosted.mw, "convex"), run(selfHosted.mw, "kyber")]],
    ["-firestore", /best run with (?<w1>\w+) writers, at (?<r1>[\d,]+) writes a second:\s+- \*\*Kyber:\*\* (?<u1>[\d.,]+) updates a second\.\s+- \*\*Cloud Firestore:\*\* (?<u2>[\d.,]+)\./, [run(hosted.mw, "kyber", 8), run(hosted.mw, "firestore")]],
    ["-supabase", /best run with (?<w1>\w+) writers:\s+- \*\*Kyber:\*\* (?<u1>[\d.,]+) updates a second, at (?<r1>[\d,]+) writes a second\.\s+- \*\*Broadcast:\*\* (?<u2>[\d.,]+), at (?<r2>[\d,]+), with the client that runs the query again\.\s+- \*\*Postgres Changes:\*\* (?<u3>[\d.,]+), at (?<r3>[\d,]+)\./, [run(selfHosted.mw, "kyber", 8), run(selfHosted.mw, "broadcast"), run(selfHosted.mw, "changes")]],
    ["-sql-connect", /best run, which had (?<w1>\w+) writer\. Kyber delivered (?<u1>[\d.,]+) updates a second at (?<r1>[\d,]+) writes a second, and SQL Connect never passed/, [run([scPaced], "kyber")]],
    ["", /Supabase Broadcast\]\([^)]*\) reached (?<u1>[\d.,]+) a second, against (?<u2>[\d,]+\.\d) for Kyber/, [run(selfHosted.mw, "broadcast"), run(selfHosted.mw, "kyber", 8)]],
    ["", /Self-hosted Convex did better with (?<w1>\w+) writer, at (?<u1>[\d,]+\.\d)/, [run(selfHosted.mw, "convex")]],
  ];
  for (const [id, re, runs] of bestRuns) {
    const said = re.exec(page(id))?.groups;
    assert.ok(said, `benchmarks${id}.mdx: the best runs are not where the check looks`);
    // A page that gives one writer count or rate for both systems gives it once.
    runs.forEach(([u, rate, w], i) => {
      eq(said[`u${i + 1}`], u, `benchmarks${id}.mdx best run ${i + 1} updates`);
      eq(said[`r${i + 1}`] ?? said.r1 ?? rate, rate, `benchmarks${id}.mdx best run ${i + 1} rate`);
      eq(said[`w${i + 1}`] ?? said.w1 ?? w, w, `benchmarks${id}.mdx best run ${i + 1} writers`);
    });
  }
  for (const [id, chart, figures] of charts) {
    eq(chart.rows.map(benchRowKey).sort().join(), Object.keys(figures).sort().join(), `chart ${id} rows`);
    for (const row of chart.rows) eq(String(row.value), String(figures[benchRowKey(row)]), `chart ${id} ${benchRowKey(row)}`);
    eq(String(chart.writers), String(writersOn.get(figures)), `chart ${id} writers`);
    if (chart.writers) {
      const said = chart.writers === 1 ? "with one writer" : "with eight writers";
      assert.ok(chart.sub.endsWith(`${said}.`) && (chart.when ?? said) === said, `chart ${id}: its words don't say it ran ${said}`);
    }
    const lowerIsBetter = chart.unit === "ms" || chart.unit === "bytes";
    // A matchup has Kyber first, whether or not it won, and then its rivals best first. A chart of every system is ranked throughout.
    const inOrder = (id in BENCH_CHARTS ? chart.rows : chart.rows.slice(1)).map((r) => r.value);
    assert.deepEqual(inOrder, inOrder.toSorted((a, b) => (lowerIsBetter ? a - b : b - a)), `chart ${id}: rows out of order`);
    assert.equal(chart.rows[0].name, "Kyber", `chart ${id}: Kyber is not first`);
    chartsChecked++;
  }
}

// 12. The site's comparison and benchmark pages (site/content/docs), whose tables are copied from this README: every table
// that holds figures must be some of one README table's rows and columns, cell for cell.
const DOCS_DIR = join(BENCH_DIR, "..", "site", "content", "docs");
const ISOLATED = "Hosted leaderboard > One write at a time";
// A README table's name for a column a page heads differently.
const COLUMN_ALIASES = {
  "Post-commit lag (ms)": ["Reply to board (ms)", "Reply to last room (ms)"],
  "Reply to result (ms)": ["Reply to board (ms)", "Reply to last room (ms)"],
  Samples: ["Writes", "Renames"],
};
// Where a page sets several README tables in one, the table each of its workloads is from.
const PAGE_WORKLOADS = {
  "compare-neon.mdx": { "Isolated leaderboard": [ISOLATED], "1,000-room join": ["Hosted 1,000-room join"] },
  "compare-sql-connect.mdx": {
    "Top 10, 1,250 ms between writes": ["Firebase SQL Connect > One write at a time", (r) => r.Pause === "1,250 ms"],
    "Top 10, no pause": ["Firebase SQL Connect > One write at a time", (r) => r.Pause === "None"],
    "1,000-room join": ["Firebase SQL Connect > 1,000-room join"],
  },
};
const systemHeader = (headers) => headers.find((h) => /^(System|Configuration)/.test(h));
const systemOf = (row) => row[systemHeader(Object.keys(row))];
const cellFrom = (row, header) => [header, ...(COLUMN_ALIASES[header] ?? [])].map((h) => row[h]).find((c) => c !== undefined);

function checkPageTable(file, { headers, rows }) {
  const label = `${file} (${headers.join(", ")})`;
  const columns = headers.filter((h) => h !== "Workload" && h !== "TCP RTT (ms)" && h !== systemHeader(headers));
  const byWorkload = new Map();
  for (const row of rows) byWorkload.set(row.Workload, [...(byWorkload.get(row.Workload) ?? []), row]);
  for (const [workload, group] of byWorkload) {
    const [key, keep = () => true] = PAGE_WORKLOADS[file]?.[workload] ?? [];
    assert.ok(workload === undefined || key, `${label}: no README table named for "${workload}"`);
    const sources = key ? tables.get(key) : [...tables.values()].flat();
    const holds = (row) => (r) => systemOf(r) === systemOf(row) && columns.every((h) => cellFrom(r, h) === row[h]);
    const found = sources.some((t) => group.every((row) => t.rows.filter(keep).some(holds(row))));
    assert.ok(found, `${label}${workload ? `, ${workload}` : ""}: not the rows of one README table`);
    cellsChecked += group.length * columns.length;
  }
  for (const row of rows.filter((r) => r["TCP RTT (ms)"])) {
    const isolated = tables.get(ISOLATED)[0].rows.find((r) => systemOf(r) === systemOf(row));
    eq(row["TCP RTT (ms)"], isolated["TCP RTT (ms)"], `${file} TCP RTT ${systemOf(row)}`);
  }
}

let pagesChecked = 0;
if (existsSync(DOCS_DIR)) {
  const pages = new Map(
    readdirSync(DOCS_DIR).filter((f) => /^(compare|benchmarks).*\.mdx$/.test(f)).map((f) => [f, readFileSync(join(DOCS_DIR, f), "utf8")]),
  );
  for (const [file, text] of pages) {
    const before = cellsChecked;
    for (const table of [...parseMarkdownTables(text).values()].flat()) {
      if (systemHeader(table.headers)) checkPageTable(file, table);
      else if (table.headers[0] === "Metric") checkMetricTable(file, table);
      else {
        // Any other table is prose: one whose cells are figures belongs above.
        const figure = table.rows.flatMap((r) => Object.values(r)).find((c) => /^[\d,.]+ ?(%|ms|B|KB|writes\/s|updates\/s)?$/.test(c));
        assert.equal(figure, undefined, `${file}: a table with the figure ${figure} that nothing checks`);
      }
    }
    if (cellsChecked > before) pagesChecked++;
  }

  // Figures the pages give in prose.
  const sqlConnect = pages.get("compare-sql-connect.mdx");
  const prose = (text, re) => re.exec(text)?.slice(1).join(" ");
  const wire = (mode) => perChange(scWire.get(`demote:1000:${mode}`));
  for (const page of [sqlConnect, pages.get("benchmarks-sql-connect.mdx")]) {
    eq(prose(page, /TCP RTT was ([\d.]+) ms to Kyber and ([\d.]+) ms to SQL Connect/), `${fmt(envSc.tcpRtt.kyberPostgres.p50Ms)} ${fmt(envSc.tcpRtt.sqlConnect.p50Ms)}`, "SQL Connect page RTTs");
  }
  eq(prose(sqlConnect, /1,000-row result took ([\d.]+) KB/), fmtNum(wire("sqlconnect") / 1000, 1), "SQL Connect page KB");
  eq(prose(sqlConnect, /same change took ([\d.]+) bytes/), fmtInt(wire("kyber")), "SQL Connect page bytes");
  const join1000 = tables.get("Self-hosted 1,000-room join > Warm renames")[0].rows;
  const median = (system) => Number(join1000.find((row) => systemOf(row) === system)["Median (ms)"].replaceAll("*", ""));
  const behind = fmt(median("Kyber") - median("Supabase Broadcast"));
  eq(prose(pages.get("benchmarks-supabase.mdx"), /Broadcast was ([\d.]+) ms faster/), behind, "Supabase benchmarks page Broadcast lead");
  for (const [word, mode] of [["Kyber", "kyber"], ["SQL Connect", "sqlconnect"]]) {
    eq(prose(pages.get("benchmarks-sql-connect.mdx"), new RegExp(`Bytes are from .*?(\\d+)(?: writes)? on ${word}`)), String(scWire.get(`demote:1000:${mode}`).writes), `SQL Connect benchmarks page byte samples, ${word}`);
  }
  eq(prose(pages.get("compare-supabase.mdx"), /Broadcast edges Kyber by ([\d.]+) ms/), behind, "Supabase page Broadcast lead");
  const figure = (row, column) => row[column].replaceAll("*", "");
  const refetch = tables.get("Supabase Broadcast with query refetch > Top-10 leaderboard (8 concurrent writers)")[0].rows;
  const neon = pages.get("benchmarks-neon.mdx");
  eq(prose(neon, /Up to (\d+) writes a second, both deliver nearly every update/), highestMeeting(hoMw.groups, "neon", 8, mwRates, 95).replace("/s", ""), "Neon benchmarks page ceiling");
  const rtt = (system) => figure(tables.get(ISOLATED)[0].rows.find((row) => systemOf(row).startsWith(system)), "TCP RTT (ms)");
  const neonPostgres = prose(readFileSync(README_PATH, "utf8"), /\| Neon Postgres \(direct\) \| [^|]+ \| ([\d.]+) \//);
  eq(prose(neon, /client: ([\d.]+) ms a round trip to its Postgres and ([\d.]+) ms to Realtime, against ([\d.]+) ms for Kyber/), `${neonPostgres} ${rtt("Neon")} ${rtt("Kyber")}`, "Neon benchmarks page RTTs");

  // The full breakdowns give updates a second and the share of writes sent, at each rate.
  const breakdown = (key, system, rate = "1,920", keep = () => true) => {
    const row = tables.get(key).find((t) => t.headers.includes("Writes sent")).rows.find((row) => row["Scheduled/s"] === rate && systemOf(row) === system && keep(row));
    return { updates: figure(row, "Updates/s"), sent: figure(row, "Writes sent") };
  };
  const oneConvex = breakdown("Self-hosted leaderboard > Writes on a schedule", "Convex");
  const convex = pages.get("benchmarks-convex.mdx");
  eq(prose(convex, /left self-hosted Convex with (\d+%) of the writes/), oneConvex.sent, "Convex benchmarks page writes sent");
  eq(prose(pages.get("benchmarks-firestore.mdx"), /Firestore was sent (\d+%) of them/), breakdown("Multi-writer concurrency > Hosted (8 concurrent writers)", "Cloud Firestore (`us-east4`)").sent, "Firestore benchmarks page writes sent");
  eq(prose(pages.get("benchmarks-supabase.mdx"), /That delivered ([\d.]+%) at 960 writes a second/), figure(refetch.find((row) => row["Offered/s"] === "960"), "Delivered %"), "Supabase benchmarks page refetch share");
  // The page gives the join and the bytes for Broadcast's other client, the one that runs the query again.
  const againMs = tBrefRm.rows.find((row) => row.Workload.includes("SQL-routed"))["Median (ms)"];
  const againBytes = Number(tBrefWire.rows.find((row) => row.Operation === "1,000-row demote")["Bytes per change"].replaceAll(",", ""));
  eq(prose(pages.get("benchmarks-supabase.mdx"), /Running the query again took ([\d.]+) ms on the joins and ([\d.]+) KB per update/), `${againMs} ${fmtNum(againBytes / 1000, 1)}`, "Supabase benchmarks page rerun client");
  eq(prose(pages.get("benchmarks-sql-connect.mdx"), /SQL Connect never passed ([\d.]+) at any rate/), fmtNum(scTopRate, 1), "SQL Connect benchmarks page top rate");
  const index = pages.get("benchmarks.mdx");
  eq(prose(index, /was ([\d.]+) ms faster than Kyber/), behind, "benchmarks page Broadcast lead");
  const [plain, kyber] = tables.get("Postgres LISTEN/NOTIFY concurrency")[0].rows.map((row) => Number(row["64 writers"].replaceAll(",", "")));
  eq(prose(pages.get("benchmarks-listen-notify.mdx"), /With 64, Kyber committed (\d+)% fewer/), fmtInt(100 * (1 - kyber / plain)), "LISTEN/NOTIFY page write cost");
}

// The Neon page's delivery ceilings, one system a column.
function checkMetricTable(file, { headers, rows }) {
  for (const system of headers.slice(1)) {
    const mode = Object.keys(MODE_LABELS).find((m) => MODE_LABELS[m].test(system));
    const ceiling = (pct) => `${highestMeeting(hoLb.groups, mode, 1, shRates, pct).replace("/s", "")} writes/s`;
    const eight = hoMw.groups.get(`paced:8:1920:${mode}`);
    const expected = {
      "Scheduled delivery ≥99%": ceiling(99),
      "Scheduled delivery ≥95%": ceiling(95),
      "8 writers at 1,920 writes/s": `${fmtNum(eight.send.length * 1000 / eight.duration, 1)} updates/s (${fmtNum(100 * eight.send.length / eight.offered, 1)}%)`,
    };
    for (const row of rows) eq(row[system], expected[row.Metric], `${file} ${row.Metric} ${system}`);
  }
}

const totalTables = [...tables.values()].reduce((sum, list) => sum + list.length, 0);
const siteSuffix = chartsChecked ? `, ${chartsChecked} charts, and ${pagesChecked} site pages` : "";
console.log(`PASS: verified ${cellsChecked} values across ${totalTables} tables${siteSuffix}, and all raw archive invariants.`);
