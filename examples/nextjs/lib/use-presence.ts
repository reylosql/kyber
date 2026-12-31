"use client";

import { useLive } from "kybersql/react";
import { useEffect, useSyncExternalStore } from "react";
import { lookAt } from "./actions";
import type { presence } from "./presence";

// This tab, for as long as the page is loaded.
const tabId = typeof window === "undefined" ? "" : crypto.randomUUID();

// A WebSocket's URL has to be absolute, and the server doesn't know it while it renders the page.
function subscribe() {
  return () => {};
}
function socketUrl() {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/live/presence?tab=${tabId}`;
}

/** Everyone else with the board open. Tells them which job this tab is looking at. */
export function usePresence(openJob: string | null) {
  const url = useSyncExternalStore(subscribe, socketUrl, () => null);
  const { data, status } = useLive<typeof presence>(url);

  // The server makes this tab's row when the socket opens, so compare against that row
  // rather than telling it once: a new socket starts again with no job.
  const mine = data?.find((row) => row.tab_id === tabId);
  const known = mine?.job_id;
  useEffect(() => {
    if (known !== undefined && known !== openJob) lookAt(tabId, openJob).catch(() => {});
  }, [known, openJob]);

  return { others: data?.filter((row) => row.tab_id !== tabId) ?? [], status };
}
