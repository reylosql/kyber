/**
 * One query reads two keys for the first time, on a run or on a probe. A and B each change their own
 * key once, from 0 to 1. Thus acknowledging A requires a 1 at A, independently of the worker's bookkeeping,
 * even if the query can still show either value at B. No later write can undo the evidence.
 *
 * Primary, synchronous writes, watched tables with complete frames, no other hits on these keys.
 * A write includes taking an xid and testing the existing WatchLocks. Append and local flush are one
 * step. The worker drains entire available prefixes, never between catch-up and registration. We model
 * successful catch-up (wait for a visible writer's frame rather than abandon the probe), not timeouts,
 * history eviction, overflow, DDL, crashes, or the progress mask's size. A subsequent turn, a run or a
 * probe for the changes held, is atomic at a caught-up snapshot. These are bounds on the model, not a
 * proof about the C implementation.
 */
export type Backend = "logical" | "ring";
export type OmitRule = "recent" | "seen" | "settle" | "keep invisible" | "wait for answer" | "wait for frame" | "progress first"
  | "take back" | "run for reported" | "catch up";
export const A = 1;
export const B = 2;
const keys = [A, B] as const;
const both = A | B;

type State = {
  phase: "before" | "snapshot" | "cut" | "caught" | "asked" | "live";
  // A bit per writer in each set. On the ring, finishing includes publishing the frame.
  written: number;
  flushed: number;
  visible: number;
  finished: number;
  read: number;
  snapshot: number;
  cut: number;
  watches: number;
  // The writers out of the proc array when the settle step asked it.
  asked: number;
  settle: number;
  pending: number;
  // Of those pending, what a registration reported: the worker holds no change of them.
  reported: number;
  // What the published position is past, for sync().
  said: number;
  named: number;
  answer: number;
  acknowledged: number;
};

const start: State = {
  phase: "before", written: 0, flushed: 0, visible: 0, finished: 0, read: 0,
  snapshot: 0, cut: 0, watches: 0, asked: 0, settle: 0, pending: 0, reported: 0, said: 0, named: 0, answer: 0, acknowledged: 0,
};

type Edge = [string, State];

function moves(backend: Backend, s: State, omit?: OmitRule): Edge[] {
  const edges: Edge[] = [];
  const step = (label: string, changes: Partial<State>) => edges.push([label, { ...s, ...changes }]);
  const ring = backend === "ring";
  const available = ring ? s.finished : s.flushed;
  for (const k of keys) {
    const id = k === A ? "A" : "B";
    if (!(s.written & k)) {
      step("write " + id, { written: s.written | k, watches: ring && (s.phase === "asked" || s.phase === "live") ? s.watches | k : s.watches });
    } else if (!(s.flushed & k)) {
      step("flush " + id, { flushed: s.flushed | k });
    } else if (!(s.visible & k)) {
      step("show " + id, { visible: s.visible | k });
    } else if (!(s.finished & k)) {
      step((ring ? "publish " : "unlock ") + id, { finished: s.finished | k });
    }
  }

  if (s.phase === "before") step("snapshot", { phase: "snapshot", snapshot: s.visible });
  // batch_begin samples the WAL insert end *after* taking the snapshot. The ring has no such cutoff.
  if (!ring && s.phase === "snapshot") step("cut", { phase: "cut", cut: s.flushed });
  if (ring ? s.phase === "snapshot" && !(s.snapshot & ~s.finished) : s.phase === "cut") {
    step("catch up", { phase: "caught", read: ring ? available : s.cut });
  }
  // The WatchLocks are in, and kyber_settle_unshown asks the proc array, then the commit log ("register").
  if (ring && s.phase === "caught") step("ask", { phase: "asked", asked: s.visible });
  if (s.phase === (ring ? "asked" : "caught")) {
    const missed = s.read & ~s.snapshot;
    if (ring) {
      // ring_seen_after_probe / settle_hit for frames already read. For the rest, a write before
      // registration met no WatchLock: ring_probe_settle / kyber_settle_unshown must cover it.
      // A commit is in the log before it leaves the proc array. Asked the other way round, one between the two is in neither.
      const lost = omit === "progress first" ? s.visible & ~s.asked : 0;
      const pending = omit === "seen" ? 0 : missed;
      step("register", {
        phase: "live", answer: s.snapshot, asked: 0, pending, reported: pending,
        settle: omit === "settle" ? 0 : s.written & ~s.read & ~s.watches & ~lost,
      });
    } else {
      // report_recent in kyber_decoder_set / kyber_decoder_extend. Future decoding matches directly.
      const pending = omit === "recent" ? 0 : missed;
      // on_hit takes back a position published past a commit reported only now.
      step("register", { phase: "live", answer: s.snapshot, pending, reported: pending, said: omit === "take back" ? s.said : s.said & ~pending });
    }
  }

  if (s.phase === "before" && available !== s.read) step("drain", { read: available });
  // publish_progress, unless a query still owes a commit.
  if ((s.phase === "before" || s.phase === "live" && !s.pending) && s.said !== s.read) step("say", { said: s.read });
  if (s.phase === "live") {
    if (available !== s.read) {
      const hits = (available & ~s.read) & (ring ? s.watches | s.settle : both);
      step("drain", { read: available, pending: s.pending | hits });
    }
    const shown = s.pending & s.visible;
    const caught = !(s.visible & ~s.read);
    const pending = omit === "keep invisible" ? 0 : s.pending & ~shown;
    if (shown && caught) step("rerun", { answer: s.visible, named: s.named | shown, pending, reported: pending });
    // A probe puts the rows of the changes held into the answer held.
    const held = s.pending & ~s.reported;
    if (held & s.visible && (caught || omit === "catch up") && (!s.reported || omit === "run for reported")) {
      step("probe", { answer: s.answer | held & s.visible, named: s.named | shown, pending, reported: s.reported & pending });
    }
    // A delivery can name a commit while another is still owed. A progress proof cannot.
    const proven = ring && omit === "wait for frame" ? s.finished : s.read & s.finished;
    const proof = !s.pending || omit === "wait for answer" ? proven : 0;
    for (const k of keys) {
      // sync(), called once the commit shows, goes by the position.
      if ((s.named | proof | s.said & s.visible) & k & ~s.acknowledged) {
        step(k === A ? "ack A" : "ack B", { acknowledged: s.acknowledged | k });
      }
    }
  }
  return edges;
}

// Deliberately independent of pending, watches, frame positions and visibility tests.
function stale(acknowledged: number, answer: number): boolean {
  return (acknowledged & ~answer) !== 0;
}

// No snapshot gives a probe's answer unless it holds every writer that showed at it.
function torn(action: string, to: State): boolean {
  return action === "probe" && to.answer !== to.visible;
}

/** Breadth first, remembering all the state that can affect a continuation. The first failure is shortest. */
export function explore(backend: Backend, omit?: OmitRule) {
  const queue = [{ state: start, trace: [] as string[] }];
  const seen = new Set([JSON.stringify(start)]);
  let transitions = 0;
  let terminals = 0;
  for (const { state, trace } of queue) {
    const next = moves(backend, state, omit);
    if (!next.length) {
      if (state.acknowledged !== both) throw new Error("stuck: " + trace.join(", "));
      terminals++;
    }
    for (const [action, to] of next) {
      transitions++;
      if (stale(to.acknowledged, to.answer) || torn(action, to)) return { failure: [...trace, action], state: to };
      const key = JSON.stringify(to);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ state: to, trace: [...trace, action] });
    }
  }
  return { states: seen.size, transitions, terminals };
}

/** The intact protocol can reach this same prefix but refuses the premature acknowledgment. */
export function blocked(backend: Backend, failure: string[]): boolean {
  const before = replay(backend)(...failure.slice(0, -1));
  return !moves(backend, before).some(([action]) => action === failure.at(-1));
}

/** Check the concrete tests' schedules against the same transition relation, not a second timing diagram. */
export function replay(backend: Backend) {
  let state = start;
  return (...steps: string[]) => {
    for (const step of steps) {
      const next = moves(backend, state).find(([label]) => label === step);
      if (!next) throw new Error(`${backend}: cannot ${step} from ${JSON.stringify(state)}`);
      state = next[1];
    }
    return state;
  };
}
