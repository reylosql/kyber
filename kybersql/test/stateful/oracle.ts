// The states a live query may deliver, given every state the database was in: the one rule the hunt's history.ts and stateful.ts hold a delivery to.
//
// A history is written by one writer, so its commits have one order. After each, before the next, every statement is run and its result recorded. A live query may skip states (commits delivered together), and may never deliver one that is not in the history, go back, show less than a commit its batch names, or name what did not commit or was named before.

/** The commits of one history, by transaction id. */
export class Commits {
  /** The index of the history's last state; 0 is the state before the first commit. */
  latest = 0;
  /** The state each commit made, by its transaction id. */
  readonly index = new Map<string, number>();
  readonly aborted = new Set<string>();
  /** Ids a crash may hand out again, which a batch may name for either transaction that had one. */
  readonly reissuable = new Set<string>();
}

export type Violation = { kind: string; detail: Record<string, unknown> };

/** One statement's result in every state of a history, and the states one subscription to it has delivered. Results are texts, equal where Postgres's are. */
export class Timeline {
  readonly #commits: Commits;
  /** The result in each state. Equal texts are one string, so a history of a large result holds each version of it once. */
  readonly #states: string[] = [];
  readonly #known = new Map<string, number[]>();
  readonly #named = new Set<string>();
  /** The earliest state the last one delivered can have been: every later one it equals is allowed too, so this refuses nothing that could be right. */
  #at = 0;

  constructor(commits: Commits) {
    this.#commits = commits;
  }

  record(index: number, text: string): void {
    const seen = this.#known.get(text);
    if (seen) seen.push(index);
    else this.#known.set(text, [index]);
    this.#states[index] = seen ? this.#states[seen[0]!]! : text;
  }

  /** The result in a state, by its index. */
  state(index: number): string | undefined {
    return this.#states[index];
  }

  get latest(): string | undefined {
    return this.#states[this.#commits.latest];
  }

  /** Whether a commit changed the result. */
  changed(index: number): boolean {
    return this.#states[index] !== this.#states[index - 1];
  }

  named(txid: string): boolean {
    return this.#named.has(txid);
  }

  /** A new subscription, whose first result shows this state or a later one. */
  restart(from: number): void {
    this.#at = from;
    this.#named.clear();
  }

  /** Takes a delivered state and the transactions its batch names, and returns what is wrong with them. */
  deliver(text: string, txids: readonly string[]): Violation[] {
    const { index, aborted, reissuable } = this.#commits;
    const wrong: Violation[] = [];
    let from = this.#at;
    for (const txid of txids) {
      const commit = index.get(txid);
      if (aborted.has(txid)) wrong.push({ kind: "a batch names a transaction that rolled back", detail: { txid } });
      else if (commit === undefined) {
        if (!reissuable.has(txid)) wrong.push({ kind: "a batch names a transaction that is not a commit", detail: { txid } });
      } else {
        if (this.#named.has(txid)) wrong.push({ kind: "a batch names a commit an earlier batch named", detail: { txid, commit } });
        else if (commit <= this.#at) wrong.push({ kind: "a batch names a commit an earlier state already showed", detail: { txid, commit, previous: this.#at } });
        this.#named.add(txid);
        from = Math.max(from, commit);
      }
    }
    const matches = this.#known.get(text) ?? [];
    const state = matches.find((i) => i >= from);
    if (state !== undefined) this.#at = state;
    else
      wrong.push({
        kind: matches.length ? "a delivered state goes back in the history" : "a delivered state is no state of the database",
        detail: { atLeast: from, matches, last: this.#states[this.#at], next: this.#states[Math.min(this.#at + 1, this.#commits.latest)], latest: this.latest },
      });
    return wrong;
  }
}
