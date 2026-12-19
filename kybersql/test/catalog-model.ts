/**
 * Two live queries, run or probed in one batch, over two transactions that each write some of four things: rows, which
 * the batch's snapshot decides; a policy and a role's memberships, which a plan is made from; and a function's body,
 * which a run reads as it calls it. Postgres reads the last three as they are now, whatever the snapshot. A state is
 * right where one commit point has all it was made from: every transaction up to it, and none after.
 *
 * A commit is logged, shows to new snapshots, sends its invalidations, and only then lets go of its locks. A policy's
 * change holds its table's lock to the end, which a plan waits for; nothing a run takes waits for the other two.
 * The worker counts each message as it takes it in, and again as decoding replays it, and compares counts to say
 * whether the catalog moved under what it read.
 *
 * Primary. A cache miss reads what shows now. A run waits for a table's lock for as long as it takes, every message
 * names something both queries read, and they share one plan, as the queries of one statement and role do.
 */
export type Backend = "logical" | "ring";
type Object = "rows" | "policy" | "member" | "function";
export type Writes = Object | "rows+policy" | "rows+member" | "rows+function";
/** Where a worker compares counts, and what it does where they differ. */
export type Rule = {
  /** The count a run is held to: the one it began with, or the one read as its batch's snapshot was taken. */
  since: "run" | "snapshot";
  /** Whether a message decoding replays counts, beside the queue's own. */
  replays: boolean;
  /** Whether a run from a fresh parse is held to it too. */
  fresh: boolean;
  /** Whether a run that failed is, rather than ending its query. */
  failed: boolean;
  /** Whether a run takes in the queue of messages before it compares. */
  take: boolean;
  /** Where a run that met a change is made again: in its batch, or in the next, at a snapshot of its own. */
  again: "batch" | "next";
  /** Which runs wait, before they compare, for every commit that shows to have sent its messages. */
  sent: "none" | "failed" | "all";
  /** After this many runs in a row that met a change, a query's run is held to what came before its executor started, and not to what came after. */
  bound?: number;
  /** Whether such a run waits for those messages before its executor starts. */
  boundSent?: boolean;
  /** Whether one that failed is held to them too, rather than ending its query whatever came. */
  boundFailed?: boolean;
};
export const shipped: Rule = { since: "run", replays: true, fresh: false, failed: false, take: false, again: "batch", sent: "none" };

const A = 1;
const B = 2;
const ids = [A, B] as const;

/** The transactions each part of a state was made from: its plan, of policies and memberships, and the body it called. */
type Seen = { rows: number; plan: number; body: number };
type Query = {
  /** The state last delivered; null before the first. */
  held: Seen | null;
  /** The commits that reached it and no state of its shows. */
  owed: number;
  /** A change that names no table reached it (sweep_catalog_changes): it runs, whatever its snapshot shows. */
  swept: boolean;
  /** Its runs in a row that met a change, up to the bound. */
  met: number;
};
type Batch = {
  at: "begun" | "snapped" | "turn" | "start" | "plan" | "call" | "compare";
  snapshot: number;
  stamp: number;
  caught: boolean;
  /** The queries whose turn is over. */
  done: number;
  // The turn: whose it is, how, the count it began with, and what it read.
  turn: number;
  path: "kept" | "fresh" | "probe";
  /** The other query's run follows on this one's executor (run_family). */
  family: boolean;
  seen: number;
  /** And the count as its executor started, its plan made and its tables locked. */
  started: number;
  plan: number;
  body: number;
  failed: boolean;
};
type State = {
  // The transactions, by stage, and in the order they showed.
  locked: number;
  logged: number;
  shown: number;
  sent: number;
  ended: number;
  order: number[];
  // The worker. A message is counted once as taken in and once as replayed, two bits further up.
  counted: number;
  read: number;
  /** The count its last pass ended at: decoding and the caches agree while it stands (catalog_moved). */
  agreed: number;
  swept: number;
  // What its caches hold, and the kept plan; null where it must be read, or parsed, again.
  member: number | null;
  body: number | null;
  plan: number | null;
  queries: [Query, Query];
  batch: Batch | null;
};

type Edge = [label: string, to: State];

const changes = (writes: readonly Writes[], what: Object): number => ids.reduce<number>((set, t) => (writes[t - 1]?.includes(what) ? set | t : set), 0);

/** Whether one commit point has exactly what `s` was made from. */
function whole(writes: readonly Writes[], order: readonly number[], s: Seen): boolean {
  const planned = changes(writes, "policy") | changes(writes, "member");
  let upTo = 0;
  for (let i = 0; ; i++) {
    if (s.rows === (upTo & changes(writes, "rows")) && s.plan === (upTo & planned) && s.body === (upTo & changes(writes, "function"))) return true;
    if (i === order.length) return false;
    upTo |= order[i]!;
  }
}

/**
 * What was wrong with a delivery. Part of its catalog is of a commit its rows do not show, or is missing one they do;
 * or a probe put its rows beside rows made under another; or a run over rows and a catalog that never stood together
 * raised, which ends its query.
 */
export type Wrong = `${"later" | "earlier"} ${"policy" | "member" | "function"}` | "beside another" | "failure";

function moves(backend: Backend, writes: readonly Writes[], rule: Rule, s: State, wrong: (what: Wrong) => void): Edge[] {
  const edges: Edge[] = [];
  const step = (label: string, to: State) => edges.push([label, to]);
  const rows = changes(writes, "rows");
  const policies = changes(writes, "policy");
  const members = changes(writes, "member");
  const bodies = changes(writes, "function");
  const planned = policies | members;
  const catalog = planned | bodies;
  const b = s.batch;

  for (const t of ids) {
    if (!writes[t - 1]) continue;
    const id = t === A ? " A" : " B";
    if (t & policies & ~s.locked) {
      // Its lock waits for another's, and for a run's plan to let go.
      if (!(s.locked & ~s.ended) && b?.at !== "call" && b?.at !== "compare") step("lock" + id, { ...s, locked: s.locked | t });
    } else if (!(t & s.logged)) step("log" + id, { ...s, logged: s.logged | t });
    else if (!(t & s.shown)) step("show" + id, { ...s, shown: s.shown | t, order: [...s.order, t] });
    else if (t & catalog & ~s.sent) step("send" + id, { ...s, sent: s.sent | t });
    else if (!(t & s.ended)) step("end" + id, { ...s, ended: s.ended | t });
  }

  /** AcceptInvalidationMessages: what each message names is forgotten. */
  const take = (w: State): State => {
    const taken = w.sent & ~w.counted;
    return taken ? { ...w, counted: w.counted | taken, member: taken & members ? null : w.member, body: taken & bodies ? null : w.body, plan: null } : w;
  };
  /** Decoding reads on, replaying the messages of each commit it passes; the ring's frames carry none. */
  const decode = (w: State, upTo: number): State => {
    const passed = upTo & ~w.read;
    const replayed = backend === "logical" ? passed & catalog : 0;
    return {
      ...w, read: w.read | passed,
      ...(replayed && { counted: w.counted | replayed << 2, member: null, body: null, plan: null }),
      queries: w.queries.map((q) => ({ ...q, owed: q.owed | passed })) as [Query, Query],
    };
  };
  const ready = backend === "ring" ? s.ended : s.logged;

  if (!b) {
    // A pass: decoding, then the sweep, which takes in the queue.
    if (ready & ~s.read || s.sent & ~s.counted || s.agreed !== s.counted) {
      const w = take(decode(s, ready));
      const sweep = w.counted & (bodies | members) & ~w.swept;
      step("pass", { ...w, agreed: w.counted, swept: w.swept | sweep, queries: w.queries.map((q) => (sweep ? { ...q, swept: true } : q)) as [Query, Query] });
    }
    if (s.queries.some((q) => due(q, s.shown))) {
      step("begin", { ...take(s), batch: { at: "begun", snapshot: 0, stamp: 0, caught: false, done: 0, turn: 0, path: "kept", family: false, seen: 0, started: 0, plan: 0, body: 0, failed: false } });
    }
    return edges;
  }
  const on = (to: Partial<Batch>, w: State = s): State => ({ ...w, batch: { ...b, ...to } });
  const over = (w: State = s): State => ({ ...w, batch: null });
  const replacing = (q: Query): [Query, Query] => s.queries.map((was, i) => (i === b.turn ? q : was)) as [Query, Query];
  const q = s.queries[b.turn]!;
  const bounded = rule.bound !== undefined && q.met >= rule.bound;
  const unsent = s.shown & catalog & ~s.sent;
  const since = (w: State, from: number): number => w.counted & ~from & (rule.replays ? ~0 : A | B);
  const again = (w: State) => step("run again in the next batch", over({ ...w, queries: replacing({ ...q, met: Math.min(q.met + 1, rule.bound ?? 0) }) }));

  switch (b.at) {
    case "begun": {
      step("snapshot", on({ at: "snapped", snapshot: s.shown, stamp: s.counted }));
      break;
    }
    case "snapped": {
      // On the ring a commit the snapshot shows is waited for; decoding reads to where the WAL ended.
      if (backend === "ring" && b.snapshot & ~s.ended) break;
      const w = decode(s, ready);
      const caught = backend === "ring" ? !(s.counted & bodies & ~s.swept) : w.counted === s.agreed;
      if (!caught && backend === "logical") step("put off", over(w));
      step(caught ? "catch up" : "go on", on({ at: "turn", caught }, w));
      break;
    }
    case "turn": {
      const turns = [0, 1].filter((i) => !(b.done & 1 << i) && due(s.queries[i]!, b.snapshot));
      for (const i of turns) {
        const q = s.queries[i]!;
        const name = " " + (i + 1);
        if (!q.held) step("run" + name + " fresh", on({ at: "start", turn: i, path: "fresh", family: false }));
        else {
          step("run" + name, on({ at: "start", turn: i, path: "kept", family: false }));
          if (i === 0 && turns.length === 2) step("run both", on({ at: "start", turn: 0, path: "kept", family: true }));
          if (b.caught && !q.swept && !(q.owed & b.snapshot & catalog)) step("probe" + name, on({ at: "start", turn: i, path: "probe", family: false }));
        }
      }
      step("batch ends", over());
      break;
    }
    case "start": {
      const w = take(s);
      step("count", on({ at: "plan", seen: w.counted }, w));
      break;
    }
    case "plan": {
      // The table's lock, then the messages, as LockRelationOid takes them in, then the plan, from what shows now.
      if (s.locked & ~s.ended) break;
      if (bounded && rule.boundSent && unsent) break;
      const w = take(s);
      // A probe is of the classification its result was seeded under (kyber_delta_tie), and is compared before it reads.
      if (b.path === "probe" && (w.plan === null || w.counted !== b.stamp)) {
        step("probe gives way", on({ at: "start", path: "kept" }, w));
        break;
      }
      const member = w.member ?? w.shown & members;
      const plan = b.path !== "fresh" && w.plan !== null ? w.plan : w.shown & policies | member;
      step("plan", on({ at: "call", plan, started: bounded ? w.counted : 0 }, { ...w, member, plan }));
      break;
    }
    case "call": {
      const body = s.body ?? s.shown & bodies;
      step("call", on({ at: "compare", body, failed: false }, { ...s, body }));
      // A function's new body can refuse the rows it was written to replace, as a policy's cast can.
      if (!whole(writes, s.order, { rows: b.snapshot & rows, plan: b.plan, body })) step("call raises", on({ at: "compare", body, failed: true }, { ...s, body }));
      break;
    }
    case "compare": {
      if (unsent && !bounded && (rule.sent === "all" || rule.sent === "failed" && b.failed)) break;
      const w = rule.take ? take(s) : s;
      const held = (b.path !== "fresh" || rule.fresh && (!b.failed || rule.failed)) && (!bounded || !b.failed || rule.boundFailed);
      const moved = held && since(bounded ? { ...w, counted: b.started } : w, b.path === "probe" || rule.since === "snapshot" ? b.stamp : b.seen) !== 0;
      if (moved || b.failed && b.path !== "fresh") {
        if (b.path === "probe") step("probe gives way", on({ at: "start", path: "kept" }, w));
        else if (moved && rule.again === "next") again(w);
        else step("run again", on({ at: "start", path: "fresh", family: false }, { ...w, plan: null }));
        break;
      }
      if (b.failed) {
        wrong("failure");
        break;
      }
      const state = { rows: b.snapshot & rows, plan: b.plan, body: b.body };
      if (b.path === "probe" && (q.held!.plan !== b.plan || q.held!.body !== b.body)) wrong("beside another");
      else if (!whole(writes, w.order, state)) {
        const of = (what: "policy" | "member" | "function", had: number, all: number) => {
          if (had & all & ~b.snapshot) wrong(`later ${what}`);
          if (b.snapshot & all & ~had) wrong(`earlier ${what}`);
        };
        of("policy", b.plan, policies);
        of("member", b.plan, members);
        of("function", b.body, bodies);
      }
      const queries = replacing({ held: state, owed: w.read & ~b.snapshot, swept: false, met: 0 });
      const done = b.done | 1 << b.turn;
      step("deliver " + (b.turn + 1), on(b.family && b.turn === 0 ? { at: "compare", turn: 1, done } : { at: "turn", turn: 0, done }, { ...w, queries }));
      break;
    }
  }
  return edges;
}

/** A query has a turn where it has no state yet, a sweep reached it, or the snapshot shows a commit that did. */
const due = (q: Query, shown: number): boolean => !q.held || q.swept || (q.owed & shown) !== 0;

const begin = (first: boolean): State => ({
  locked: 0, logged: 0, shown: 0, sent: 0, ended: 0, order: [], counted: 0, read: 0, agreed: 0, swept: 0, member: first ? null : 0, body: first ? null : 0, plan: first ? null : 0,
  queries: [0, 1].map(() => ({ held: first ? null : { rows: 0, plan: 0, body: 0 }, owed: 0, swept: false, met: 0 })) as [Query, Query], batch: null,
});

/**
 * Breadth first, so the trace to each kind of wrong delivery is a shortest one. `first` starts both queries with no state
 * of theirs delivered. `stuck` counts the states with no way left to an end: a run that is turned away for ever.
 */
export function explore(backend: Backend, writes: readonly Writes[], rule: Rule, first = false) {
  const nodes: { state: State; from: number; action: string }[] = [{ state: begin(first), from: -1, action: "" }];
  const seen = new Map([[JSON.stringify(nodes[0]!.state), 0]]);
  const trace = (at: number): string[] => (at <= 0 ? [] : [...trace(nodes[at]!.from), nodes[at]!.action]);
  const wrong: Partial<Record<Wrong, string[]>> = {};
  const into: number[][] = [[]];
  const ends: number[] = [];
  let transitions = 0;
  const last = JSON.stringify({ rows: changes(writes, "rows"), plan: changes(writes, "policy") | changes(writes, "member"), body: changes(writes, "function") });
  for (let at = 0; at < nodes.length; at++) {
    const { state } = nodes[at]!;
    const next = moves(backend, writes, rule, state, (what) => (wrong[what] ??= trace(at)));
    if (!next.length) {
      // Nothing is left to do, so each query holds what the database says, unless a failure ended one.
      if (!state.batch?.failed && state.queries.some((q) => JSON.stringify(q.held) !== last)) throw new Error("stale at the end: " + trace(at).join(", "));
      ends.push(at);
    }
    for (const [action, to] of next) {
      transitions++;
      const key = JSON.stringify(to);
      const known = seen.get(key);
      if (known !== undefined) {
        into[known]!.push(at);
        continue;
      }
      seen.set(key, nodes.length);
      into.push([at]);
      nodes.push({ state: to, from: at, action });
    }
  }
  const live = new Set(ends);
  for (const at of live) for (const from of into[at]!) live.add(from);
  return { states: nodes.length, transitions, terminals: ends.length, stuck: nodes.length - live.size, wrong };
}
