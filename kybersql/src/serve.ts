// `serve(to, query)`: a query's live result, kept current in a browser over the connection the app's
// server was handed. A fetch `Request` is answered with server-sent events, and so is a Node
// `ServerResponse`; a WebSocket is sent the same frames as messages.
//
//   export const GET = (req: Request) => serve(req, sql`select id, title from todos order by id`);
//   app.get("/todos", (req, res) => serve(res, sql`…`));
//   wss.on("connection", (ws) => serve(ws, sql`…`));
//
// A function rather than a method of each query, so that an app that serves none does not bundle it:
// nothing else of kybersql's imports this module.
//
// What is sent is wire.ts's events. Every viewer of one query, as one identity, is sent the same
// bytes from one live query (a `Feed`): a change is decoded and written as JSON once, however many
// browsers show it.
import { createHash } from "node:crypto";
import { type AdaptedQuery, adaptedQuery } from "./adapted.ts";
import type { PendingQuery } from "./compat.ts";
import { type PostgresQuery, type StandardQueryV1, standardQuery, type StandardTypedV1 } from "./standard.ts";
import { type Changes, type Edit, type Events, HASH, type LiveResponse } from "./wire.ts";
import { type Deadline, type LiveBatch, type LiveQuery, type LiveTap, type RowEvent, sharedBy, tap, type ValueEvent } from "./live.ts";

/** What `serve()` returns: a `Response` for a `Request`, and nothing where it writes to what it was given. */
export type Answer<To, T> = To extends Request ? LiveResponse<T> : void;

/** What a server hands an app for one browser. */
export type ServeTo = Request | NodeResponse | ServerSocket;

/** Node's `ServerResponse`, by what serving uses of it. */
export interface NodeResponse {
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: Uint8Array): boolean;
  end(): unknown;
  on(event: "close", listener: () => void): unknown;
  readonly headersSent: boolean;
  readonly writableLength: number;
  readonly req?: { readonly method?: string | undefined; readonly headers: Record<string, string | string[] | undefined> };
}

/** An open WebSocket: the standard's, `ws`'s, Bun's or Deno's. */
export interface ServerSocket {
  send(message: string): unknown;
  close(code?: number, reason?: string): unknown;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  addEventListener?(event: "open" | "close", listener: () => void): unknown;
}

export interface ServeOptions {
  /** Sends at most one change per this many milliseconds, each the net of every commit since the last. */
  throttle?: number;
  /** When it ends, as for `watch()`: a JWT's `exp` as it is. */
  expiresAt?: Deadline;
  /** Hears why a live query ended after it began, or why one never started on a `ServerResponse` or a WebSocket. Without it, the process is warned. */
  onError?: (error: unknown) => void;
}

/** One query of the client's own: `` sql`…` ``. */
type Own = PendingQuery<any>;
/** One query another library wrote, which names no client: an adapter's (`live()` from `kybersql/drizzle`), or a Standard Query, such as a Reylo `.sql` import, with no input. */
type Foreign = AdaptedQuery<any> | PostgresQuery;
type ResultOf<Q> = Q extends PendingQuery<infer T> ? T : Q extends AdaptedQuery<infer T> ? T : Q extends PostgresQuery ? StandardTypedV1.InferOutput<Q> : never;

/** The client that runs a query which names none: `sql`, or `sql.as(identity)`. */
export interface ServeClient {
  watch(query: any, ...args: any[]): Promise<LiveQuery<any, any>>;
}

/** Opens one query live. */
type Open = (options: { throttle?: number; expiresAt?: Deadline; signal?: AbortSignal; [tap]: LiveTap }) => Promise<LiveQuery<any, any>>;

/** How often a quiet connection is written to, so that no proxy between takes it for dead. */
const BEAT_MS = 15_000;
/** What a viewer may leave unread beyond one whole result, before it is sent the next whole result instead of each change. */
const BEHIND_BYTES = 1024 * 1024;

const SSE = { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" };
const encoder = new TextEncoder();

/** One frame, its bytes made once for every viewer it goes to. */
class Frame {
  readonly event: keyof Events;
  readonly data: string;
  #sse: Uint8Array | undefined;
  #message: string | undefined;
  #hash: string | undefined;
  constructor(event: keyof Events, data: string) {
    this.event = event;
    this.data = data;
  }
  get sse(): Uint8Array {
    return (this.#sse ??= encoder.encode(`event: ${this.event}\ndata: ${this.data}\n\n`));
  }
  get message(): string {
    return (this.#message ??= `{"event":"${this.event}","data":${this.data}}`);
  }
  /** What a browser that holds this result names it by, when it connects again. */
  get hash(): string {
    return (this.#hash ??= HASH + createHash("sha256").update(this.data).digest("hex"));
  }
}

const OK = new Frame("ok", "{}");
const BEAT = new Frame("beat", "{}");
/** A comment, which a reader of server-sent events skips. */
const SSE_BEAT = encoder.encode(":\n\n");

// ---------------------------------------------------------------------------------------------
// One live query and everyone it is sent to.

/** One query of one viewer's: two of them may be the same query, by two names. */
interface Seat {
  readonly viewer: Viewer;
  /** What the viewer calls the query, where it is served several. */
  readonly at: string | undefined;
}

class Feed {
  static readonly #of = new WeakMap<object, Feed>();
  readonly #live: LiveQuery<unknown>;
  readonly #key: object;
  readonly #seats = new Set<Seat>();
  #value: Frame | undefined;
  #tagged: { frame: Frame; by: Map<string, Frame> } | undefined;

  private constructor(live: LiveQuery<unknown>, key: object) {
    this.#live = live;
    this.#key = key;
  }

  /**
   * The feed of the query `open` opens. A viewer that finds one already open leaves its own handle,
   * having waited as every handle does until the shared result held each commit made before it came.
   */
  static async join(open: Open, options: ServeOptions, seat: Seat): Promise<Feed> {
    let feed: Feed | undefined;
    const live = (await open({
      ...(options.throttle === undefined ? {} : { throttle: options.throttle }),
      ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
      [tap]: { batch: (b) => feed && feed.#push(b), ended: (e, quietly) => feed && feed.#end(e, quietly) },
    })) as LiveQuery<unknown>;
    const key = sharedBy(live).subscription;
    const shared = Feed.#of.get(key);
    if (shared) void live.close();
    else Feed.#of.set(key, (feed = new Feed(live, key)));
    const joined = shared ?? feed!;
    joined.#seats.add(seat);
    // A handle that has just opened is still to be handed what came meanwhile, which this viewer's own handle had.
    if (shared) await sharedBy(shared.#live).opening;
    return joined;
  }

  /** The whole result now. */
  get value(): Frame {
    return (this.#value ??= new Frame("value", stringify(this.#live.data)));
  }

  leave(seat: Seat): void {
    if (!this.#seats.delete(seat) || this.#seats.size) return;
    this.#forget();
    void this.#live.close();
  }

  #forget(): void {
    if (Feed.#of.get(this.#key) === this) Feed.#of.delete(this.#key);
  }

  #push(batch: LiveBatch<unknown>): void {
    if (!batch.events.length) return;
    this.#value = undefined;
    const frame = new Frame("changes", stringify(changesOf(batch)));
    for (const { viewer, at } of this.#seats) viewer.changed(at === undefined ? frame : this.#at(frame, at));
  }

  /** A frame that names which of a viewer's queries it is of. */
  #at(frame: Frame, at: string): Frame {
    if (this.#tagged?.frame !== frame) this.#tagged = { frame, by: new Map() };
    let tagged = this.#tagged.by.get(at);
    if (!tagged) this.#tagged.by.set(at, (tagged = new Frame(frame.event, `{"at":${JSON.stringify(at)},${frame.data.slice(1)}`)));
    return tagged;
  }

  #end(error: unknown, quietly: boolean): void {
    this.#forget();
    const seats = [...this.#seats];
    this.#seats.clear();
    const heard = seats.map(({ viewer }) => viewer.ended(error, quietly));
    if (!quietly && heard.includes(false)) warn(error);
  }
}

function changesOf({ events, txids }: { events: readonly (RowEvent<unknown> | ValueEvent<unknown>)[]; txids: string[] }): Changes {
  if ("value" in events[0]!) return { value: events[0].value, txids };
  const edits = (events as RowEvent<unknown>[]).map((e): Edit => {
    if (e.kind === "removed") return { kind: "removed", oldIndex: e.oldIndex };
    if (e.kind === "added") return { kind: "added", newIndex: e.newIndex, row: e.row };
    // A row that only moved is the object it was.
    if (e.row === e.previous) return { kind: "moved", oldIndex: e.oldIndex, newIndex: e.newIndex };
    return { kind: "changed", oldIndex: e.oldIndex, newIndex: e.newIndex, row: e.row };
  });
  return { events: edits, txids };
}

/** JSON for the browser: as `JSON.stringify` writes it but for what JSON has no form for, which is written as Postgres's JSON writes it. */
function stringify(value: unknown): string {
  return JSON.stringify(needsWire(value) ? wire(value) : value) ?? "null";
}

/** Whether a value holds a bigint, bytes or a number that is not finite. */
function needsWire(v: unknown): boolean {
  if (typeof v === "bigint") return true;
  if (typeof v === "number") return !Number.isFinite(v);
  if (typeof v !== "object" || v === null) return false;
  if (ArrayBuffer.isView(v)) return true;
  if (Array.isArray(v)) {
    for (const e of v) if (needsWire(e)) return true;
    return false;
  }
  for (const k in v) if (needsWire((v as Record<string, unknown>)[k])) return true;
  return false;
}

function wire(v: unknown): unknown {
  if (typeof v === "bigint") return String(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
  if (typeof v !== "object" || v === null) return v;
  if (ArrayBuffer.isView(v)) return `\\x${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("hex")}`;
  if (Array.isArray(v)) return v.map(wire);
  if (typeof (v as { toJSON?: unknown }).toJSON === "function") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wire(x)]));
}

// ---------------------------------------------------------------------------------------------
// One browser.

/** A connection to one browser, whichever kind it is. */
interface Outlet {
  /** Bytes written and not yet taken by the network. */
  queued(): number;
  write(frame: Frame): void;
  beat(): void;
  end(): void;
}

type Joined = [seat: Seat, feed: Feed];

/** Every viewer, for the one timer that writes to each quiet connection. */
const viewers = new Set<Viewer>();
let beating: NodeJS.Timeout | undefined;

class Viewer {
  readonly #outlet: Outlet;
  readonly #options: ServeOptions;
  #feeds: Joined[] = [];
  #done = false;
  /** Whether what it was sent is no longer what the next change applies to: the whole result goes next. */
  #stale = false;
  #retry: NodeJS.Timeout | undefined;
  #size = 0;

  constructor(outlet: Outlet, options: ServeOptions) {
    this.#outlet = outlet;
    this.#options = options;
  }

  get done(): boolean {
    return this.#done;
  }

  start(feeds: Joined[], have?: string | null): void {
    this.#feeds = feeds;
    // It left while its queries opened.
    if (this.#done) return this.#unseat();
    viewers.add(this);
    beating ??= setInterval(() => {
      for (const v of viewers) v.#send((outlet) => outlet.beat());
    }, BEAT_MS).unref();
    const value = this.#value();
    this.#write(have && have === value.hash ? OK : value);
  }

  #write(frame: Frame): void {
    this.#send((outlet) => outlet.write(frame));
  }

  /** What a connection that has gone throws is its own end, and no other viewer's. */
  #send(what: (outlet: Outlet) => void): void {
    try {
      what(this.#outlet);
    } catch {
      this.leave();
    }
  }

  #value(): Frame {
    const [{ at }, feed] = this.#feeds[0]!;
    const value = at === undefined ? feed.value : new Frame("value", `{${this.#feeds.map(([{ at }, feed]) => `${JSON.stringify(at)}:${feed.value.data}`).join(",")}}`);
    this.#size = value.data.length;
    return value;
  }

  changed(frame: Frame): void {
    if (this.#done || !this.#feeds.length) return;
    if (this.#stale || this.#outlet.queued() > BEHIND_BYTES + this.#size) {
      this.#stale = true;
      this.#catchUp();
    } else this.#write(frame);
  }

  /** A viewer that fell behind is sent the result as it is once it has read what it was sent, and none of what came between. */
  #catchUp(): void {
    this.#retry ??= setTimeout(() => {
      this.#retry = undefined;
      if (this.#done) return;
      if (this.#outlet.queued() > 0) return this.#catchUp();
      this.#stale = false;
      this.#write(this.#value());
    }, 50).unref();
  }

  /** One of its queries ended, and it with that. Whether its app hears why. */
  ended(error: unknown, quietly: boolean): boolean {
    if (this.#done) return true;
    // Not for the app's own end(): the browser asks again, of whichever process answers next.
    if (!quietly) this.#write(errorFrame(error));
    this.leave();
    this.#send((outlet) => outlet.end());
    return quietly || tell(error, this.#options);
  }

  leave(): void {
    if (this.#done) return;
    this.#done = true;
    clearTimeout(this.#retry);
    viewers.delete(this);
    if (!viewers.size) beating = void clearInterval(beating);
    this.#unseat();
  }

  #unseat(): void {
    for (const [seat, feed] of this.#feeds) feed.leave(seat);
  }
}

function errorFrame(error: unknown): Frame {
  const code = (error as { code?: unknown } | null)?.code;
  return new Frame("error", JSON.stringify({ code: typeof code === "string" ? code : "" }));
}

/** Tells `onError`, where there is one, apart from whatever is on the stack. */
function tell(error: unknown, { onError }: ServeOptions): boolean {
  if (onError) queueMicrotask(() => onError(error));
  return !!onError;
}

function warn(error: unknown): void {
  process.emitWarning(`A served live query ended: ${error instanceof Error ? error.message : String(error)}`, "KyberWarning");
}

// ---------------------------------------------------------------------------------------------
// The three things a server hands an app.

const isRequest = (t: unknown): t is Request => typeof (t as Request | null)?.headers?.get === "function" && typeof (t as Request).url === "string";
const isNode = (t: unknown): t is NodeResponse => typeof (t as NodeResponse | null)?.writeHead === "function";
const isSocket = (t: unknown): t is ServerSocket => typeof (t as ServerSocket | null)?.send === "function" && typeof (t as ServerSocket).close === "function";

const isOwn = (q: unknown): q is Own => q instanceof Promise && typeof (q as Partial<Own>).watch === "function";
/** An `sql`, a function with `watch`: a Standard Query may be one too. */
const isClient = (x: unknown): x is ServeClient => typeof x === "function" && typeof (x as Partial<ServeClient>).watch === "function" && !standardQuery(x);

/** How a query opens: through its own `watch`, or the client's. */
function opener(client: ServeClient | undefined, query: unknown, input: unknown[]): Open {
  if (client) return (options) => client.watch(query, ...input, options);
  if (isOwn(query)) return (options) => query.watch(options);
  if (adaptedQuery(query) || standardQuery(query)) throw new TypeError("This query names no client: serve(req, sql, query) runs it through sql");
  throw new TypeError("serve() takes a query, or an object of queries by name");
}

/**
 * Serves a query's result to a browser, and every change to it, over the connection the app's server
 * was handed: a fetch `Request`, answered by the `Response` this returns, a Node `ServerResponse`, or a
 * WebSocket. It ends when the browser goes. `useLive(url)` from `kybersql/react`, or `live(url)` from
 * `kybersql/browser`, reads it. It runs as the `sql` that made the query: `sql.as(user)` for a user's.
 */
export function serve<To extends ServeTo, Q extends Own>(to: To, query: Q, options?: ServeOptions): Promise<Answer<To, ResultOf<Q>>>;
/** Several queries on one connection, as one object of their results. */
export function serve<To extends ServeTo, Q extends Record<string, Own>>(to: To, queries: Q, options?: ServeOptions): Promise<Answer<To, { [K in keyof Q]: ResultOf<Q[K]> }>>;
/** A query another library wrote, such as an ORM's, and the client that runs it. */
export function serve<To extends ServeTo, Q extends AdaptedQuery<any>>(to: To, sql: ServeClient, query: Q, options?: ServeOptions): Promise<Answer<To, ResultOf<Q>>>;
/** A Standard Query, such as a Reylo `.sql` import, with the client that runs it and its input. */
export function serve<To extends ServeTo, Q extends PostgresQuery>(to: To, sql: ServeClient, query: Q, ...args: [...StandardQueryV1.InferArgs<Q>, options?: ServeOptions]): Promise<Answer<To, ResultOf<Q>>>;
/** Several on one connection, another library's among them. */
export function serve<To extends ServeTo, Q extends Record<string, Own | Foreign>>(to: To, sql: ServeClient, queries: Q, options?: ServeOptions): Promise<Answer<To, { [K in keyof Q]: ResultOf<Q[K]> }>>;
export async function serve(to: unknown, ...args: unknown[]): Promise<Response | void> {
  const client = isClient(args[0]) ? (args.shift() as ServeClient) : undefined;
  const query = args.shift();
  const queries: [string | undefined, Open][] = isOwn(query) || adaptedQuery(query) || standardQuery(query)
    ? [[undefined, opener(client, query, standardQuery(query) ? [args.shift()] : [])]]
    : Object.entries((query ?? {}) as object).map(([name, q]) => [name, opener(client, q, standardQuery(q) ? [undefined] : [])]);
  if (!queries.length) throw new TypeError("serve() takes a query, or an object of queries by name");
  const options = (args[0] ?? {}) as ServeOptions;
  if (isRequest(to)) return respond(to, queries, options);
  if (!isNode(to) && !isSocket(to)) throw new TypeError("serve() takes what the server handed the app: a Request, a Node ServerResponse or a WebSocket");
  const viewer = isNode(to) ? nodeViewer(to, options) : socketViewer(to, options);
  // Neither has a caller to throw to: `(req, res) => serve(res, query)` in node:http would end the process.
  try {
    if (isNode(to) && to.req?.method === "HEAD") return void to.writeHead(200, SSE), void to.end();
    const [feeds] = await Promise.all([join(viewer, queries, options), !isNode(to) && opened(to)]);
    const have = isNode(to) ? to.req?.headers["last-event-id"] : undefined;
    viewer.start(feeds, typeof have === "string" ? have : undefined);
  } catch (e) {
    if (viewer.done) return;
    if (!tell(e, options)) warn(e);
    viewer.leave();
    if (isNode(to)) {
      if (!to.headersSent) to.writeHead(500, {});
      to.end();
    } else {
      if (to.readyState === 1) to.send(errorFrame(e).message);
      to.close(1011);
    }
  }
}

/** Waits for a socket still opening to open, or to close without. */
async function opened(to: ServerSocket): Promise<void> {
  if (to.readyState === 0) await new Promise<void>((settle) => (to.addEventListener?.("open", settle), to.addEventListener?.("close", settle)));
}

/** A viewer's place at each query's feed, or none at any. */
async function join(viewer: Viewer, queries: readonly [string | undefined, Open][], options: ServeOptions): Promise<Joined[]> {
  const opened = await Promise.allSettled(
    queries.map(async ([at, open]): Promise<Joined> => {
      const seat = { viewer, at };
      return [seat, await Feed.join(open, options, seat)];
    }),
  );
  const feeds = opened.flatMap((o) => (o.status === "fulfilled" ? [o.value] : []));
  const failed = opened.find((o) => o.status === "rejected");
  if (!failed) return feeds;
  for (const [seat, feed] of feeds) feed.leave(seat);
  throw failed.reason;
}

async function respond(request: Request, queries: readonly [string | undefined, Open][], options: ServeOptions): Promise<Response> {
  // It has no body, and a framework that answers it with its GET handler never reads one.
  if (request.method === "HEAD") return new Response(null, { headers: SSE });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const viewer = new Viewer(
    {
      queued: () => 1 - (controller.desiredSize ?? 1),
      write: (frame) => controller.enqueue(frame.sse),
      beat: () => controller.enqueue(SSE_BEAT),
      end: () => controller.close(),
    },
    options,
  );
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c), cancel: () => viewer.leave() }, { highWaterMark: 1, size: (chunk) => chunk.byteLength });
  const abort = () => {
    viewer.leave();
    try {
      controller.close();
    } catch {} // The runtime cancelled the body already.
  };
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });
  // A failure before the first result is the handler's: its framework answers it as any other.
  viewer.start(await join(viewer, queries, options), request.headers.get("last-event-id"));
  return new Response(body, { headers: SSE });
}

function nodeViewer(to: NodeResponse, options: ServeOptions): Viewer {
  const viewer = new Viewer(
    {
      queued: () => to.writableLength,
      write(frame) {
        if (!to.headersSent) to.writeHead(200, SSE);
        to.write(frame.sse);
      },
      beat: () => void to.write(SSE_BEAT),
      end: () => void to.end(),
    },
    options,
  );
  to.on("close", () => viewer.leave());
  return viewer;
}

function socketViewer(to: ServerSocket, options: ServeOptions): Viewer {
  const send = (message: string) => {
    // One that says nothing when it closes is found closed here.
    if (to.readyState === 1) to.send(message);
    else viewer.leave();
  };
  const viewer: Viewer = new Viewer({ queued: () => to.bufferedAmount ?? 0, write: (frame) => send(frame.message), beat: () => send(BEAT.message), end: () => void to.close(1000) }, options);
  to.addEventListener?.("close", () => viewer.leave());
  return viewer;
}
