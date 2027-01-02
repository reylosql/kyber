// What `sse()` and `websocket()` send a browser (serve.ts), and what the browser's client reads (source.ts): the
// events, each a name and its JSON. As server-sent events they are the stream's own; over a
// WebSocket each is one message, `{"event": …, "data": …}`.

/** One change to a list, applied in order: each index is into the list as the edits before it left it. */
export type Edit =
  | { kind: "added"; row: unknown; newIndex: number }
  | { kind: "changed"; row: unknown; oldIndex: number; newIndex: number }
  /** A row that is the same and elsewhere. */
  | { kind: "moved"; oldIndex: number; newIndex: number }
  | { kind: "removed"; oldIndex: number };

/** What a commit changed in one query: a list's edits, or a result that is one value, whole. */
export type Changes = ({ events: Edit[] } | { value: unknown }) & {
  /** The transactions it is the first to show, as `pg_current_xact_id()::text` prints them: none where the query reads rows its role cannot all see. */
  txids: string[];
};

export interface Events {
  /** The whole result: the first event, and again where this browser fell too far behind to be sent each change. */
  value: unknown;
  /** The result as this browser holds it follows every commit: the first event, where it is still the one whose hash the request named (HAVE), and what ends a `stale`. */
  ok: {};
  /** The server has lost Postgres, or is reading the result again, so a commit may be missing from it, whatever else is sent, until an `ok`. */
  stale: {};
  /**
   * What a commit changed. Where several queries are served as one object, each it changed, `at` its name there: in
   * one event, since what is shown between two is a result the database never held.
   */
  changes: Changes | (Changes & { at: string })[];
  /** The live query ended, by its SQLSTATE. Its message stays on the server. */
  error: { code: string };
  /** Over a WebSocket, that the connection is up. As server-sent events, that is a comment. */
  beat: {};
}

/**
 * What a browser that connects again puts in `Accept`, before the SHA-256 of the JSON it holds, in hex. A page
 * may send that header to any origin, where the server would have to allow `Last-Event-ID` first.
 */
export const HAVE = "text/event-stream;have=";

/** A value as a browser reads it: what JSON has no form for arrives as the string Postgres's own JSON would hold. */
export type Sent<T> = T extends Date | bigint | Uint8Array
  ? string
  : T extends string | number | boolean | null | undefined
    ? T
    : T extends readonly (infer E)[]
      ? Sent<E>[]
      : T extends object
        ? { [K in keyof T]: Sent<T[K]> }
        : T;

declare const sent: unique symbol;

/** What carries the type of a result a handler serves, for `useLive<typeof handler>` to read. No value has it. */
interface Carries<T> {
  readonly [sent]?: T;
}

/**
 * A `Response` that streams a live result, whose type `useLive<typeof GET>` reads.
 *
 * `type` is `any` so that TypeScript keeps this in a handler's inferred type beside a plain `Response`, such as a 401:
 * it drops each member of a union that is a subtype of another, and what holds an `any` is assignable, but no subtype.
 */
export interface LiveResponse<T> extends Omit<Response, "type">, Carries<T> {
  readonly type: any;
}

/** Nothing, from what wrote a live result to a Node response or a WebSocket, whose type `useLive<typeof handler>` reads. */
export type LiveSent<T> = void & Carries<T>;

/** What a handler's type says it serves, a plain `Response` or nothing beside it left out. */
type CarriedBy<R> = R extends Carries<infer V> ? (typeof sent extends keyof R ? Exclude<V, undefined> : never) : never;

/** In place of a result, where a handler's type carries none, for the compiler to name at its first use. */
export type NothingServed = "This handler's type carries no live result: return what sse() or websocket() returns, and leave its return type to be inferred";

/** The result a route handler serves, as the browser reads it: `useLive<typeof GET>`'s, and any other type as it is. */
export type Served<T> = T extends (...args: any[]) => infer R ? ([CarriedBy<Awaited<R>>] extends [never] ? NothingServed : Sent<CarriedBy<Awaited<R>>>) : T;

/** The same result as its handler reads it, before it is sent, and any other type as it is. */
export type Read<T> = T extends (...args: any[]) => infer R ? CarriedBy<Awaited<R>> : T;

/** What `JSON.stringify` has no form for, a bigint, bytes or a number that is not finite, as Postgres's JSON writes it. `hex` writes the bytes. */
export function asSent(hex: (bytes: ArrayBufferView) => string) {
  return function (this: any, key: string, value: unknown): unknown {
    // The value itself, where `value` is what a `Buffer`'s own toJSON() made of it.
    const own: unknown = this[key];
    if (typeof own === "bigint" || (typeof own === "number" && !Number.isFinite(own))) return String(own);
    return ArrayBuffer.isView(own) ? `\\x${hex(own)}` : value;
  };
}

/** Bytes in hex, where there is no `Buffer`. */
export const hexOf = (b: ArrayBufferView): string => Array.from(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), (n) => n.toString(16).padStart(2, "0")).join("");
