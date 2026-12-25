'use client';

import { useSyncExternalStore } from 'react';
import { starCount } from '@/lib/star-count';

let live: string | null = null;
let asked = false;
const listeners = new Set<() => void>();

/** Every count on the page follows one answer, asked for once however many pages are read. */
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!asked) {
    asked = true;
    fetch('/api/stars')
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        live = starCount(body);
        for (const each of listeners) each();
      })
      .catch(() => {});
  }
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Kyber's GitHub stars as `/api/stars` counts them now. Until it answers, and where it doesn't (a
 * local preview has no such route), the count the page was built with.
 */
export function useStars(built: string | null): string | null {
  return useSyncExternalStore(subscribe, () => live, () => null) ?? built;
}

/** `useStars` as an element, for Darjeeling's `stars`, which draws a page once and never passes a new count down. */
export function StarCount({ built }: { built: string | null }) {
  return useStars(built);
}
