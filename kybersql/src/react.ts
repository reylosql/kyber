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
   * A component takes the first it is given and no other, as `useState()` does, and shows it only for the `url` and
   * `headers` it came with. One with a new `key` starts over.
   */
  initialData?: Given<Read<T> | Served<T>> | undefined;
}

/** A type `T` is not inferred from: what is passed in may hold a `Date`, where `data` has its string. */
type Given<T> = [T][T extends any ? 0 : never];

/**
 * The live query served at `url`, as `{ data, status, error }`: `data` is `initialData`, or undefined, until
 * its first result, then follows every commit, a new array with its unchanged rows the same objects. Its type is
 * the route handler's, `useLive<typeof GET>(…)`, or the result's own, `useLive<Todo[]>(…)`.
 * Components that read one URL with the same `headers` share one connection. No URL, no connection:
 * `useLive(id && …)`.
 */
export function useLive<T = unknown>(url: string | null | undefined | false | 0 | "", options: LiveOptions<T> = {}): LiveState<Served<T>> {
  const latest = useRef(options);
  useEffect(() => void (latest.current = options));
  const key = url ? keyOf(url, options) : "";
  const initial = useRef<{ key: string; data?: Served<T> }>(undefined);
  // As the browser will be sent it: a `Date` is a string there.
  if (key && !initial.current && options.initialData !== undefined) initial.current = { key, data: JSON.parse(JSON.stringify(options.initialData, asSent(hexOf))) };
  const state = useSyncExternalStore(
    useCallback((changed) => (url ? subscribe(url, changed, () => latest.current) : () => {}), [key]),
    () => stateOf(key),
    () => CONNECTING,
  );
  const shown = initial.current;
  if (!key || shown?.key !== key) return state;
  if (state.data === undefined) return { ...state, data: shown.data } as LiveState<Served<T>>;
  // Out of date from here on, for this URL read again later as well.
  initial.current = { key: "" };
  return state;
}
