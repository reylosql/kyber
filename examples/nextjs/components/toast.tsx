"use client";

import { useSyncExternalStore } from "react";

let message = "";
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

/** Says what went wrong with a write. */
export function toast(text: string) {
  message = text;
  clearTimeout(timer);
  if (text) timer = setTimeout(() => toast(""), 6000);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function ToastArea() {
  const text = useSyncExternalStore(
    subscribe,
    () => message,
    () => "",
  );
  return (
    <div role="alert" className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center">
      {text && <p className="rounded-md bg-ink px-4 py-2.5 text-desk shadow-lg">{text}</p>}
    </div>
  );
}
