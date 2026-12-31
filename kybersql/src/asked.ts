// The queries an app names to be read live, in each form it may hold them: its own `` sql`…` ``, an ORM's,
// a Standard Query with its input, or several by name. `sse()` and `websocket()` (serve.ts) take them after
// where they are sent, and `generator()` (generator.ts) alone.
import { type AdaptedQuery, adaptedQuery } from "./adapted.ts";
import type { PendingQuery } from "./compat.ts";
import { callerOf, type LiveQuery, type LiveQueryOptions, type LiveTap, origin, tap } from "./live.ts";
import { type PostgresQuery, standardQuery, type StandardTypedV1 } from "./standard.ts";

/** One query of the client's own: `` sql`…` ``. */
export type Own = PendingQuery<any>;
/** One query another library wrote, which names no client: an adapter's (`live()` from `kybersql/drizzle`), or a Standard Query, such as a Reylo `.sql` import, with no input. */
export type Foreign = AdaptedQuery<any> | PostgresQuery;
export type ResultOf<Q> = Q extends PendingQuery<infer T> ? T : Q extends AdaptedQuery<infer T> ? T : Q extends PostgresQuery ? StandardTypedV1.InferOutput<Q> : never;
/** What several queries come to: one object of their results. */
export type ResultsOf<Q> = { [K in keyof Q]: ResultOf<Q[K]> };

/** The client that runs a query which names none: `sql`, or `sql.as(identity)`. */
export interface ServeClient {
  watch(query: any, ...args: any[]): Promise<LiveQuery<any, any>>;
}

/** Opens one query live. */
export type Open = (options: Pick<LiveQueryOptions<unknown>, "signal" | "throttle" | "expiresAt"> & { [tap]: LiveTap }) => Promise<LiveQuery<any, any>>;
/** Each query a call names, `at` its name where there are several. */
export type Queries = readonly [at: string | undefined, open: Open][];

/** How long a first result of several queries waits for them to be of one moment, before it goes as it is: one of them may be slow. */
const LEVEL_MS = 100;

/**
 * Brings one of several queries up to the others, once all have opened. Each first result is of the moment it was
 * made, so the last can show a commit that one before it has not been given yet. From there a commit reaches them together.
 */
export const level = (live: LiveQuery<any, any>): Promise<void> => live.sync({ timeout: LEVEL_MS }).catch(() => {});

const isOwn = (q: unknown): q is Own => q instanceof Promise && typeof (q as Partial<Own>).watch === "function";
/** An `sql`, a function with `watch`: a Standard Query may be one too. */
const isClient = (x: unknown): x is ServeClient => typeof x === "function" && typeof (x as Partial<ServeClient>).watch === "function" && !standardQuery(x);

const NOT_A_QUERY = "What is served is a query, or an object of queries by name";

/** How a query opens: through its own `watch`, or the client's, as its app's `caller` asked. */
function opener(client: ServeClient | undefined, query: unknown, input: unknown[], caller: ReturnType<typeof callerOf>): Open {
  const from = (options: Parameters<Open>[0]) => ({ ...options, [origin]: caller });
  if (client) return (options) => client.watch(query, ...input, from(options)).then(heard);
  if (isOwn(query)) return (options) => query.watch(from(options)).then(heard);
  if (adaptedQuery(query) || standardQuery(query)) throw new TypeError("This query names no client: name the one that runs it before it, as in sse(req, sql, query)");
  throw new TypeError(NOT_A_QUERY);
}

/** A live query that will say what changes: one from another version of kybersql in this process may not know the `tap` it was given, and would give its first result and then nothing. */
function heard(live: LiveQuery<any, any>): LiveQuery<any, any> {
  if ((live as { [tap]?: boolean })[tap]) return live;
  void live.close();
  throw new TypeError("This query's client is from another version of kybersql than what serves it, so its changes would never arrive: install one version (`npm ls kybersql` lists them)");
}

/** The queries a call of `api` names by its arguments, and its options. */
export function asked<O extends object>(api: (...args: never[]) => unknown, args: unknown[]): [Queries, O] {
  const caller = callerOf(api);
  const client = isClient(args[0]) ? (args.shift() as ServeClient) : undefined;
  const query = args.shift();
  const queries: Queries = isOwn(query) || adaptedQuery(query) || standardQuery(query)
    ? [[undefined, opener(client, query, standardQuery(query) ? [args.shift()] : [], caller)]]
    : Object.entries((query ?? {}) as object).map(([name, q]) => [name, opener(client, q, standardQuery(q) ? [undefined] : [], caller)]);
  if (!queries.length) throw new TypeError(NOT_A_QUERY);
  return [queries, (args[0] ?? {}) as O];
}
