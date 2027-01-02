// `useLive(url)`: the result a server serves at `url` with `sse()` or `websocket()`, kept current.
//
//   const { data: todos } = useLive<typeof GET>("/api/todos");
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { CONNECTING, keyOf, type LiveState, type ServedOptions, stateOf, subscribe } from "./source.ts";
import { asSent, hexOf, type Read, type Served } from "./wire.ts";

export { type LiveState, ServedError, type ServedOptions } from "./source.ts";

export interface LiveOptions<T> extends ServedOptions {
  /**
   * The result as the page's server read it, such as a server component's rows, shown until the first one arrives.
   * It belongs to the `url` and `headers` it first came with, and is never shown for others.
   */
  initialData?: Read<T> | Served<T> | undefined;
}

/**
 * The live query served at `url`, as `{ data, status, error }`: `data` is undefined until its first
 * result, then follows every commit, a new array with its unchanged rows the same objects. Its type is
 * the route handler's, `useLive<typeof GET>(…)`, or the result's own, `useLive<Todo[]>(…)`.
 * Components that read one URL with the same `headers` share one connection. No URL, no connection:
 * `useLive(id && …)`.
 */
export function useLive<T = unknown>(url: string | null | undefined | false | 0 | "", options: LiveOptions<T> = {}): LiveState<Served<T>> {
  const latest = useRef(options);
  useEffect(() => void (latest.current = options));
  const key = url ? keyOf(url, options) : "";
  const { initialData } = options;
  const initial = useRef<{ key: string; given: unknown; data?: Served<T> }>({ key, given: initialData });
  if (initial.current.given !== initialData) initial.current = { key, given: initialData };
  const state = useSyncExternalStore(
    useCallback((changed) => (url ? subscribe(url, changed, () => latest.current) : () => {}), [key]),
    () => stateOf(key),
    () => CONNECTING,
  );
  // Once a result has come, what the page began with is out of date, for the same URL read again later as well.
  if (state.data !== undefined) initial.current.key = "";
  if (initialData === undefined || !key || initial.current.key !== key) return state;
  // As the browser will be sent it: a `Date` is a string there.
  return { ...state, data: (initial.current.data ??= JSON.parse(JSON.stringify(initialData, asSent(hexOf)))) } as LiveState<Served<T>>;
}
