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
  /** The result is still the one whose hash the request named (HAVE). */
  ok: {};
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
type Carries<T> = { readonly [sent]?: T };

/** A `Response` that streams a live result, whose type `useLive<typeof GET>` reads. */
export type LiveResponse<T> = Response & Carries<T>;

/** Nothing, from what wrote a live result to a Node response or a WebSocket, whose type `useLive<typeof handler>` reads. */
export type LiveSent<T> = void & Carries<T>;

/** The result a route handler serves, as the browser reads it: `useLive<typeof GET>`'s, and any other type as it is. */
export type Served<T> = T extends (...args: any[]) => infer R ? (Awaited<R> extends Carries<infer V> ? Sent<NonNullable<V>> : never) : T;
