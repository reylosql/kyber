// A query's live result, kept current in a browser over the connection the app's server was handed.
// `sse()` answers a request with server-sent events; `websocket()` sends the same events over a socket.
// What holds the connection itself, as tRPC does, is given `generator()` instead (generator.ts).
//
//   export const GET = (req: Request) => sse(req, sql`select id, title from todos order by id`);
//   app.get("/todos", (req, res) => sse(res, sql`…`));
//   wss.on("connection", (socket) => websocket(socket, sql`…`));
//
// Functions rather than methods of each query, so that an app bundles the one it calls, and an app that
// calls neither bundles nothing: nothing else of kybersql's imports this module.
//
// What is sent is wire.ts's events. Every viewer of one query, as one identity, is sent the same
// bytes from one live query (a `Feed`): a change is decoded and written as JSON once, however many
// browsers show it.
import { createHash } from "node:crypto";
import type { AdaptedQuery } from "./adapted.ts";
import { asked, type Foreign, level, type Open, type Own, type Queries, type ResultOf, type ResultsOf, type ServeClient } from "./asked.ts";
import type { PostgresQuery, StandardQueryV1 } from "./standard.ts";
import { type Changes, type Edit, type Events, HAVE, type LiveResponse, type LiveSent } from "./wire.ts";
import { type Deadline, type LiveBatch, type LiveQuery, type RowEvent, sharedBy, tap, type ValueEvent } from "./live.ts";
import { unref } from "./timers.ts";

/** A `Response` for a `Request`, and nothing where it writes to what it was given. */
type Answer<To, T> = To extends Request ? LiveResponse<T> : LiveSent<T>;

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

/** A server's WebSocket: `ws`'s, Deno's and any other of the standard's shape, Bun's, or Hono's, which holds one of those. */
export interface ServerSocket {
  send(message: string): unknown;
  close(code?: number, reason?: string): unknown;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  /** Bun's `bufferedAmount`. */
  getBufferedAmount?(): number;
  /** Bun's has none, and is found closed when it is next written to. */
  addEventListener?(event: "open" | "close" | "error", listener: () => void): unknown;
  /** The socket Hono's is of. */
  readonly raw?: unknown;
}

export interface ServeOptions {
  /** Sends at most one change per this many milliseconds, each the net of every commit since the last. */
  throttle?: number;
  /** When it ends, as for `watch()`: a JWT's `exp` as it is. */
  expiresAt?: Deadline;
  /** Hears why a live query ended after it began, or why one never started on a `ServerResponse` or a WebSocket. Without it, the process is warned. */
  onError?: (error: unknown) => void;
}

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
  #and: Map<Frame, Frame> | undefined;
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
    return (this.#hash ??= createHash("sha256").update(this.data).digest("hex"));
  }
  /** Two lists of changes as one. */
  and(next: Frame): Frame {
    let both = (this.#and ??= new Map()).get(next);
    if (!both) this.#and.set(next, (both = new Frame(this.event, `${this.data.slice(0, -1)},${next.data.slice(1)}`)));
    return both;
  }
}

const OK = new Frame("ok", "{}");
const STALE = new Frame("stale", "{}");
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
  static #opened = 0;
  readonly #nth = ++Feed.#opened;
  /** Its last `level()`, and how many feeds had opened by then. */
  #level: { with: number; done: Promise<void> } | undefined;
  readonly #live: LiveQuery<unknown>;
  readonly #key: object;
  readonly #seats = new Set<Seat>();
  #value: Frame | undefined;
  /** Whether its result follows every commit now. */
  following: boolean;

  private constructor(live: LiveQuery<unknown>, key: object) {
    this.#live = live;
    this.#key = key;
    this.following = live.status === "live";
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
      [tap]: { batch: (b) => feed && feed.#push(b), published: () => feed && feed.#published(), turned: () => feed && feed.#turned(), ended: (e, quietly) => feed && feed.#end(e, quietly) },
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

  /** Brings the queries of one viewer to one moment, which those that have been together before are at already. */
  static async level(feeds: Feed[]): Promise<void> {
    const newest = Math.max(...feeds.map((f) => f.#nth));
    await Promise.all(
      feeds.map((f) => {
        if (!f.#level || f.#level.with < newest) f.#level = { with: Feed.#opened, done: level(f.#live) };
        return f.#level.done;
      }),
    );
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
    const named = new Map<string, Frame>();
    for (const { viewer, at } of this.#seats) {
      if (at === undefined) viewer.changed(frame);
      else {
        let its = named.get(at);
        if (!its) named.set(at, (its = new Frame("changes", `[{"at":${JSON.stringify(at)},${frame.data.slice(1)}]`)));
        viewer.changing(its);
      }
    }
  }

  #published(): void {
    for (const { viewer } of this.#seats) viewer.published();
  }

  #turned(): void {
    const following = this.#live.status === "live";
    if (following === this.following) return;
    this.following = following;
    for (const { viewer } of this.#seats) viewer.turned();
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

class Viewer {
  readonly #outlet: Outlet;
  readonly #options: ServeOptions;
  #feeds: Joined[] = [];
  #done = false;
  /** Whether what it was sent is no longer what the next change applies to: the whole result goes next. */
  #behind = false;
  #retry: NodeJS.Timeout | undefined;
  /** Its own: a Cloudflare Worker ties a timer to the request that made it, and lets it write to no other's connection. */
  #beating: NodeJS.Timeout | undefined;
  #size = 0;
  /** Whether what it is sent follows every commit, as it was last told. */
  #following = true;
  /** What a publication has changed of its several queries, until each has been heard from. */
  #changes: Frame | undefined;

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
    this.#beating = unref(setInterval(() => this.#send((outlet) => outlet.beat()), BEAT_MS));
    const value = this.#value();
    this.#write(have && have === value.hash ? OK : value);
    this.turned();
  }

  /** One of its queries stopped following every commit, or does again. */
  turned(): void {
    if (this.#done || !this.#feeds.length) return;
    const following = this.#feeds.every(([, feed]) => feed.following);
    if (following === this.#following) return;
    this.#following = following;
    this.#write(following ? OK : STALE);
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

  /** One of its several queries changed. A browser shows each frame as it comes, so whatever else the commit changed goes in the same one. */
  changing(frame: Frame): void {
    if (this.#feeds.length) this.#changes = this.#changes?.and(frame) ?? frame;
  }

  published(): void {
    const changes = this.#changes;
    this.#changes = undefined;
    if (changes) this.changed(changes);
  }

  changed(frame: Frame): void {
    if (this.#done || !this.#feeds.length) return;
    if (this.#behind || this.#outlet.queued() > BEHIND_BYTES + this.#size) {
      this.#behind = true;
      this.#catchUp();
    } else this.#write(frame);
  }

  /** A viewer that fell behind is sent the result as it is once it has read what it was sent, and none of what came between. */
  #catchUp(): void {
    this.#retry ??= unref(setTimeout(() => {
      this.#retry = undefined;
      if (this.#done) return;
      if (this.#outlet.queued() > 0) return this.#catchUp();
      this.#behind = false;
      this.#write(this.#value());
    }, 50));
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
    clearInterval(this.#beating);
    this.#unseat();
  }

  #unseat(): void {
    for (const [seat, feed] of this.#feeds) feed.leave(seat);
  }
}

/** The hash of the result that a browser which connects again still holds, by its `Accept`. */
const held = (accept: string | string[] | null | undefined): string | undefined => String(accept).split(HAVE)[1]?.slice(0, 64);

function errorFrame(error: unknown): Frame {
  const code = (error as { code?: unknown } | null)?.code;
  return new Frame("error", JSON.stringify({ code: typeof code === "string" ? code : "" }));
}

/** Whether a live query was refused for a deadline already past. A login Postgres refuses has the same code, and is no `LiveError`. */
const expired = (e: unknown): boolean => (e as Error | null)?.name === "LiveError" && (e as { code?: string }).code === "28000";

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

/** What `sse()` and `websocket()` take after where the query is served. */
export interface Serve<Tos> {
  /** One query, which runs as the `sql` that made it: `sql.as(user)` for a user's. */
  <To extends Tos, Q extends Own>(to: To, query: Q, options?: ServeOptions): Promise<Answer<To, ResultOf<Q>>>;
  /** Several queries on one connection, as one object of their results. */
  <To extends Tos, Q extends Record<string, Own>>(to: To, queries: Q, options?: ServeOptions): Promise<Answer<To, ResultsOf<Q>>>;
  /** A query another library wrote, such as an ORM's, and the client that runs it. */
  <To extends Tos, Q extends AdaptedQuery<any>>(to: To, sql: ServeClient, query: Q, options?: ServeOptions): Promise<Answer<To, ResultOf<Q>>>;
  /** A Standard Query, such as a Reylo `.sql` import, with the client that runs it and its input. */
  <To extends Tos, Q extends PostgresQuery>(to: To, sql: ServeClient, query: Q, ...args: [...StandardQueryV1.InferArgs<Q>, options?: ServeOptions]): Promise<Answer<To, ResultOf<Q>>>;
  /** Several on one connection, another library's among them. */
  <To extends Tos, Q extends Record<string, Own | Foreign>>(to: To, sql: ServeClient, queries: Q, options?: ServeOptions): Promise<Answer<To, ResultsOf<Q>>>;
}

/**
 * Answers a request with a query's result and every change to it, as server-sent events, until the
 * browser goes: a fetch `Request` by the `Response` this returns, and a Node request through its
 * `ServerResponse`. `useLive(url)` from `kybersql/react`, or `watch(url)` from `kybersql/browser`, reads it.
 */
export const sse = (async (to: Request | NodeResponse, ...args: unknown[]): Promise<Response | void> => {
  const [queries, options] = asked<ServeOptions>(sse, args);
  if (isRequest(to)) return respond(to, queries, options);
  if (!isNode(to)) throw new TypeError("sse() takes a fetch Request or a Node ServerResponse, and websocket() a WebSocket");
  if (to.req?.method === "HEAD") return void to.writeHead(200, SSE), void to.end();
  await begin(nodeViewer(to, options), queries, options, undefined, held(to.req?.headers.accept), (e) => {
    if (!to.headersSent) to.writeHead(expired(e) ? 401 : 500, {});
    to.end();
  });
}) as Serve<Request | NodeResponse>;

/**
 * Sends a query's result and every change to it over a WebSocket the app's server has accepted, until
 * it closes. `useLive("wss://…")` from `kybersql/react`, or `watch("wss://…")` from `kybersql/browser`,
 * reads it. The socket is this query's: nothing the browser sends is read.
 */
export const websocket = (async (to: ServerSocket, ...args: unknown[]): Promise<void> => {
  const [queries, options] = asked<ServeOptions>(websocket, args);
  if (isSocket(to?.raw)) to = to.raw;
  if (!isSocket(to)) throw new TypeError("websocket() takes a WebSocket the server has accepted, and sse() a request");
  await begin(socketViewer(to, options), queries, options, opened(to), undefined, (e) => {
    if (expired(e)) return to.close(1008, "expired");
    if (to.readyState === 1) to.send(errorFrame(e).message);
    to.close(1011);
  });
}) as Serve<ServerSocket>;

/** Opens the queries and sends their result. Nobody is there to throw to: `(req, res) => sse(res, query)` in node:http would end the process. */
async function begin(viewer: Viewer, queries: Queries, options: ServeOptions, ready: Promise<void> | undefined, have: string | undefined, refuse: (error: unknown) => void): Promise<void> {
  try {
    const [feeds] = await Promise.all([join(viewer, queries, options), ready]);
    viewer.start(feeds, have);
  } catch (e) {
    if (viewer.done) return;
    if (!tell(e, options)) warn(e);
    viewer.leave();
    refuse(e);
  }
}

/** Waits for a socket still opening to open, or to close without. */
async function opened(to: ServerSocket): Promise<void> {
  if (to.readyState === 0) await new Promise<void>((settle) => (to.addEventListener?.("open", settle), to.addEventListener?.("close", settle)));
}

/** A viewer's place at each query's feed, or none at any. */
async function join(viewer: Viewer, queries: Queries, options: ServeOptions): Promise<Joined[]> {
  const opened = await Promise.allSettled(
    queries.map(async ([at, open]): Promise<Joined> => {
      const seat = { viewer, at };
      return [seat, await Feed.join(open, options, seat)];
    }),
  );
  const feeds = opened.flatMap((o) => (o.status === "fulfilled" ? [o.value] : []));
  const failed = opened.find((o) => o.status === "rejected");
  if (!failed) {
    // Throttled, each has ticks of its own.
    if (feeds.length > 1 && !options.throttle) await Feed.level(feeds.map(([, feed]) => feed));
    return feeds;
  }
  for (const [seat, feed] of feeds) feed.leave(seat);
  throw failed.reason;
}

async function respond(request: Request, queries: Queries, options: ServeOptions): Promise<Response> {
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
  try {
    viewer.start(await join(viewer, queries, options), held(request.headers.get("accept")));
  } catch (e) {
    // A failure before the first result is the handler's: its framework answers it as any other. Not a session that ran out by Postgres's clock before it did by the app's, which the browser would ask with again and again.
    if (!expired(e)) throw e;
    tell(e, options);
    return new Response(null, { status: 401 });
  }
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
  const viewer: Viewer = new Viewer({ queued: () => to.getBufferedAmount?.() ?? to.bufferedAmount ?? 0, write: (frame) => send(frame.message), beat: () => send(BEAT.message), end: () => void to.close(1000) }, options);
  to.addEventListener?.("close", () => {
    viewer.leave();
    // Still closing: a Cloudflare Worker with a compatibility date before 2026-04-07 answers a close itself, or keeps the request open and all it holds.
    if (to.readyState === 2) to.close();
  });
  // A browser that sends what is no frame: with nobody listening, `ws` would end the process.
  to.addEventListener?.("error", () => viewer.leave());
  return viewer;
}
