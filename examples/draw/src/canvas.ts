/**
 * One canvas every visitor draws on. `server.ts` writes each stroke's events to Postgres, follows them with one
 * live query, and streams each commit to every page; this module turns those events into strokes and paints them,
 * and sends this page's own. Points are in CSS pixels from the canvas's centre, which every page puts at its own
 * centre, so a wide window shows more of the drawing than a phone. A stroke fades out over the last 15 s of its 60. Cursors are presence: the server relays them without writing them.
 */
import { COLOR_NAMES, EXTENT, LIFETIME_MS, MOVE_EVERY_MS, type ColorName, type DrawEventType, type EventData } from './world.ts';

export * from './world.ts';

const FADE_MS = 15_000;
/** A press is a `clicked` until the pointer moves this many screen pixels. */
const DRAG_AFTER_PX = 3;
const CURSOR_EVERY_MS = 50;
const CURSOR_TTL_MS = 4500;
const MAX_LOG = 120;

/** Two stops per pen color, for each theme: a stroke runs from the first to the second. */
export const COLORS: Array<{ name: ColorName; label: string; dark: [string, string]; light: [string, string] }> = [
  { name: 'ink', label: 'Ink', dark: ['#d4d4d8', '#ffffff'], light: ['#18181b', '#52525b'] },
  { name: 'brown', label: 'Brown', dark: ['#a47148', '#d6a679'], light: ['#6b4226', '#8b5a3c'] },
  { name: 'red', label: 'Red', dark: ['#ef4444', '#fca5a5'], light: ['#dc2626', '#f87171'] },
  { name: 'orange', label: 'Orange', dark: ['#f97316', '#fdba74'], light: ['#ea580c', '#fb923c'] },
  { name: 'green', label: 'Green', dark: ['#22c55e', '#86efac'], light: ['#16a34a', '#4ade80'] },
  { name: 'blue', label: 'Blue', dark: ['#0ea5e9', '#7dd3fc'], light: ['#0284c7', '#38bdf8'] },
  { name: 'purple', label: 'Purple', dark: ['#9933ff', '#d8b4fe'], light: ['#6d28d9', '#a855f7'] },
];

export function swatchStops(name: ColorName, dark: boolean): [string, string] {
  const entry = COLORS.find((c) => c.name === name) ?? COLORS[0]!;
  return dark ? entry.dark : entry.light;
}

export interface LogRow {
  id: number;
  type: DrawEventType;
  data: EventData;
  txid?: string;
  rttMs?: number;
}

export interface Status {
  state: 'connecting' | 'live' | 'offline';
  pg?: string;
  kyber?: string;
  subscribers?: number;
}

/** Another visitor's cursor, in the canvas's CSS pixels, `size` across at their pen's width. */
export interface Peer {
  id: string;
  x: number;
  y: number;
  size: number;
  color: ColorName;
  drawing: boolean;
}

interface Point {
  x: number;
  y: number;
}

interface Stroke {
  color: ColorName;
  width: number;
  points: Point[];
  born: number;
}

interface Pen {
  color: ColorName;
  width: number;
  stroke?: Stroke;
}

/** A stored event as the server sends it: `at` is when it was written, on the server's clock. */
interface Row {
  id: number;
  type: DrawEventType;
  data: EventData;
  at: number;
  client: string | null;
}

interface Frame {
  kind: 'status' | 'batch' | 'cursors';
  now?: number;
  pg?: string;
  kyber?: string;
  subscribers?: number;
  txid?: string;
  /** When each visitor in a batch sent it, for their own round trip. */
  sent?: Record<string, number>;
  events?: Row[];
  /** `[id, x, y, color, width, drawing]` */
  cursors?: Array<[string, number, number, ColorName, number, 0 | 1]>;
}

const RECONNECT_MS = 1500;
/** A page sends what it has at most this often, so a busy hand is one request per frame or so, not one per point. */
const SEND_EVERY_MS = 50;

function alphaAt(stroke: Stroke, now: number): number {
  const left = LIFETIME_MS - (now - stroke.born);
  return left >= FADE_MS ? 1 : Math.max(0, left / FADE_MS);
}

/** The pen is a broad nib held at 45°, as a calligrapher holds one: a stroke is thick across it and thin along it. */
const NIB_ANGLE = -Math.PI / 4;
/** The nib is this many times the pen's width across, so 8 sweeps up to 12px. */
const NIB_SCALE = 1.5;

/** Points closer than this to the last one kept are dropped, so a pointer's every sample draws as smoothly as a peer's. */
const MIN_STEP = 5;

/** Rounds off a stroke's corners, keeping its ends: two passes of Chaikin's cutting over points at least `MIN_STEP` apart. */
function smooth(pts: Point[]): Point[] {
  let out: Point[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= MIN_STEP) out.push(p);
  }
  const end = pts[pts.length - 1];
  if (end && out[out.length - 1] !== end) {
    if (out.length > 1) out[out.length - 1] = end;
    else out.push(end);
  }
  for (let pass = 0; pass < 2 && out.length > 2; pass++) {
    const next: Point[] = [out[0]!];
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i]!;
      const b = out[i + 1]!;
      next.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 }, { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
    }
    next.push(out[out.length - 1]!);
    out = next;
  }
  return out;
}

/** Adds a quadrilateral to `path`, always wound the same way, so overlapping ones fill as one shape. */
function quad(path: Path2D, q: number[]) {
  const area = (q[2]! - q[0]!) * (q[5]! - q[1]!) - (q[4]! - q[0]!) * (q[3]! - q[1]!);
  const [x0, y0, x1, y1, x2, y2, x3, y3] = area < 0 ? [q[6]!, q[7]!, q[4]!, q[5]!, q[2]!, q[3]!, q[0]!, q[1]!] : q;
  path.moveTo(x0!, y0!);
  path.lineTo(x1!, y1!);
  path.lineTo(x2!, y2!);
  path.lineTo(x3!, y3!);
  path.closePath();
}

/**
 * A stroke as the nib sweeps it: each step from one point to the next fills the band the nib's edge covers, plus a
 * hairline across the direction of travel, so a stroke along the nib still shows. One fill, so a fading stroke has
 * no seams.
 */
function paintStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, dark: boolean) {
  const [color] = swatchStops(stroke.color, dark);
  const half = (stroke.width * NIB_SCALE) / 2;
  const nx = Math.cos(NIB_ANGLE) * half;
  const ny = Math.sin(NIB_ANGLE) * half;
  const hair = Math.max(0.6, stroke.width * 0.08);
  const path = new Path2D();
  const pts = smooth(stroke.points);
  if (pts.length === 1) {
    // A tap leaves the nib's own mark.
    const p = pts[0]!;
    path.ellipse(p.x, p.y, half, Math.max(hair, half * 0.35), NIB_ANGLE, 0, Math.PI * 2);
  }
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    quad(path, [a.x - nx, a.y - ny, a.x + nx, a.y + ny, b.x + nx, b.y + ny, b.x - nx, b.y - ny]);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > 0) {
      const px = (-(b.y - a.y) / len) * hair;
      const py = ((b.x - a.x) / len) * hair;
      quad(path, [a.x - px, a.y - py, a.x + px, a.y + py, b.x + px, b.y + py, b.x - px, b.y - py]);
    }
  }
  ctx.fillStyle = color;
  ctx.fill(path, 'nonzero');
}

/** Every visitor's strokes, built from their events in order. */
class Scene {
  strokes: Stroke[] = [];
  pens = new Map<string, Pen>();

  apply(client: string, type: string, d: EventData, born: number) {
    if (type === 'canvas_cleared') {
      this.strokes = [];
      for (const pen of this.pens.values()) pen.stroke = undefined;
      return;
    }
    const pen = this.pens.get(client) ?? { color: 'purple', width: 8 };
    this.pens.set(client, pen);
    const x = Number(d.x);
    const y = Number(d.y);
    if ((COLOR_NAMES as readonly string[]).includes(d.color as string)) pen.color = d.color as ColorName;
    if (typeof d.width === 'number') pen.width = d.width;
    if (type === 'clicked' || type === 'drag_started') {
      const stroke: Stroke = { color: pen.color, width: pen.width, points: [{ x, y }], born };
      this.strokes.push(stroke);
      pen.stroke = type === 'drag_started' ? stroke : undefined;
    } else if ((type === 'drag_moved' || type === 'drag_ended') && pen.stroke) {
      const last = pen.stroke.points[pen.stroke.points.length - 1]!;
      if (x !== last.x || y !== last.y) pen.stroke.points.push({ x, y });
      if (type === 'drag_ended') pen.stroke = undefined;
    }
  }

  /** Drops faded strokes, and says whether any is fading, so the page keeps repainting. */
  prune(now: number): boolean {
    this.strokes = this.strokes.filter((s) => now - s.born < LIFETIME_MS);
    return this.strokes.some((s) => now - s.born > LIFETIME_MS - FADE_MS);
  }
}

export interface SharedCanvasOptions {
  /** The server's API, such as `https://draw.kybersql.com/api/demo`. */
  api: string;
  dark?: boolean;
  /** Called after anything `state` reports has changed. */
  onChange?: () => void;
}

/** The shared canvas on one `<canvas>`: its strokes, its connection to the server, and this visitor's pen. */
export class SharedCanvas {
  status: Status = { state: 'connecting' };
  /** Whether the strokes already on the canvas have arrived and been painted. */
  loaded = false;
  log: LogRow[] = [];
  color: ColorName = 'purple';
  width = 8;
  empty = true;

  #canvas: HTMLCanvasElement;
  #opts: SharedCanvasOptions;
  #dark: boolean;
  #scene = new Scene();
  #clientId = `c_${Math.random().toString(36).slice(2, 10)}`;
  #view = { ox: 0, oy: 0 };
  #pen = {
    over: false,
    screen: { x: 0, y: 0 },
    world: { x: 0, y: 0 },
    drawing: null as 'pointer' | 'key' | null,
    dragging: false,
    down: { x: 0, y: 0 },
    downScreen: { x: 0, y: 0 },
    lastPoint: 0,
    lastCursor: 0,
  };
  #peers = new Map<string, { x: number; y: number; color: ColorName; width: number; drawing: boolean; seen: number }>();
  #out = { queue: [] as Array<{ type: string; data: EventData }>, sending: false, last: 0, timer: 0 };
  #frame = 0;
  #events?: EventSource;
  #lastId = 0;
  #closed = false;
  #retry = 0;
  #cleanup: Array<() => void> = [];

  constructor(canvas: HTMLCanvasElement, opts: SharedCanvasOptions) {
    this.#canvas = canvas;
    this.#opts = opts;
    this.#dark = opts.dark ?? false;

    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      canvas.addEventListener(type, fn);
      this.#cleanup.push(() => canvas.removeEventListener(type, fn));
    };
    on('pointerdown', (e) => {
      // the main button alone draws, once the strokes already there have arrived
      if (e.button !== 0 || this.#pen.drawing || !this.loaded) return;
      canvas.setPointerCapture(e.pointerId);
      this.#moveTo(this.#at(e), e.timeStamp);
      this.#begin('pointer');
    });
    // Every sample the pointer reported since the last frame, so this page's own stroke follows the hand exactly.
    on('pointermove', (e) => {
      this.#pen.over = true;
      for (const s of e.getCoalescedEvents?.() ?? [e]) this.#moveTo(this.#at(s), s.timeStamp);
    });
    on('pointerup', (e) => {
      if (this.#pen.drawing !== 'pointer') return;
      this.#moveTo(this.#at(e), e.timeStamp);
      this.#end();
    });
    on('pointercancel', () => {
      if (this.#pen.drawing === 'pointer') this.#end();
    });
    on('pointerenter', () => {
      this.#pen.over = true;
    });
    // The canvas sees no move outside it, so leaving it ends a stroke a key started.
    on('pointerleave', () => {
      this.#pen.over = false;
      if (this.#pen.drawing === 'key') this.#end();
    });

    const resize = new ResizeObserver(() => this.#repaint());
    resize.observe(canvas);
    // A stroke starts fading 45 s in with nothing new to paint, and a cursor goes quiet: check once a second.
    const tick = setInterval(() => {
      this.#repaint();
      const stale = Date.now() - CURSOR_TTL_MS;
      let gone = false;
      for (const [id, p] of this.#peers) if (p.seen < stale) gone = this.#peers.delete(id);
      if (gone) this.#changed();
    }, 1000);
    this.#cleanup.push(() => resize.disconnect(), () => clearInterval(tick), () => cancelAnimationFrame(this.#frame));

    void this.#connect();
  }

  /** Fetches the last 60 s, paints it, then streams every commit after the last event it held. */
  async #connect() {
    try {
      const res = await fetch(`${this.#opts.api}/replay`);
      if (!res.ok) throw new Error(String(res.status));
      const doc = (await res.json()) as { now: number; lastId: number; events: Row[] };
      if (this.#closed) return;
      const offset = Date.now() - doc.now;
      this.#scene = new Scene();
      for (const r of doc.events) this.#scene.apply(r.client ?? 'peer', r.type, r.data, r.at + offset);
      this.#lastId = doc.lastId;
      this.#paint();
      this.loaded = true;
      this.#changed();
    } catch {
      return this.#reconnect();
    }
    this.#stream();
  }

  #stream() {
    if (this.#closed) return;
    const es = new EventSource(`${this.#opts.api}/stream?since=${this.#lastId}`);
    this.#events = es;
    es.onmessage = (msg) => this.#receive(msg.data);
    // The server's own buffer catches a stream up from the last event this page saw, so it reopens from there.
    es.onerror = () => {
      es.close();
      this.status = { state: 'offline' };
      this.#changed();
      this.#reconnect();
    };
  }

  #reconnect() {
    if (this.#closed) return;
    clearTimeout(this.#retry);
    this.#retry = window.setTimeout(() => (this.loaded ? this.#stream() : void this.#connect()), RECONNECT_MS);
  }

  /** Other visitors' cursors. */
  get peers(): Peer[] {
    const v = this.#view;
    return [...this.#peers].map(([id, p]) => ({
      id,
      x: v.ox + p.x,
      y: v.oy + p.y,
      size: p.width,
      color: p.color,
      drawing: p.drawing,
    }));
  }

  setDark(dark: boolean) {
    this.#dark = dark;
    this.#repaint();
  }

  pickColor(next: ColorName) {
    if (this.color === next) return;
    this.color = next;
    this.#emit('color_changed', { color: next });
  }

  pickWidth(next: number) {
    if (this.width === next) return;
    this.width = next;
    this.#emit('width_changed', { width: next });
  }

  /** Starts a stroke at the pointer, for a key held down, if the pointer is over the canvas and nothing is drawing. */
  press() {
    if (this.#pen.over && !this.#pen.drawing && this.loaded) this.#begin('key');
  }

  release() {
    if (this.#pen.drawing === 'key') this.#end();
  }

  destroy() {
    this.#closed = true;
    clearTimeout(this.#retry);
    clearTimeout(this.#out.timer);
    this.#events?.close();
    for (const fn of this.#cleanup) fn();
  }

  #changed() {
    this.#opts.onChange?.();
  }

  #receive(text: string) {
    let f: Frame;
    try {
      f = JSON.parse(text) as Frame;
    } catch {
      return;
    }
    // The server's clock, for how old each row already is.
    const offset = typeof f.now === 'number' ? Date.now() - f.now : 0;
    if (f.kind === 'status') {
      this.status = { state: 'live', pg: f.pg, kyber: f.kyber, subscribers: f.subscribers };
    } else if (f.kind === 'batch' && f.events) {
      const sentAt = f.sent?.[this.#clientId];
      for (const r of f.events) {
        if (r.id <= this.#lastId) continue;
        this.#lastId = r.id;
        const mine = r.client === this.#clientId;
        this.log.push({
          id: r.id,
          type: r.type,
          data: r.data,
          txid: f.txid,
          rttMs: mine && sentAt !== undefined ? Math.max(1, Date.now() - sentAt) : undefined,
        });
        // This page drew its own strokes as it sent them.
        if (!mine) this.#scene.apply(r.client ?? 'peer', r.type, r.data, r.at + offset);
      }
      if (this.log.length > MAX_LOG) this.log = this.log.slice(-MAX_LOG);
      this.#repaint();
    } else if (f.kind === 'cursors' && f.cursors) {
      const seen = Date.now();
      for (const [id, x, y, color, width, drawing] of f.cursors) {
        if (id !== this.#clientId) this.#peers.set(id, { x, y, color, width, drawing: drawing === 1, seen });
      }
    }
    this.#changed();
  }

  #repaint() {
    if (!this.#frame) this.#frame = requestAnimationFrame(() => this.#paint());
  }

  #paint() {
    this.#frame = 0;
    const canvas = this.#canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    this.#view = { ox: rect.width / 2, oy: rect.height / 2 };
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(dpr, 0, 0, dpr, dpr * this.#view.ox, dpr * this.#view.oy);
    const now = Date.now();
    const fading = this.#scene.prune(now);
    for (const s of this.#scene.strokes) {
      ctx.globalAlpha = alphaAt(s, now);
      paintStroke(ctx, s, this.#dark);
    }
    ctx.globalAlpha = 1;
    const empty = this.#scene.strokes.length === 0;
    if (empty !== this.empty) {
      this.empty = empty;
      this.#changed();
    }
    if (fading) this.#frame = requestAnimationFrame(() => this.#paint());
  }

  async #flush() {
    const o = this.#out;
    if (o.sending || o.queue.length === 0 || o.timer) return;
    const wait = o.last + SEND_EVERY_MS - Date.now();
    if (wait > 0) {
      o.timer = window.setTimeout(() => {
        o.timer = 0;
        void this.#flush();
      }, wait);
      return;
    }
    o.sending = true;
    o.last = Date.now();
    const events = o.queue;
    o.queue = [];
    try {
      await fetch(`${this.#opts.api}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events, sentAt: Date.now(), clientId: this.#clientId }),
      });
    } catch {
      // the stream's status says the server is gone
    }
    o.sending = false;
    void this.#flush();
  }

  #send(type: string, data: EventData) {
    this.#out.queue.push({ type, data });
    void this.#flush();
  }

  /** Draws an event of this page's own at once, and sends it. */
  #emit(type: DrawEventType, data: EventData) {
    this.#scene.apply(this.#clientId, type, data, Date.now());
    this.#repaint();
    this.#send(type, data);
    this.#changed();
  }

  #at(e: PointerEvent) {
    const r = this.#canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  #moveTo(screen: { x: number; y: number }, stamp: number) {
    const p = this.#pen;
    const v = this.#view;
    const clamp = (n: number) => Math.round(Math.min(EXTENT, Math.max(-EXTENT, n)));
    p.screen = screen;
    p.world = { x: clamp(screen.x - v.ox), y: clamp(screen.y - v.oy) };
    if (p.drawing && !p.dragging && Math.hypot(screen.x - p.downScreen.x, screen.y - p.downScreen.y) >= DRAG_AFTER_PX) {
      p.dragging = true;
      p.lastPoint = stamp;
      this.#emit('drag_started', { ...p.down, color: this.color, width: this.width });
    } else if (p.dragging && stamp - p.lastPoint >= MOVE_EVERY_MS) {
      p.lastPoint = stamp;
      this.#emit('drag_moved', { ...p.world });
    } else if (p.dragging) {
      // Drawn here at once and sent at the next MOVE_EVERY_MS, so other pages get 30 points a second.
      const own = this.#scene.pens.get(this.#clientId)?.stroke;
      const last = own?.points[own.points.length - 1];
      if (own && (last?.x !== p.world.x || last?.y !== p.world.y)) own.points.push({ ...p.world });
      this.#repaint();
    }
    if (stamp - p.lastCursor >= CURSOR_EVERY_MS) {
      p.lastCursor = stamp;
      this.#send('cursor_moved', { ...p.world });
    }
  }

  #begin(by: 'pointer' | 'key') {
    const p = this.#pen;
    Object.assign(p, { drawing: by, dragging: false, down: { ...p.world }, downScreen: { ...p.screen } });
  }

  /** A press that moved DRAG_AFTER_PX was a drag; one that didn't, a click, drawn as a dot. */
  #end() {
    const p = this.#pen;
    if (!p.drawing) return;
    if (p.dragging) this.#emit('drag_ended', { ...p.world });
    else this.#emit('clicked', { ...p.down, color: this.color, width: this.width });
    Object.assign(p, { drawing: null, dragging: false });
  }
}
