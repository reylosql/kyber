// `kyberCollectionOptions()`: a TanStack DB collection of the rows a server serves with `sse()` or
// `websocket()`, current after every commit. It loads nothing of TanStack DB's: these are the options
// its `createCollection` takes.
//
//   const todos = createCollection(kyberCollectionOptions<typeof GET>({ url: "/api/todos", getKey: (t) => t.id }));
import type { CollectionConfig, DeleteMutationFnParams, InsertMutationFnParams, UpdateMutationFnParams } from "@tanstack/db";
import { confirm, keyOf, ServedError, type ServedOptions, subscribe } from "./source.ts";
import type { Served } from "./wire.ts";

export { ServedError, type ServedOptions } from "./source.ts";

/** A row of the list a route handler serves, as the browser reads it, or of the list itself: `typeof GET` or `Todo[]`. */
export type ServedRow<T> = Served<T> extends readonly (infer R extends object)[] ? R : { "A collection reads a route that serves one list of rows": Served<T> };

/** What a mutation handler resolves with: the transaction that wrote, as `pg_current_xact_id()::text` prints it, or several. */
export type Written = { txid?: string | readonly string[] } | void;

export interface KyberCollectionConfig<R extends object, K extends string | number> extends ServedOptions, Omit<CollectionConfig<R, K>, "sync" | "syncMode" | "schema" | "utils" | "onInsert" | "onUpdate" | "onDelete"> {
  /** Where the list is served. */
  url: string;
  /**
   * Each writes through the app's own server. The optimistic rows stay until the collection holds what
   * was written, which a `txid` in the answer tells without another request.
   */
  onInsert?: (params: InsertMutationFnParams<R, K>) => Promise<Written>;
  onUpdate?: (params: UpdateMutationFnParams<R, K>) => Promise<Written>;
  onDelete?: (params: DeleteMutationFnParams<R, K>) => Promise<Written>;
}

export type KyberCollectionUtils = {
  /** Resolves once the collection holds what a transaction wrote, for a write made outside the handlers. */
  awaitTxId(txid: string, timeout?: number): Promise<boolean>;
};

/** A change arrives within milliseconds of its commit. After this long, the transaction changed nothing the query shows, and the server is asked. */
const ASK_MS = 250;
/** The same where changes name no transaction: the write's own has most likely come already, and is not known for it. */
const ASK_UNNAMED_MS = 50;
/** A timer that runs this late says that the page was busy, and that what arrived meanwhile is still to be read. */
const LATE_MS = 50;
const TIMEOUT_MS = 5_000;
/** Transactions remembered for a handler that answers after their rows have arrived. */
const SEEN = 1024;

interface Waiter {
  readonly txid: string | undefined;
  ask(): void;
  settle(error?: Error): void;
}

export function kyberCollectionOptions<T, K extends string | number = string | number>(config: KyberCollectionConfig<ServedRow<T>, K>): CollectionConfig<ServedRow<T>, K, never, KyberCollectionUtils> & { utils: KyberCollectionUtils; schema?: never } {
  type R = ServedRow<T>;
  const { url, headers, credentials, onInsert, onUpdate, onDelete, ...rest } = config;
  const options: ServedOptions = { ...(headers && { headers }), ...(credentials && { credentials }) };
  const seen = new Set<string>();
  const waiters = new Set<Waiter>();
  /** Whether the collection holds rows from this run of its sync, so that what is in `seen` is in them. */
  let loaded = false;
  /** Whether changes come that name no transaction, as all of a query's do under row-level security. */
  let unnamed = false;
  /** The connection it is kept current by. */
  let connection = "";
  /** Why the collection is not kept current any more. */
  let ended: Error | undefined;

  /**
   * Resolves once the rows follow a transaction: when a change names it, or once the server, asked again, has answered.
   * With no `timeout` it lasts as long as the connection is down: whatever ends the collection ends it too.
   */
  const arrived = (txid: string | undefined, timeout?: number): Promise<boolean> =>
    new Promise((resolve, reject) => {
      if (loaded && txid !== undefined && seen.has(txid)) return resolve(true);
      if (ended) return reject(ended);
      const waiter: Waiter = {
        txid,
        ask() {
          clearTimeout(ask);
          void confirm(connection)?.then(() => waiter.settle());
        },
        settle(error) {
          clearTimeout(ask);
          clearTimeout(late);
          waiters.delete(waiter);
          error ? reject(error) : resolve(true);
        },
      };
      waiters.add(waiter);
      let ask: ReturnType<typeof setTimeout> | undefined;
      /** The time to hear of it counts once there is a result, on a page free to read what follows. */
      const wait = () => {
        const ms = unnamed ? ASK_UNNAMED_MS : ASK_MS;
        const due = Date.now() + ms;
        ask = setTimeout(() => (!loaded || Date.now() - due > LATE_MS ? wait() : waiter.ask()), ms);
      };
      txid === undefined ? (ask = setTimeout(waiter.ask)) : wait();
      const late = timeout === undefined ? undefined : setTimeout(() => waiter.settle(new ServedError(`What was written had not arrived after ${timeout} ms`)), timeout);
    });

  const handler = <P>(write: ((params: P) => Promise<Written>) | undefined) =>
    write &&
    (async (params: P) => {
      const { txid } = (await write(params)) ?? {};
      // It is written: neither a lost connection nor a wait that fails may take it back on screen.
      await Promise.allSettled((txid === undefined ? [undefined] : [txid].flat()).map((id) => arrived(id as string | undefined)));
    });

  return {
    ...(rest as Omit<CollectionConfig<R, K>, "sync">),
    ...(onInsert && { onInsert: handler(onInsert) as never }),
    ...(onUpdate && { onUpdate: handler(onUpdate) as never }),
    ...(onDelete && { onDelete: handler(onDelete) as never }),
    utils: { awaitTxId: (txid, timeout = TIMEOUT_MS) => arrived(txid, timeout) },
    sync: {
      rowUpdateMode: "full",
      sync({ begin, write, commit, markReady, fail, reportError, reportHealthy }) {
        let held: Map<K, R> | undefined;
        /** The failure TanStack DB was last told of, until it is told that all is well. */
        let failing: Error | undefined;
        let stop: (() => void) | undefined;
        loaded = false;
        ended = undefined;
        const over = (error: Error) => {
          ended = error;
          stop?.();
          for (const waiter of [...waiters]) waiter.settle(error);
        };

        /** Makes the collection hold `rows`, writing what differs. Rows a change left alone are the objects they were. */
        const show = (rows: readonly R[]) => {
          const now = new Map<K, R>();
          const writes: Parameters<typeof write>[0][] = [];
          for (const row of rows) {
            const key = config.getKey(row);
            if (now.has(key)) throw new ServedError(`Two rows served at ${url} have the key ${key}`);
            now.set(key, row);
            const before = held?.get(key);
            if (before === undefined) writes.push({ type: "insert", value: row });
            else if (before !== row && JSON.stringify(before) !== JSON.stringify(row)) writes.push({ type: "update", value: row });
          }
          for (const key of held?.keys() ?? []) if (!now.has(key)) writes.push({ type: "delete", key });
          const first = !held;
          held = now;
          if (!first && !writes.length) return;
          first ? begin({ snapshot: true }) : begin();
          for (const w of writes) write(w);
          commit();
          if (first) markReady();
        };

        connection = keyOf(url, options);
        stop = subscribe(
          url,
          ({ status, data, error }, changes) => {
            if (ended) return;
            if (status === "error") return over(error), fail(error);
            if (status === "connecting") {
              if (error && held && error !== failing) reportError((failing = error));
              // A server that may be behind Postgres still sends each change it hears of.
              if (!held || !changes) return;
            }
            try {
              if (!Array.isArray(data)) throw new ServedError(`${url} serves no list of rows`);
              show(data);
            } catch (e) {
              return over(e as Error), fail(e);
            }
            loaded = true;
            for (const { txids } of changes ?? []) {
              if (!txids.length) unnamed = true;
              for (const txid of txids) {
                seen.add(txid);
                if (seen.size > SEEN) seen.delete(seen.values().next().value!);
              }
            }
            // Accepted is enough: TanStack DB shows it as the write that waits for it settles, so waiting to see it would wait on itself.
            for (const waiter of [...waiters]) {
              if (waiter.txid === undefined) continue;
              if (seen.has(waiter.txid)) waiter.settle();
              else if (changes?.some(({ txids }) => !txids.length)) waiter.ask();
            }
            if (failing && status === "live") (failing = undefined), reportHealthy();
          },
          () => options,
        );
        // Something else on the page may have read the URL already, so that its first result was heard before this returned.
        if (ended) stop();
        return () => over(new ServedError("The collection was cleaned up"));
      },
    },
  };
}
