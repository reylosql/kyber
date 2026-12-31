// `useLive(url)`: the result a server serves at `url` with `sse()` or `websocket()`, kept current.
//
//   const { data: todos } = useLive<typeof GET>("/api/todos");
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { CONNECTING, keyOf, type LiveState, type ServedOptions, stateOf, subscribe } from "./source.ts";
import type { Served } from "./wire.ts";

export { type LiveState, ServedError, type ServedOptions } from "./source.ts";

/**
 * The live query served at `url`, as `{ data, status, error }`: `data` is undefined until its first
 * result, then follows every commit, a new array with its unchanged rows the same objects. Its type is
 * the route handler's, `useLive<typeof GET>(…)`, or the result's own, `useLive<Todo[]>(…)`.
 * Components that read one URL with the same `headers` share one connection. No URL, no connection:
 * `useLive(id && …)`.
 */
export function useLive<T = unknown>(url: string | null | undefined | false | 0 | "", options: ServedOptions = {}): LiveState<Served<T>> {
  const latest = useRef(options);
  useEffect(() => void (latest.current = options));
  const key = url ? keyOf(url, options) : "";
  return useSyncExternalStore(
    useCallback((changed) => (url ? subscribe(url, changed, () => latest.current) : () => {}), [key]),
    () => stateOf(key),
    () => CONNECTING,
  );
}
