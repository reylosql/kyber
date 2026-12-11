/** The canvas's rules, which the server checks every event against and every page draws by. */

/** The canvas is a square in world units: every point is inside it, and every page scales it to fit. */
export const WORLD = 1000;
export const WIDTHS = [3, 8, 16] as const;
export const COLOR_NAMES = ['ink', 'brown', 'red', 'orange', 'green', 'blue', 'purple'] as const;
export type ColorName = (typeof COLOR_NAMES)[number];
/** How long a stroke stays. The server deletes its events a few seconds after. */
export const LIFETIME_MS = 60_000;
/** Milliseconds between two `drag_moved` points. Every page computes a point's width from this, not from when it arrived. */
export const MOVE_EVERY_MS = 33;

export type DrawEventType = 'clicked' | 'drag_started' | 'drag_moved' | 'drag_ended' | 'color_changed' | 'width_changed' | 'canvas_cleared';
export type EventData = Record<string, number | string>;
