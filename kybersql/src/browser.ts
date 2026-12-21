// The browser's end of `serve()`: a query's result by its URL, kept current. It connects again by
// itself, and everything on a page that reads one URL shares one connection. It imports nothing of
// Node's, and nothing else of kybersql's but types and a constant.
//
//   import { live } from "kybersql/browser";
//   const stop = live("/api/todos", (todos) => render(todos));
import { type Changes, type Events, HASH, type Served } from "./wire.ts";

export type { Served } from "./wire.ts";

/**
 * `live`: `data` follows every commit. `connecting`: no result yet, or the connection was lost and is
 * being made again, with `data` as it last was, and `error` where the server failed. `error`: the
 * server refused with a 4xx, and is not asked again.
 */
export type LiveState<T> =
  | { readonly status: "connecting"; readonly data: T | undefined; readonly error: ServedError | undefined }
  | { readonly status: "live"; readonly data: T; readonly error: undefined }
  | { readonly status: "error"; readonly data: T | undefined; readonly error: ServedError };

export interface ServedOptions {
  /** Sent with every request, and asked for again at each: `() => ({ authorization: … })` sends a renewed token. A WebSocket cannot send any. */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** `include` sends cookies to another origin. */
  credentials?: "include" | "same-origin" | "omit";
}

/** Why a served live query ended, or could not start. Postgres's message stays on the server. */
export class ServedError extends Error {
  override name = "ServedError";
  /** The HTTP status the server answered with. */
  readonly status: number | undefined;
  /** The SQLSTATE the live query ended with. */
  readonly code: string | undefined;
  constructor(message: string, { status, code }: { status?: number; code?: string } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The result served at `url`, handed to `onValue` now and after every commit that changes it, until
 * the function it returns is called. `onStatus` hears each change of status, and each error.
 */
export function live<T = unknown>(url: string, onValue: (value: Served<T>) => void, options: ServedOptions & { onStatus?: (state: LiveState<Served<T>>) => void } = {}): () => void {
  let { data, status, error } = CONNECTING as LiveState<unknown>;
  return subscribe(
    url,
    (state) => {
      if (state.data !== data) onValue((data = state.data) as Served<T>);
      if (state.status !== status || state.error !== error) {
        ({ status, error } = state);
        options.onStatus?.(state as LiveState<Served<T>>);
      }
    },
    () => options,
  );
}

export const CONNECTING: LiveState<any> = { status: "connecting", data: undefined, error: undefined };

/** A connection's changes as they arrive, for what keeps rows of its own: `undefined` where `state.data` is a whole result instead. */
export type Listener = (state: LiveState<unknown>, changes: readonly Changes[] | undefined) => void;

/** The state of a URL now, for something that is subscribed to it. */
export const stateOf = (url: string): LiveState<any> => sources.get(url)?.state ?? CONNECTING;

/** Hears a URL's state whenever it changes, connecting where nothing on the page reads that URL yet. */
export function subscribe(url: string, listener: Listener, options: () => ServedOptions): () => void {
  let source = sources.get(url);
  if (!source) sources.set(url, (source = new Source(url)));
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

/** What the page is reading, by its URL. */
const sources = new Map<string, Source>();

/** The server writes to a quiet connection every 15 seconds: this long without hearing it, the connection is gone. */
const SILENT_MS = 40_000;
const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 10_000;
/** Refusals that ask to be asked again. */
const LATER = [408, 425, 429];

class Source {
  readonly #url: string;
  readonly #subscribers = new Set<Subscriber>();
  state: LiveState<any> = CONNECTING;
  /** Ends the connection there is, and stops the wait for the next. */
  #disconnect: (() => void) | undefined;
  #attempt = 0;

  constructor(url: string) {
    this.#url = url;
  }

  add(subscriber: Subscriber): void {
    this.#subscribers.add(subscriber);
    if (this.state.data !== undefined) subscriber.listener(this.state, undefined);
    // Something new that reads a URL the server refused asks again: whoever is signed in may have changed.
    if (this.state.status === "error") this.#set({ ...this.state, status: "connecting" });
    else if (this.#disconnect) return;
    this.#connect();
  }

  delete(subscriber: Subscriber): void {
    if (!this.#subscribers.delete(subscriber) || this.#subscribers.size) return;
    // What unmounts and mounts again in one turn, as React does in strict mode, keeps its connection.
    setTimeout(() => {
      if (this.#subscribers.size || sources.get(this.#url) !== this) return;
      sources.delete(this.#url);
      this.#disconnect?.();
    });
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
    const abort = new AbortController();
    const { signal } = abort;
    let heard = Date.now();
    let since = 0;
    const silence = setInterval(() => Date.now() - heard > SILENT_MS && over(), 5_000);
    const stop = (this.#disconnect = () => {
      clearInterval(silence);
      abort.abort();
    });

    /** The connection ended: made again after a wait, unless the server refused. */
    const over = (error?: ServedError) => {
      if (signal.aborted) return;
      stop();
      const refused = error?.status !== undefined && error.status < 500 && !LATER.includes(error.status);
      if (refused || error || this.state.status === "live") this.#set({ status: refused ? "error" : "connecting", data: this.state.data, error } as LiveState<unknown>);
      if (refused) return;
      // One that lasted starts the waits again. A server that restarts loses every browser at once, so each waits its own time.
      if (since && Date.now() - since > RETRY_MAX_MS) this.#attempt = 0;
      const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.#attempt++) * (0.5 + Math.random() / 2);
      const again = () => {
        cancel();
        this.#connect();
      };
      const cancel = (this.#disconnect = () => {
        clearTimeout(retry);
        page.removeEventListener?.("online", again);
      });
      const retry = setTimeout(again, wait);
      page.addEventListener?.("online", again);
    };

    /** What arrived together, shown together. */
    const receive = (frames: [event: string, data: any][]) => {
      let { data } = this.state;
      let changes: Changes[] | undefined = [];
      let error: ServedError | undefined;
      let current = false;
      for (const [event, body] of frames as { [E in keyof Events]: [E, Events[E]] }[keyof Events][]) {
        if (event === "beat") continue;
        if (event === "value") [data, changes] = [body, undefined];
        else if (event === "changes") {
          // A list is copied once for all of them, its unchanged rows the same objects.
          data = apply(data, body, data !== this.state.data);
          changes?.push(body);
        } else if (event === "error") error = new ServedError(`The live query ended${body.code && ` with SQLSTATE ${body.code}`}`, body);
        current = true;
      }
      if (error) return over(error);
      if (!current) return;
      since ||= Date.now();
      this.#set({ status: "live", data, error: undefined }, changes);
    };

    const { headers, credentials } = [...this.#subscribers].at(-1)!.options();
    const failed = () => over();
    if (/^wss?:/.test(this.#url)) {
      if (headers) return over(new ServedError("A WebSocket cannot send headers: serve the query over HTTP, or name the token in the URL", { status: 400 }));
      const socket = new WebSocket(this.#url);
      signal.addEventListener("abort", () => socket.close());
      socket.onmessage = (e) => {
        heard = Date.now();
        const { event, data } = JSON.parse(e.data as string);
        if (!signal.aborted) receive([[event, data]]);
      };
      socket.onclose = failed;
    } else
      (async () => {
        const have = this.state.data !== undefined && (await hashOf(this.#url, this.state.data));
        const response = await fetch(this.#url, {
          headers: { ...(typeof headers === "function" ? await headers() : headers), accept: "text/event-stream", ...(have && { "last-event-id": have }) },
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
      })().catch(failed);
  }
}

/** A page, whose network returning is when to connect again; elsewhere, neither. */
const page = globalThis as { addEventListener?(event: string, f: () => void): void; removeEventListener?(event: string, f: () => void): void };

/** A result after a commit's changes, and the one before as it was, unless `owned`. */
function apply(data: any, changes: Changes, owned: boolean): unknown {
  if (changes.at === undefined) return edited(data, changes, owned);
  return { ...data, [changes.at]: edited(data[changes.at], changes, false) };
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

/** What names the result held, so that a server whose result is still the same need not send it: to this page's own server, since another's would have to allow the header. */
async function hashOf(url: string, data: unknown): Promise<string | undefined> {
  const { location, crypto } = globalThis as { location?: { href: string; origin: string }; crypto?: { subtle?: { digest(name: string, data: Uint8Array): Promise<ArrayBuffer> } } };
  if (!crypto?.subtle || !location || new URL(url, location.href).origin !== location.origin) return;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
  return HASH + [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
