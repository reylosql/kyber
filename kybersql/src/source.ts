// What a page reads of `sse()`'s or `websocket()`'s, by its URL: one connection each, made again by itself, however much
// of the page reads it with the same headers. browser.ts and react.ts are what an app imports; this is what they share. It
// imports nothing of Node's, and nothing else of kybersql's but wire.ts.
import { type Changes, type Events, HAVE, hexOf } from "./wire.ts";

/**
 * `live`: `data` follows every commit. `connecting`: no result yet, or a connection was lost, this page's
 * to the server or the server's to Postgres, and is being made again, with `data` as it last was, and
 * `error` where one of them failed. `error`: the server refused with a 4xx, or closed a WebSocket with
 * 1008, and is not asked again.
 */
export type LiveState<T> =
  | { readonly status: "connecting"; readonly data: T | undefined; readonly error: ServedError | undefined }
  | { readonly status: "live"; readonly data: T; readonly error: undefined }
  | { readonly status: "error"; readonly data: T | undefined; readonly error: ServedError };

export interface ServedOptions {
  /**
   * Sent with every request. A function is asked again at each, so `() => ({ authorization: … })` sends a renewed
   * token on the connection there is, where an object that changed opens another. A WebSocket cannot send any.
   */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** `include` sends cookies to another origin. */
  credentials?: "include" | "same-origin" | "omit";
}

/** Why a served live query ended, or could not start. Postgres's message stays on the server. */
export class ServedError extends Error {
  override name = "ServedError";
  /** The HTTP status the server answered with; 403 for a WebSocket it closed with 1008. */
  readonly status: number | undefined;
  /** The SQLSTATE the live query ended with. */
  readonly code: string | undefined;
  constructor(message: string, { status, code, cause }: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.status = status;
    this.code = code;
  }
}

export const CONNECTING: LiveState<any> = { status: "connecting", data: undefined, error: undefined };

/** A connection's changes as they arrive, for what keeps rows of its own: `undefined` where `state.data` is a whole result instead. */
export type Listener = (state: LiveState<unknown>, changes: readonly Changes[] | undefined) => void;

/**
 * What names a connection: its URL and what goes with it, so that two people's tokens are two connections, and a
 * token that changes is another. Headers from a function are asked for at each request, and any two functions are
 * taken for one.
 */
export const keyOf = (url: string, { headers, credentials }: ServedOptions): string => JSON.stringify([url, typeof headers === "function" || headers, credentials]);

/** The state of a connection now, by its key, for something that is subscribed to it. */
export const stateOf = (key: string): LiveState<any> => sources.get(key)?.state ?? CONNECTING;

/** Resolves once a connection's result is one read after this was asked, which every commit made before it is in. For something that is subscribed to it. */
export const confirm = (key: string): Promise<void> | undefined => sources.get(key)?.confirm();

/** Hears a URL's state whenever it changes, connecting where nothing on the page reads that URL yet with the same options. */
export function subscribe(url: string, listener: Listener, options: () => ServedOptions): () => void {
  const key = keyOf(url, options());
  let source = sources.get(key);
  if (!source) sources.set(key, (source = new Source(url, key)));
  // One entry a call, so that a function given twice is heard, and dropped, twice.
  const entry: Subscriber = { listener, options };
  source.add(entry);
  return () => source.delete(entry);
}

// ---------------------------------------------------------------------------------------------

interface Subscriber {
  readonly listener: Listener;
  readonly options: () => ServedOptions;
}

/** What the page is reading, by its key. */
const sources = new Map<string, Source>();
/** What makes each connection that was lost again at once, while it waits to be: all that have not hurried so already. */
const lost = new Set<() => void>();

/** The server writes to a quiet connection every 15 seconds: this long without hearing it, the connection is gone. */
const SILENT_MS = 40_000;
/** The same for a page shown again, which may have been suspended meanwhile: one beat missed. */
const MISSED_MS = 20_000;
const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 10_000;
/** Refusals that ask to be asked again. */
const LATER = [408, 425, 429];

class Source {
  readonly #url: string;
  readonly #key: string;
  readonly #subscribers = new Set<Subscriber>();
  state: LiveState<any> = CONNECTING;
  /** Ends the connection there is, and stops the wait for the next. */
  #disconnect: (() => void) | undefined;
  /** Whether the connection there is has sent its first event. */
  #answered = false;
  /** Who waits for a connection's first event, not asked for yet. */
  #waiting: (() => void)[] = [];
  #attempt = 0;
  /** Whether it has skipped a wait because another of the page's connections came back, since one of its own last lasted. */
  #hurried = false;

  constructor(url: string, key: string) {
    this.#url = url;
    this.#key = key;
  }

  add(subscriber: Subscriber): void {
    this.#subscribers.add(subscriber);
    // Something new that reads a URL the server refused asks again, and never hears the old refusal: whoever is signed in may have changed.
    if (this.state.status === "error") this.#set({ ...this.state, status: "connecting" });
    else {
      if (this.state.data !== undefined) subscriber.listener(this.state, undefined);
      if (this.#disconnect) return;
    }
    this.#connect();
  }

  delete(subscriber: Subscriber): void {
    if (!this.#subscribers.delete(subscriber) || this.#subscribers.size) return;
    // What unmounts and mounts again in one turn, as React does in strict mode, keeps its connection.
    setTimeout(() => {
      if (this.#subscribers.size || sources.get(this.#key) !== this) return;
      sources.delete(this.#key);
      this.#disconnect?.();
    });
  }

  /** A connection's first event follows every commit made before it was asked for, so this makes one, with what is shown staying as it is. */
  confirm(): Promise<void> {
    return new Promise((resolve) => {
      this.#waiting.push(resolve);
      if (this.#answered) this.#reconnect();
    });
  }

  #reconnect(): void {
    this.#disconnect?.();
    this.#connect();
  }

  #set(state: LiveState<unknown>, changes?: readonly Changes[]): void {
    this.state = state;
    for (const { listener } of [...this.#subscribers])
      try {
        listener(state, changes);
      } catch (e) {
        // The page's own error, for the page's own handler: not the connection's.
        setTimeout(() => {
          throw e;
        });
      }
  }

  #connect(): void {
    // Whatever calls this may do so in the turn the last reader went, before its connection ends with it. One that comes before then connects.
    const reader = [...this.#subscribers].at(-1);
    if (!reader) return void (this.#disconnect = undefined);
    const abort = new AbortController();
    const { signal } = abort;
    let heard = Date.now();
    let since = 0;
    /** Why what arrives may miss a commit, until the server says that it does not. */
    let stale: ServedError | undefined;
    let waiting = this.#waiting;
    this.#waiting = [];
    this.#answered = false;
    const silence = setInterval(() => Date.now() - heard > SILENT_MS && over(), 5_000);
    const stop = (this.#disconnect = () => {
      clearInterval(silence);
      abort.abort();
      this.#answered = false;
      this.#waiting.push(...waiting);
      waiting = [];
    });

    /** The connection ended: made again after a wait, unless the server refused. */
    const over = (error?: ServedError) => {
      if (signal.aborted) return;
      stop();
      // What ended the live query says more than the server's 500 to each request to start it again.
      if (error?.status! >= 500 && this.state.error?.code) error = new ServedError(error!.message, { status: error!.status!, code: this.state.error.code });
      const refused = error?.status !== undefined && error.status < 500 && !LATER.includes(error.status);
      if (refused || error || this.state.status === "live") this.#set({ status: refused ? "error" : "connecting", data: this.state.data, error } as LiveState<unknown>);
      if (refused) return;
      // One that lasted starts the waits again. A server that restarts loses every browser at once, so each waits its own time.
      if (since && Date.now() - since > RETRY_MAX_MS) [this.#attempt, this.#hurried] = [0, false];
      const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.#attempt++) * (0.5 + Math.random() / 2);
      const waits = new AbortController();
      const again = () => {
        cancel();
        this.#connect();
      };
      const cancel = (this.#disconnect = () => {
        clearTimeout(retry);
        waits.abort();
        lost.delete(hurry);
      });
      const retry = setTimeout(again, wait);
      page.addEventListener?.("online", again, waits);
      onReturn(again, waits);
      // Once: two that a server keeps cutting off would otherwise wake each other with no wait at all.
      const hurry = () => {
        this.#hurried = true;
        again();
      };
      if (!this.#hurried) lost.add(hurry);
    };

    /** What arrived together, shown together. */
    const receive = (frames: [event: string, data: any][]) => {
      let { data } = this.state;
      let changes: Changes[] | undefined = [];
      let error: ServedError | undefined;
      let current = false;
      for (const [event, body] of frames as { [E in keyof Events]: [E, Events[E]] }[keyof Events][]) {
        if (event === "beat") continue;
        if (event === "stale") stale = new ServedError(`The server of ${this.#url} lost its connection to Postgres`);
        else if (event === "ok") stale = undefined;
        else if (event === "value") [data, changes] = [body, undefined];
        else if (event === "changes") {
          // A list is copied once for all of them, its unchanged rows the same objects.
          data = apply(data, body, data !== this.state.data);
          changes?.push(...[body].flat());
        } else if (event === "error") error = new ServedError(`The live query ended${body.code && ` with SQLSTATE ${body.code}`}`, body);
        current = true;
      }
      if (error) return over(error);
      if (!current) return;
      since ||= Date.now();
      // The server is back, so the page's others need not wait their turns.
      if (!this.#answered) for (const hurry of [...lost]) hurry();
      this.#answered = true;
      if (data !== this.state.data || this.state.error !== stale || this.state.status !== (stale ? "connecting" : "live")) this.#set((stale ? { status: "connecting", data, error: stale } : { status: "live", data, error: undefined }) as LiveState<unknown>, changes);
      for (const resolve of waiting.splice(0)) resolve();
      if (this.#waiting.length) this.#reconnect();
    };

    // From the next turn on: a page gone back to hears of it twice in one, and the first may be what made this connection.
    setTimeout(() => onReturn((suspended) => (suspended || Date.now() - heard > MISSED_MS) && over(), abort));

    const { headers, credentials } = reader.options();
    const broke = (cause?: unknown) => over(new ServedError(`The connection to ${this.#url} failed`, { cause }));
    if (/^wss?:/.test(this.#url)) {
      if (headers) return over(new ServedError("A WebSocket cannot send headers: serve the query with sse(), or name the token in the URL", { status: 400 }));
      const socket = new WebSocket(this.#url);
      signal.addEventListener("abort", () => socket.close());
      socket.onmessage = (e) => {
        heard = Date.now();
        const { event, data } = JSON.parse(e.data as string);
        if (!signal.aborted) receive([[event, data]]);
      };
      socket.onclose = (e) => {
        // 1008 is how a server turns away a socket it had to accept first, as it answers a request with 403.
        if (e.code === 1008) over(new ServedError(`${this.#url} was refused${e.reason && `: ${e.reason}`}`, { status: 403 }));
        else e.wasClean ? over() : broke();
      };
    } else
      (async () => {
        const have = this.state.data !== undefined && (await hashOf(this.state.data));
        const response = await fetch(this.#url, {
          headers: { ...(typeof headers === "function" ? await headers() : headers), accept: `text/event-stream${have ? `, ${HAVE}${have}` : ""}` },
          ...(credentials && { credentials }),
          cache: "no-store",
          signal,
        });
        if (!response.ok) return over(new ServedError(`${this.#url} answered ${response.status}`, { status: response.status }));
        if (!response.headers.get("content-type")?.startsWith("text/event-stream")) return over(new ServedError(`${this.#url} serves no live query`, { status: 406 }));
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        for (let rest = "", last = ""; ; ) {
          const { value, done } = await reader.read();
          if (done || signal.aborted) return over();
          heard = Date.now();
          // A large result comes in many pieces, and only the one that ends it is worth looking through the rest for.
          const ends = value.includes("\n\n") || (last === "\n" && value[0] === "\n");
          rest += value;
          last = value.at(-1)!;
          if (!ends) continue;
          const blocks = rest.split("\n\n");
          rest = blocks.pop()!;
          receive(
            blocks.flatMap((block) => {
              const [, event, data] = /^event: (.*)\ndata: ([^\n]*)$/.exec(block) ?? [];
              return event ? [[event, JSON.parse(data!)]] : [];
            }),
          );
        }
      })().catch(broke);
  }
}

/** A page, whose network returning is when to connect again; elsewhere, none of these. */
const page = globalThis as {
  addEventListener?(event: string, f: (e: { persisted?: boolean }) => void, options: { signal: AbortSignal }): void;
  document?: { readonly visibilityState: string; addEventListener(event: string, f: () => void, options: { signal: AbortSignal }): void };
};

/** Hears that the page is back, and whether the browser had suspended it: froze it, or kept it to go back to, dropping its connections and telling it nothing of that. */
function onReturn(f: (suspended: boolean) => void, options: { signal: AbortSignal }): void {
  page.document?.addEventListener("resume", () => f(true), options);
  page.addEventListener?.("pageshow", (e) => e.persisted && f(true), options);
  page.document?.addEventListener("visibilitychange", () => page.document!.visibilityState === "visible" && f(false), options);
}

/** A result after a commit's changes, and the one before as it was, unless `owned`. */
function apply(data: any, changes: Events["changes"], owned: boolean): unknown {
  if (!Array.isArray(changes)) return edited(data, changes, owned);
  return changes.reduce((all, each) => ({ ...all, [each.at]: edited(all[each.at], each, false) }), data);
}

function edited(data: any, changes: Changes, owned: boolean): unknown {
  if ("value" in changes) return changes.value;
  const rows: unknown[] = owned ? data : [...data];
  for (const e of changes.events) {
    const old = e.kind === "added" ? undefined : rows.splice(e.oldIndex, 1)[0];
    if (e.kind !== "removed") rows.splice(e.newIndex, 0, e.kind === "moved" ? old : e.row);
  }
  return rows;
}

/** What names the result held, so that a server whose result is still the same need not send it. */
async function hashOf(data: unknown): Promise<string | undefined> {
  const { crypto } = globalThis as { crypto?: { subtle?: { digest(name: string, data: Uint8Array): Promise<ArrayBuffer> } } };
  const bytes = await crypto?.subtle?.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
  return bytes && hexOf(new Uint8Array(bytes));
}
