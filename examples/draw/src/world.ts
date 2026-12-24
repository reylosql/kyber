/** The canvas's rules, which the server checks every event against and every page draws by. */

/**
 * The canvas is near infinite: a point is in CSS pixels from its centre, which sits at the centre of every page, and
 * each page shows whatever part of it fits. The server takes points up to this far out on each axis.
 */
export const EXTENT = 4000;
/** The pen widths the page offers as dots. A pen can be any whole number of CSS pixels wide from MIN_WIDTH to MAX_WIDTH. */
export const WIDTHS = [3, 8, 16] as const;
export const MIN_WIDTH = 1;
export const MAX_WIDTH = 20;
/** Whether `width` is a pen width, which the server checks every stroke and `width_changed` against, and pages too. */
export function isWidth(width: unknown): width is number {
  return Number.isInteger(width) && (width as number) >= MIN_WIDTH && (width as number) <= MAX_WIDTH;
}
export const COLOR_NAMES = ['ink', 'brown', 'red', 'orange', 'green', 'blue', 'purple'] as const;
export type ColorName = (typeof COLOR_NAMES)[number];
/** How long a stroke stays. The server deletes its events a few seconds after. */
export const LIFETIME_MS = 60_000;
/** Milliseconds between two `drag_moved` points. */
export const MOVE_EVERY_MS = 33;
/** Above this many recent drawing pages, send paths instead of every cursor sample. */
export const CROWDED = 40;
/** Moving visitors whose pens are up can occupy at most this many places on the canvas. */
export const MAX_HOVERING = 64;
/** Longer than a page's longest interval between packets, even when the canvas is crowded. */
export const RECENT_INK_MS = 3500;
/** The server accepts up to this many events per message. */
export const PACKET = 60;
/** Each new stroke pays for its database row and both ends. The rest buys intermediate points. */
export const MAX_POINTS_PER_SECOND = 36_000;
export const STROKE_POINTS = 10;

export type DrawEventType = 'clicked' | 'drag_started' | 'drag_moved' | 'drag_ended' | 'color_changed' | 'width_changed' | 'canvas_cleared';
export type EventData = Record<string, number | string>;

/** The last point of a run is an ordinary event. Earlier points are offsets from the next one.
 * Group x, y and time separately so gzip sees runs of similar steps. */
export function offsets(steps: number[]) {
  const n = steps.length / 3;
  const columns = new Array<number>(steps.length);
  for (let i = 0; i < n; i++) {
    columns[i] = steps[3 * i]!;
    columns[n + i] = steps[3 * i + 1]!;
    columns[2 * n + i] = steps[3 * i + 2]!;
  }
  return columns;
}

/** Recover interleaved positions and times, leaving the offsets intact for replay. */
export function moves(data: EventData, t?: number, via?: number[]) {
  if (!via || t === undefined) return;
  const points = new Array<number>(via.length);
  let x = Number(data.x), y = Number(data.y), ticks = Math.round(t * 10);
  const n = via.length / 3;
  for (let i = n - 1; i >= 0; i--) {
    points[3 * i] = x += via[i]!;
    points[3 * i + 1] = y += via[n + i]!;
    points[3 * i + 2] = (ticks += via[2 * n + i]!) / 10;
  }
  return points;
}
