// Runs a plan (plan.ts) on a real server: its tables in a schema of their own, its live queries, its transactions one statement at a time, and every state a live query delivers held to the history of states Postgres returned (oracle.ts).
import postgres, { type ReservedSql } from "postgres";
import type { LiveQuery } from "../../src/index.ts";
import { apply, decodeLogically, dropWithWorker, ordered, probationBuilt, Reader, sleep } from "../helpers.ts";
import { Postgres } from "../reference/index.ts";
import { Commits, Timeline } from "./oracle.ts";
import { insertRows, type Plan, type Query, READER, type Shape, shapeOf, type Takes } from "./plan.ts";

type Row = Record<string, unknown>;
/** How the worker answered the commits since the last time every result was held to a run: by a run; on the delta path, with a probe or with none, as from the aggregates it keeps; or by nothing. */
export type Path = "run" | "probe" | "unprobed" | "skip";
export const answeredBy: Record<Path, string> = { run: "a run", probe: "a probe", unprobed: "the delta path with no probe", skip: "nothing" };
export type Failure = {
  kind: string;
  /** The shape of the query that was wrong, and its place in the plan. */
  shape: string;
  query?: number;
  /** The last transaction that had committed, and the path its commit took. */
  tx: number | null;
  path: Path;
  /** The commit just before it, if that took away the match this one's came after: what answered it, and whether the answer changed. */
  handoff: string | null;
  /** What the live query held, and what Postgres returned. */
  actual?: string;
  expected?: string;
  error?: string;
  /** The step of the plan it came up at. */
  step: number;
  detail: Record<string, unknown>;
};

/** A commit that changed the match its query read first, with nothing else since the result was last held to a run. */
export type Taken = {
  tx: number;
  takes: Takes;
  path: Path;
  changed: boolean;
  /** A run answered it for a catalog change that was on its way through decoding, as the worker counts each such run (delta_revalidations). Any process on the server makes one, autovacuum above all. */
  moved?: boolean;
};
/** Whether a commit changes the match its query went on to when an earlier one took the match before it away. */
export const follows = (first: Taken | undefined, takes: Takes | undefined): first is Taken =>
  !!first && !!takes && first.takes.query === takes.query && first.takes.next === takes.note && first.takes.next !== first.takes.note;
/** The paths that may answer a pair of a shape's. */
const meant = (shape: Shape): readonly Path[] => ({ probe: ["probe"], group: ["probe", "unprobed"], window: ["probe", "run"], run: ["run"] } as const)[shape.path];
/** What became of a pair of commits a history is made for: the path its shape is for answered both; or catalog changes sent each one it did not answer to a run; or something else did, which is the worker's to explain. */
export type Pair = "met" | "lost" | "missed";
/** What became of two commits that make such a pair, if they do: the first takes a match away and, unless the shape shows every match, leaves the answer as it was; the second takes the match after it, and changes the answer. */
export const pairOf = (shape: Shape, first: Taken | undefined, next: Taken): Pair | undefined => {
  if (!follows(first, next.takes) || !next.changed || (!shape.shows && first.changed)) return undefined;
  const astray = [first, next].filter((t) => !meant(shape).includes(t.path));
  return !astray.length ? "met" : astray.every((t) => t.moved) ? "lost" : "missed";
};
/** The most histories of so many that catalog changes make a run replay (Bench.meet). On CI's servers they take the opening pair of about one in a thousand, and one with no other is rarer still, so more than this is no chance: a worker that takes the path less often than it should and counts it as theirs. */
export const mostAgain = (histories: number): number => 1 + Math.floor(histories / 100);

const TALLIES = ["deltas", "reruns", "probes", "family_probes", "families", "maintained", "folds", "member_seeds"] as const;
/** What would mend a wrong result before this read it, or show the right one in its place: each is off here, and counting one fails the replay. */
const REPAIRS = ["delta_checks", "scrubs", "delta_mismatches", "probation_passes", "probation_failures"] as const;
export type Counts = Record<(typeof TALLIES)[number], number> & {
  commits: number;
  rollbacks: number;
  /** States delivered, each held to the history. */
  states: number;
  /** Results held to a run of their statement with nothing left to come. */
  compared: number;
  /** The pairs of commits a history is made for (pairOf), made while the server had no other live query, whose probes would count as this one's. */
  pairs: number;
  /** Those that catalog changes took. */
  lost: number;
  /** States in which one statement, with the same parameters, gave two identities two results. */
  apart: number;
};
export type Outcome = {
  failure?: Failure;
  /** What became of the first pair, which is made before the worker has measured enough to answer with a run for its cost, as it may a later one. */
  opening?: Pair;
  counts: Counts;
};
export type ReplayOptions = {
  /** How long a result that is not the latest state may take to become it, which says whether sync() resolved early or the result is wrong. */
  grace?: number;
  timeout?: number;
  /** A test's stand-in for a bug: what it returns is read in place of the rows delivered. `committed` holds each statement committed so far. */
  distort?: (query: Query, rows: Row[], committed: readonly string[]) => Row[];
};

export const noCounts = (): Counts => ({ commits: 0, rollbacks: 0, states: 0, compared: 0, pairs: 0, lost: 0, apart: 0, deltas: 0, reruns: 0, probes: 0, family_probes: 0, families: 0, maintained: 0, folds: 0, member_seeds: 0 });

class Found extends Error {
  readonly query: number | undefined;
  readonly detail: Partial<Failure>;
  constructor(kind: string, query?: number, detail: Partial<Failure> = {}) {
    super(kind);
    this.query = query;
    this.detail = detail;
  }
}

/** The lock a statement waits for, and each process in its way: what it is, what it runs and since when, and what it waits for itself. */
const HOLDERS = `select l.locktype, l.mode, coalesce(l.relation::regclass::text, l.classid::regclass::text || ' ' || l.objid) as wanted,
    h.pid, h.backend_type, h.application_name, h.state, h.wait_event_type, h.wait_event, h.query,
    round(extract(epoch from clock_timestamp() - h.xact_start) * 1000)::int as xact_ms,
    (select json_agg(distinct k.mode) from pg_locks k where k.pid = h.pid and k.granted and (k.relation, k.classid, k.objid) is not distinct from (l.relation, l.classid, l.objid)) as holds
  from pg_stat_activity w join pg_locks l on l.pid = w.pid and not l.granted
    cross join lateral unnest(pg_blocking_pids(w.pid)) b(pid) join pg_stat_activity h on h.pid = b.pid
  where w.datname = current_database() and w.query = $1`;

/** A database of its own for replays, in which nothing repairs what the delta path builds. */
export class Bench {
  readonly #admin: Postgres;
  readonly #name: string;
  readonly #live: Postgres;
  /** postgres.js itself, for the writes and for the runs a live result is held to: they share nothing with the client under test but the server. */
  readonly #sql: postgres.Sql;
  /** With the delta path off, a run answers every shape. */
  readonly #runs: boolean;
  #schemas = 0;

  private constructor(admin: Postgres, name: string, url: string, runs: boolean) {
    this.#admin = admin;
    this.#name = name;
    this.#runs = runs;
    this.#live = new Postgres(url, { max: 4 });
    this.#sql = postgres(url, { max: 8, onnotice: () => {}, connection: { lock_timeout: 5000 } });
  }

  /** Makes the database, dropping one of that name. `settings` are the database's, kyber's among them, which its worker starts with. */
  static async open(serverUrl: string, name: string, settings: Record<string, string> = {}): Promise<Bench> {
    const admin = new Postgres(serverUrl, { max: 1 });
    // Dropping a database its worker is in asks kyber's own functions, in the database connected to.
    await admin.query("create extension if not exists kyber");
    await dropWithWorker(admin, name);
    await admin.query(`create database ${name} template template0`);
    const bench = new Bench(admin, name, Object.assign(new URL(serverUrl), { pathname: `/${name}` }).href, settings["kyber.delta_path"] === "off");
    await bench.#live.query("create extension kyber");
    await admin.query(`do $$ begin if not exists (select from pg_roles where rolname = '${READER}') then create role ${READER}; end if; end $$`);
    // The log of a deletion gives the row's key alone, which is what a query must remember its rows for. The commit ring gives the row whole.
    await decodeLogically(bench.#live, admin, name);
    // Before Postgres 18 a history's enable_seqscan = off costs its small plans past jit_above_cost, and loading LLVM from a slow disk has held a table's lock for longer than the drop of its schema waits.
    const all = { jit: "off", "kyber.delta_check_seconds": "0", "kyber.delta_scrub_share": "0", "kyber.rerun_max_share": "100", ...((await probationBuilt(admin)) && { "kyber.delta_probation": "0" }), ...settings };
    for (const [setting, value] of Object.entries(all)) await admin.query(`alter database ${name} set ${setting} = '${value}'`);
    return bench;
  }

  async close(): Promise<void> {
    await this.#live.end();
    await this.#sql.end();
    await dropWithWorker(this.#admin, this.#name);
    await this.#admin.end();
  }

  async server(): Promise<Record<string, number>> {
    return JSON.parse((await this.#sql<[{ s: string }]>`select kyber.server() as s`)[0].s);
  }

  /** Replays a plan, and once more where catalog changes took the pair it opens with and it met no other, which says nothing of the path. One whose opening pair was missed for any other reason is not replayed. */
  async meet(plan: Plan, options: ReplayOptions = {}): Promise<Outcome & { again: boolean }> {
    const first = await this.replay(plan, options);
    if (first.failure || first.counts.pairs || first.opening !== "lost") return { ...first, again: false };
    const second = await this.replay(plan, options);
    for (const k of Object.keys(first.counts) as (keyof Counts)[]) second.counts[k] += first.counts[k];
    return { ...second, again: true };
  }

  /** Runs a plan to its end, or to its first failure. */
  async replay(plan: Plan, { grace = 2000, timeout = 60_000, distort = (_, rows) => rows }: ReplayOptions = {}): Promise<Outcome> {
    const schema = `h${++this.#schemas}`;
    const put = (text: string) => text.replace(/\b(items|notes(?:_\d)?)\b/g, `${schema}.$1`);
    await this.#sql.unsafe([`create schema ${schema}`, `grant usage on schema ${schema} to ${READER}`, ...[...plan.schema, ...insertRows(plan), ...plan.extras].map(put)].join(";\n"));
    await this.#sql.unsafe("analyze");

    const counts = noCounts();
    const commits = new Commits();
    const committed: string[] = [];
    const queries = plan.queries.map((query) => ({ query, text: put(query.text), line: new Timeline(commits) }));
    type Watched = { of: (typeof queries)[number]; at: number; live: LiveQuery<Row[]>; reader: Reader<Row[]>; rows: Row[]; seen: string | undefined };
    const watched = new Map<number, Watched>();
    const sessions = new Map<number, { conn: ReservedSql; statements: string[] }>();
    const canon = (query: Query, rows: readonly Row[]): string => {
      const texts = rows.map((r) => JSON.stringify(r));
      return `[${(ordered(query.text) ? texts : texts.sort()).join(",\n")}]`;
    };
    /** A query's result now, as its role and settings, from a run of its own. */
    const run = ({ query, text }: (typeof queries)[number]) =>
      this.#sql.begin(async (tx) => {
        for (const [name, value] of Object.entries(query.identity.settings ?? {})) await tx`select set_config(${name}, ${value}, true)`;
        if (query.identity.role) await tx.unsafe(`set local role ${query.identity.role}`);
        return canon(query, await tx.unsafe<Row[]>(text, query.params));
      });
    const record = async () => {
      const texts = await Promise.all(queries.map(run));
      for (const [i, q] of queries.entries()) q.line.record(commits.latest, texts[i]!);
      for (const [i, a] of queries.entries())
        if (queries.some((b, j) => j < i && b.text === a.text && JSON.stringify(b.query.params) === JSON.stringify(a.query.params) && texts[i] !== texts[j])) counts.apart++;
    };
    /** Every state delivered since the last look, each held to the history. */
    const look = () => {
      for (const w of watched.values()) {
        const { query, line } = w.of;
        for (const b of w.reader.drain()) {
          counts.states++;
          const about = { txids: b.txids, resynced: b.resynced };
          if (b.resynced || w.live.repairCount > 0) throw new Found("the client mended its result", w.at, { detail: about });
          // The first batch is the first result, and has no events.
          if (w.seen !== undefined && JSON.stringify(apply(w.rows, b.events)) !== JSON.stringify(b.value)) throw new Found("a batch's events do not rebuild its value", w.at, { detail: { ...about, before: w.rows, events: b.events, rows: b.value } });
          w.rows = b.value;
          w.seen = canon(query, distort(query, b.value, committed));
          const [wrong] = line.deliver(w.seen, b.txids);
          if (wrong) throw new Found(wrong.kind, w.at, { actual: w.seen, expected: line.latest!, detail: { ...about, ...wrong.detail } });
        }
        if (w.reader.error !== undefined) throw new Found("a live query ended", w.at, { error: String((w.reader.error as Error).message ?? w.reader.error) });
      }
    };
    const watch = async (at: number) => {
      const of = queries[at]!;
      const live = await (this.#live.as(of.query.identity).watch<Row>(of.text, of.query.params) as Promise<LiveQuery<Row[]>>).catch((e: Error) => {
        throw new Found("a live query did not start", at, { error: e.message });
      });
      of.line.restart(commits.latest);
      watched.set(at, { of, at, live, reader: new Reader(live), rows: [], seen: undefined });
      look();
    };
    /** Every result caught up with the last commit, and each held to a run. */
    const sync = async () => {
      await Promise.all(
        [...watched.values()].map((w) =>
          w.live.sync({ timeout }).catch((e: Error) => {
            throw new Found("sync() failed", w.at, { error: e.message });
          }),
        ),
      );
      look();
      for (const w of watched.values()) {
        const { query, line } = w.of;
        const now = await run(w.of);
        if (now !== line.latest) throw new Error(`a statement gave two results for one state, which no live query can be held to: ${query.text}\n${line.latest}\n${now}`);
        counts.compared++;
        const held = () => canon(query, distort(query, w.live.data as Row[], committed));
        const actual = held();
        for (const until = Date.now() + grace; Date.now() < until && (held() !== now || w.seen !== now); look()) await sleep(5);
        if (held() !== now) throw new Found("after sync() the result is not the latest state", w.at, { actual, expected: now });
        if (actual !== now) throw new Found("sync() resolved before the result caught up", w.at, { actual, expected: now });
        if (w.seen !== now) throw new Found("the batches stop short of the result", w.at, { actual: w.seen!, expected: now });
      }
    };

    let at = 0;
    let began = await this.server();
    // Without the preload, every change to a tracked unlogged table is answered by a run.
    const runs = this.#runs || (!began.preloaded && plan.schema.some((sql) => sql.startsWith("create unlogged")));
    let mark = began;
    const since = (then: Record<string, number>, now: Record<string, number>, key: string) => (now[key] ?? 0) - (then[key] ?? 0);
    const pathTo = (now: Record<string, number>): Path => (since(mark, now, "reruns") ? "run" : !since(mark, now, "deltas") ? "skip" : since(mark, now, "probes") ? "probe" : "unprobed");
    /** The commits since every result was last held to a run, and the one before them, if it was alone and took a match away. */
    let recent: { tx: number; takes: Takes | undefined }[] = [];
    let took: Taken | undefined;
    let opening: Pair | undefined;
    let failure: Failure | undefined;
    try {
      await record();
      for (const [i, step] of plan.steps.entries()) {
        at = i;
        if ("watch" in step) {
          await watch(step.watch);
          // A first run answers no commit.
          mark = await this.server();
          if (!counts.commits) began = mark;
        } else if ("rewatch" in step) {
          look();
          await watched.get(step.rewatch)?.live.close();
          watched.delete(step.rewatch);
          await watch(step.rewatch);
        } else if ("sync" in step) {
          await sync();
          const now = await this.server();
          const path = pathTo(now);
          const [only, more] = recent;
          if (only) {
            const q = only.takes && !more && now.queries === 1 && watched.has(only.takes.query) ? queries[only.takes.query] : undefined;
            const next: Taken | undefined = q && { tx: only.tx, takes: only.takes!, path, changed: q.line.changed(commits.latest), moved: path === "run" && since(mark, now, "delta_revalidations") > 0 };
            const shape = q && (runs ? { ...shapeOf(q.query.shape), path: "run" as const } : shapeOf(q.query.shape));
            const pair = next && pairOf(shape!, took, next);
            if (pair === "met") counts.pairs++;
            if (pair === "lost") counts.lost++;
            opening ??= pair;
            took = next;
          }
          mark = now;
          recent = [];
        } else {
          let session = sessions.get(step.tx);
          if (!session) {
            session = { conn: await this.#sql.reserve(), statements: [] };
            sessions.set(step.tx, session);
            await session.conn.unsafe("begin");
          }
          const { conn, statements } = session;
          const send = (text: string) =>
            conn.unsafe(text).catch((e: Error) => {
              throw new Found("a write failed", undefined, { error: e.message.replaceAll(`${schema}.`, ""), detail: { statement: text } });
            });
          if ("sql" in step) {
            if (step.undone) await send("savepoint s");
            await send(put(step.sql));
            if (step.undone) await send("rollback to savepoint s");
            else statements.push(step.sql);
            continue;
          }
          // Read once the writes are in, so that the transaction takes an id as it would without this.
          const txid = (await conn<[{ x: string | null }]>`select pg_current_xact_id_if_assigned()::text as x`)[0].x;
          await send(step.end);
          sessions.delete(step.tx);
          conn.release();
          if (step.end === "rollback") {
            counts.rollbacks++;
            if (txid) commits.aborted.add(txid);
          } else {
            counts.commits++;
            commits.latest++;
            if (txid) commits.index.set(txid, commits.latest);
            committed.push(...statements);
            recent.push({ tx: step.tx, takes: step.takes });
            await record();
          }
          look();
        }
      }
      // A plan cut short after a commit, as the reducer cuts one at the step its failure came up at, still ends with every result held to a run: a wrong state the worker delivers after the client's last look is found all the same, so whether the plan fails never depends on which of the two came first.
      if (!("sync" in (plan.steps.at(-1) ?? {}))) await sync();
    } catch (e) {
      if (!(e instanceof Found)) throw e;
      // A batch arrives before the worker publishes what it counted, and a sync resolves once it has.
      await Promise.all([...watched.values()].map((w) => w.live.sync({ timeout: 5000 }).catch(() => {})));
      const now = await this.server();
      const first = recent.length === 1 && follows(took, recent[0]!.takes) ? took : undefined;
      failure = {
        kind: e.message,
        shape: e.query === undefined ? plan.shape : plan.queries[e.query]!.shape,
        ...(e.query !== undefined && { query: e.query }),
        tx: recent.at(-1)?.tx ?? null,
        path: pathTo(now),
        handoff: first ? `transaction ${first.tx}, answered by ${answeredBy[first.path]}, the answer ${first.changed ? "changed" : "as it was"}` : null,
        step: at,
        ...e.detail,
        detail: { ...e.detail.detail, worker: Object.fromEntries(TALLIES.map((k) => [k, since(mark, now, k)])) },
      };
    } finally {
      await Promise.all([...watched.values()].map((w) => w.live.close().catch(() => {})));
      for (const { conn } of sessions.values()) {
        await conn.unsafe("rollback").catch(() => {});
        conn.release();
      }
    }
    const ended = await this.server();
    for (const k of TALLIES) counts[k] = since(began, ended, k);
    const repaired = REPAIRS.filter((k) => since(began, ended, k) !== 0);
    if (repaired.length) throw new Error(`the worker checked or repaired results, which this counts on it not doing: ${repaired.join(", ")}`);
    if (ended.worker !== began.worker) failure ??= { kind: "the worker ended, and another took its place", shape: plan.shape, tx: null, path: "skip", handoff: null, step: at, detail: {} };
    await this.#drop(schema);
    return { ...(failure && { failure }), ...(opening && { opening }), counts };
  }

  /** Drops a history's schema. Its live queries have closed and its transactions have ended, so nothing should hold a lock on it: where something does for as long as lock_timeout, the error says what, as it was each second. */
  async #drop(schema: string): Promise<void> {
    const text = `drop schema ${schema} cascade`;
    const held: unknown[] = [];
    const look = setInterval(() => void this.#live.query(HOLDERS, [text]).then((rows) => held.push(rows), (e) => held.push(String(e))), 1000);
    try {
      await this.#sql.unsafe(text);
    } catch (e) {
      throw new Error(`${text}: ${(e as Error).message}, behind ${JSON.stringify(held, null, 1)}`, { cause: e });
    } finally {
      clearInterval(look);
    }
  }
}
