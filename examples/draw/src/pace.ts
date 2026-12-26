import { CROWDED, MAX_POINTS_PER_SECOND, RECENT_INK_MS, STROKE_POINTS, type EventData } from './world.ts';

export interface Status {
  now?: number;
  subscribers?: number;
  every?: number;
  active?: number;
  hovering?: string[];
}
export interface Sample {
  type: string;
  data: EventData;
}

/** Keep both ends and choose the bends that minimize the total error at the hand's original sample times. */
function simplify(run: Sample[], count: number): Sample[] {
  if (count >= run.length) return run;
  const n = run.length;
  const cost = new Float64Array(n * n);
  for (let j = 2; j < n; j++) {
    for (let i = 0; i < j - 1; i++) {
      const a = run[i]!.data, b = run[j]!.data;
      const dt = +b.t! - +a.t!;
      for (let k = i + 1; k < j; k++) {
        const p = run[k]!.data;
        const f = dt > 0 ? (+p.t! - +a.t!) / dt : (k - i) / (j - i);
        const dx = +p.x! - (+a.x! + f * (+b.x! - +a.x!));
        const dy = +p.y! - (+a.y! + f * (+b.y! - +a.y!));
        cost[i * n + j] += dx * dx + dy * dy;
      }
    }
  }
  // best[j] ends at j with one fewer point. Work backwards so a pass can reuse the array.
  const best = new Float64Array(n).fill(Infinity);
  const via = new Uint8Array(count * n);
  best[0] = 0;
  for (let k = 1; k < count; k++) {
    for (let j = n - 1; j >= k; j--) {
      best[j] = Infinity;
      for (let i = k - 1; i < j; i++) {
        const next = best[i]! + cost[i * n + j]!;
        if (next < best[j]!) {
          best[j] = next;
          via[k * n + j] = i;
        }
      }
    }
  }
  const kept: Sample[] = [];
  for (let k = count - 1, j = n - 1; k >= 0; j = via[k-- * n + j]!) kept[k] = run[j]!;
  return kept;
}

/** The page still draws all its own samples. Only the copy going to other pages has a budget. */
export function thin(queue: Sample[], hz: number): Sample[] {
  const result: Sample[] = [];
  let run: Sample[] = [];
  const flush = () => {
    if (!run.length) return;
    const dt = +run.at(-1)!.data.t! - +run[0]!.data.t!;
    result.push(...simplify(run, Math.max(2, Math.round(dt * hz / 1000) + 1)));
    run = [];
  };
  let cursor: Sample | undefined;
  for (const e of queue) {
    if (e.type === 'cursor_moved') cursor = e;
    else if (e.type === 'drag_started' || e.type === 'drag_moved' || e.type === 'drag_ended') {
      if (e.type === 'drag_started') flush();
      run.push(e);
      if (e.type === 'drag_ended' || run.length === 64) flush();
    } else {
      flush();
      result.push(e);
    }
  }
  flush();
  if (cursor) result.push(cursor);
  return result;
}

export class Pace {
  every = 16;
  active = 0;
  subscribers = 0;
  visible = true;
  latest = 0;
  origin = 0;
  #trips: number[] = [];
  #starts: number[] = [];
  sent = 0;
  next = 0;
  #first?: number;
  phase: number;

  constructor(phase = Math.random()) {
    this.phase = phase;
  }

  get crowd() {
    return this.active > CROWDED;
  }

  get interval() {
    return this.crowd ? Math.min(1600, Math.max(this.every, Math.ceil(this.active * 0.7 / 50) * 50)) : this.every;
  }

  /** The server's receipt time minus our send time includes the difference between the two clocks. */
  notice(trip: number) {
    this.#trips.push(trip);
    if (this.#trips.length > 6) this.#trips.shift();
  }

  forgetTrips() {
    this.#trips.length = 0;
  }

  status(f: Status, id: string, heard = Date.now()) {
    if (!f.now || f.now < this.latest) return;
    this.latest = f.now;
    this.origin = heard - f.now;
    this.every = f.every ?? this.every;
    this.active = f.active ?? 0;
    this.subscribers = f.subscribers ?? 0;
    this.visible = !this.crowd && (!f.hovering || f.hovering.includes(id));
  }

  /** A busy canvas can wait longer for a pointer, but not for a tap or the beginning of a line. */
  #hover(queue: Sample[]) {
    return this.every >= 100 && !this.crowd && queue.every((e) => e.type === 'cursor_moved');
  }

  /** Spread a cold start over time, even before the first status mentioning the rush returns. */
  wait(now: number, post: boolean, queue?: Sample[]): number {
    const interval = Math.max(post ? 50 : 0, this.interval, queue && this.#hover(queue) ? 200 : 0);
    // Decide when the packet first queues. A late timer doesn't turn this packet into a new arrival.
    // A millisecond at least: a press sends its pointer before its line, and a packet that left between them would hold the line back a whole interval.
    this.#first ??= this.subscribers > 100 && now - this.sent > RECENT_INK_MS
      ? now + Math.max(1, Math.round(this.phase * Math.min(70, this.subscribers / 4))) : 0;
    // Don't move a one-frame deadline. For longer batches, use the shared feed
    // clock to wake pens in groups without waiting a whole extra interval.
    let due = this.sent + interval;
    if (this.active > 0 && interval > 16 && this.sent && !this.#first) {
      // The fastest recent packet spent the least time in queues on its way to the server.
      const origin = this.#trips.length ? -Math.min(...this.#trips) : this.origin;
      // Split the longest batches in two so they don't all fill the same server frame.
      const windows = Math.ceil(interval / 800);
      const at = origin + Math.round(Math.floor(this.phase * windows) * interval / windows);
      due = at + Math.round((due - at) / interval) * interval;
    }
    return Math.max(this.#first, this.next, due) - now;
  }

  packet(queue: Sample[], now: number): Sample[] {
    const first = this.#first;
    this.#first = undefined;
    if (!this.visible && queue.every((e) => e.type === 'cursor_moved')) return [];
    // Give a wave of new writers time to appear in the feed before sending a second packet.
    this.next = first ? now + 100 : 0;
    this.sent = now;
    // Work back from the newest sample, so even a pointer that stops gets its last position.
    if (this.#hover(queue)) return queue.filter((_, i) => (queue.length - i - 1) % 3 === 0);
    if (!this.crowd) return queue;
    // Share the budget across drawing hands. A page making short marks spends
    // more on starts and lifts, so it can afford fewer points between them.
    while (this.#starts.length && this.#starts[0]! <= now - 4000) this.#starts.shift();
    for (const e of queue) if (e.type === 'clicked' || e.type === 'drag_started') this.#starts.push(now);
    const room = MAX_POINTS_PER_SECOND / this.active - STROKE_POINTS * this.#starts.length / 4;
    return thin(queue, Math.min(30, Math.max(4, Math.floor(room))));
  }

  encode(events: Sample[], sentAt: number, clientId: string) {
    const positions = this.crowd
      ? events.map((e) => e.type === 'drag_moved' ? [e.data.x, e.data.y, Math.round((+e.data.t! - sentAt) * 10)] : e)
      : events;
    return JSON.stringify({ events: positions, sentAt, clientId });
  }
}
