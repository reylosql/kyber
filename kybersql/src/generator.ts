// A query's live result as an async generator: its result now, then its whole result after each change. For
// what holds the connection itself and sends what a generator yields, as a tRPC or an oRPC subscription does:
//
//   todos: t.procedure.subscription(({ signal }) => generator(sql`select id, title from todos order by id`, { signal })),
//
// `sse()` and `websocket()` (serve.ts) write to a connection instead, and send each change alone.
import type { AdaptedQuery } from "./adapted.ts";
import { asked, type Foreign, level, type Own, type ResultOf, type ResultsOf, type ServeClient } from "./asked.ts";
import { type LiveQueryOptions, type LiveTap, tap } from "./live.ts";
import type { PostgresQuery, StandardQueryV1 } from "./standard.ts";

export interface GeneratorOptions extends Pick<LiveQueryOptions<unknown>, "throttle" | "expiresAt"> {
  /**
   * Ends it when aborted, as leaving its loop does. A subscription passes its own: when a browser goes,
   * tRPC over server-sent events and oRPC over a WebSocket leave a generator waiting for its next
   * change, its query live until then.
   */
  signal?: AbortSignal | undefined;
}

type Results<T> = AsyncGenerator<T, void, undefined>;

/** What `generator()` takes: what `sse()` does after where it is served. */
export interface Generate {
  /** One query, which runs as the `sql` that made it: `sql.as(user)` for a user's. */
  <Q extends Own>(query: Q, options?: GeneratorOptions): Results<ResultOf<Q>>;
  /** Several queries, as one object of their results. */
  <Q extends Record<string, Own>>(queries: Q, options?: GeneratorOptions): Results<ResultsOf<Q>>;
  /** A query another library wrote, such as an ORM's, and the client that runs it. */
  <Q extends AdaptedQuery<any>>(sql: ServeClient, query: Q, options?: GeneratorOptions): Results<ResultOf<Q>>;
  /** A Standard Query, such as a Reylo `.sql` import, with the client that runs it and its input. */
  <Q extends PostgresQuery>(sql: ServeClient, query: Q, ...args: [...StandardQueryV1.InferArgs<Q>, options?: GeneratorOptions]): Results<ResultOf<Q>>;
  /** Several, another library's among them. */
  <Q extends Record<string, Own | Foreign>>(sql: ServeClient, queries: Q, options?: GeneratorOptions): Results<ResultsOf<Q>>;
}

/**
 * A query's result now, then its whole result after each change, until its loop is left. A reader
 * slower than the changes is given the result as it is when it next asks, and none of what came
 * between. It throws what ends the live query: the statement's error, or its deadline's.
 */
export const generator = ((...args: unknown[]) => {
  const [queries, options] = asked<GeneratorOptions>(generator, args);
  const left = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, left.signal]) : left.signal;
  let changed = true;
  let failure: { error: unknown } | undefined;
  let wake: (() => void) | undefined;
  const hear: LiveTap = {
    batch({ events }) {
      if (!events.length) return;
      changed = true;
      wake?.();
    },
    ended(error) {
      failure ??= { error };
      wake?.();
    },
  };
  async function* read(): AsyncGenerator<unknown, void, undefined> {
    signal.addEventListener("abort", () => wake?.(), { once: true });
    try {
      const lives = await Promise.all(queries.map(([, open]) => open({ ...options, signal, [tap]: hear })));
      if (lives.length > 1 && !options.throttle) await Promise.all(lives.map(level));
      while (!signal.aborted) {
        if (failure) throw failure.error;
        if (!changed) await new Promise<void>((resolve) => (wake = resolve));
        else {
          changed = false;
          const now = lives.map(({ data }) => (Array.isArray(data) ? [...data] : data));
          yield queries[0]![0] === undefined ? now[0] : Object.fromEntries(queries.map(([at], i) => [at, now[i]]));
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      left.abort();
    }
  }
  const results = read();
  const end = results.return.bind(results);
  // A generator's own return() waits behind a pending next(), which is until the next change.
  results.return = (value) => (left.abort(), end(value));
  return results;
}) as Generate;
