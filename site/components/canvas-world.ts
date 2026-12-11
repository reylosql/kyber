/** The shared canvas's rules, which `server/demo.ts` checks every event against and the pages draw by. */

/** The canvas in world units: every event's point is inside it, and every page scales it to fit. */
export const WORLD = { w: 1000, h: 625 } as const;
export const WIDTHS = [3, 8, 16] as const;
export const COLOR_NAMES = ['ink', 'brown', 'red', 'orange', 'green', 'blue', 'purple'] as const;
/** How long a stroke stays; the server deletes its events a few seconds after. */
export const LIFETIME_MS = 60_000;
