import { LIFETIME_MS } from './world.ts';

/** How long each file of the live feed is. A page that joins one gets what it already holds. */
export const FILE_MS = 10_000;
export const MAX_SHEETS = Math.ceil(LIFETIME_MS / FILE_MS) + 1;

/**
 * Cloudflare refused readers past 1,536 per name at one location while a file was being
 * written. Spread steady readers across names. When lots of people arrive, sockets can
 * trail clock requests and pages may already have opened the next file. Give arrivals
 * their own names for those two files instead of adding them to a nearly full one.
 */
export function sharing(subscribers: number, visits: number, previous: number) {
  const ordinary = 200;
  const recent = visits + previous;
  const copies = Math.ceil(Math.max(1, subscribers, recent) / (recent > ordinary ? 800 : 1000));
  const entry = visits > ordinary ? Math.floor((visits - ordinary - 1) / 1200) : undefined;
  return { copies, entry };
}

/** A stroke from the feed, as much of it as was drawn at the turn of a live file. */
export interface Drawn {
  client: string;
  color: string;
  width: number;
  at: number;
  points: number[];
  ended: boolean;
}

/** An initial x and its steps, then an initial y and its steps. */
export type Path = [client: string, color: string, width: number, at: number, steps: number[], ended: boolean];

export function unpack([client, color, width, at, steps, ended]: Path): Drawn {
  const n = steps.length / 2;
  const points = new Array<number>(steps.length);
  let x = 0, y = 0;
  for (let i = 0; i < n; i++) {
    points[2 * i] = x += steps[i]!;
    points[2 * i + 1] = y += steps[n + i]!;
  }
  return { client, color, width, at, points, ended };
}

function pack(d: Drawn, length: number, ended: boolean): Path {
  const n = length / 2;
  const steps = new Array<number>(length);
  let x = 0, y = 0;
  for (let i = 0; i < n; i++) {
    const a = d.points[2 * i]!, b = d.points[2 * i + 1]!;
    steps[i] = a - x;
    steps[n + i] = b - y;
    x = a;
    y = b;
  }
  return [d.client, d.color, d.width, d.at, steps, ended];
}

export interface Sheet {
  key: string;
  ink: Drawn[];
}

/** Clock ranges can repeat on a clear or restart. Only reuse the same finished strokes in the same order. */
export function sheetFor(ink: Drawn[], previous?: Sheet[]): Sheet {
  return previous?.find((s) => s.ink.length === ink.length && s.ink.every((d, i) => d === ink[i]))
    ?? { key: crypto.randomUUID(), ink };
}

/** Only finished strokes go here. Keep each line small enough to read between frames. */
export function older(ink: Drawn[], mark: { key: string } | { now: number; lastId: number }) {
  const lines = [];
  for (let i = 0; i < ink.length; i += 900) {
    const paths = ink.slice(i, i + 900).map((d) => pack(d, d.points.length, true));
    lines.push(JSON.stringify({ ...mark, paths }) + '\n');
  }
  return lines.join('');
}

/** All sheets before the one containing this stroke have faded by this time. */
export function earlierFades(at: number) {
  return Math.floor(at / FILE_MS) * FILE_MS + LIFETIME_MS;
}

/** Group finished lines by the file they started in. During a restart two writers can
 * interleave older lines. Keep those inline: only ordered groups can expire together. */
function sheets(ink: Drawn[], save: (group: Drawn[]) => string) {
  const groups: Drawn[][] = [];
  let file: number | undefined;
  for (const d of ink) {
    const n = Math.floor(d.at / FILE_MS);
    if (file !== n) {
      if ((file !== undefined && n < file) || groups.length === MAX_SHEETS) return;
      groups.push([]);
      file = n;
    }
    groups.at(-1)!.push(d);
  }
  return groups.map(save);
}

/**
 * Capture a file boundary now; do the copying only if someone joins this file. A stroke may
 * gain points before then. Neither those points nor a later lift belongs in the starting picture.
 */
export function snapshot(now: number, lastId: number, drawn: Drawn[]) {
  const then = drawn.map((d) => ({ d, length: d.points.length, ended: d.ended }));
  return (compact: boolean, save?: (ink: Drawn[]) => string) => {
    if (!compact) {
      const strokes = then.map(({ d, length, ended }) => ({ ...d, points: d.points.slice(0, length), ended }));
      return JSON.stringify({ now, lastId, strokes });
    }
    // A new page can start drawing as soon as it has all unfinished strokes. Send recent ink
    // with them, then older paper in pieces small enough to read between animation frames.
    const cut = Math.max(0, then.length - 1200);
    const open: number[] = [];
    const head: typeof then = [];
    const paper: Drawn[] = [];
    for (let i = 0; i < then.length; i++) {
      const s = then[i]!;
      if (i < cut && s.ended) paper.push(s.d);
      else {
        if (i < cut) open.push(i);
        head.push(s);
      }
    }
    const paths = head.map(({ d, length, ended }) => pack(d, length, ended));
    const slots = open.length ? open : undefined;
    // A small picture isn't worth another request. Keep the old format for it.
    const keys = save && paper.length >= 3600 ? sheets(paper, save) : undefined;
    const first = JSON.stringify({ now, lastId, paths, older: paper.length, slots, sheets: keys });
    return first + '\n' + (keys ? '' : older(paper, { now, lastId }));
  };
}

/** Put the open tips back between the strokes they started among, keeping any movement since. */
export function assemble<T>(paper: T[], current: T[], open: Map<T, number>, skipped = 0): T[] {
  if (!open.size) return paper.concat(current);
  const all = new Array<T>(paper.length + open.size);
  let last = -1, pens = 0;
  for (const [stroke, slot] of open) {
    if (!Number.isInteger(slot) || slot <= last || slot >= all.length + skipped) throw new Error('invalid stroke position');
    last = slot;
    // Skipping faded lines shifts this pen left, but never past another open pen.
    all[Math.max(pens++, slot - skipped)] = stroke;
  }
  let n = 0;
  for (let i = 0; i < all.length; i++) if (!(i in all)) all[i] = paper[n++]!;
  return all.concat(current.filter((s) => !open.has(s)));
}

/** A live file or a starting picture. A previous server returns one JSON value without a final newline. */
export async function* lines(response: Response, heard?: () => void) {
  const reader = response.body!.getReader();
  const text = new TextDecoder();
  let rest = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        rest += text.decode();
        if (rest) yield rest;
        return;
      }
      heard?.();
      const parts = (rest + text.decode(value, { stream: true })).split('\n');
      rest = parts.pop()!;
      for (const line of parts) if (line) yield line;
    }
  } finally {
    // The page may already have the rest of this picture, or a clear may have overtaken it.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
