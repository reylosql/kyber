// The browser's end of `sse()` and `websocket()`: a query's result by its URL, kept current. It connects
// again by itself, and everything on a page that reads one URL with the same headers shares one connection.
//
//   import { watch } from "kybersql/browser";
//   const stop = watch("/api/todos", (todos) => render(todos));
import { CONNECTING, type LiveState, type ServedOptions, subscribe } from "./source.ts";
import type { Served } from "./wire.ts";

export { type LiveState, ServedError, type ServedOptions } from "./source.ts";
export type { NothingServed, Served } from "./wire.ts";

/**
 * The result served at `url`, handed to `onValue` now and after every commit that changes it, until
 * the function it returns is called. `onStatus` hears each change of status, and each error.
 */
export function watch<T = unknown>(url: string, onValue: (value: Served<T>) => void, options: ServedOptions & { onStatus?: (state: LiveState<Served<T>>) => void } = {}): () => void {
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
