/**
 * One canvas every visitor draws on. `server.ts` writes each stroke's events to Postgres, follows them with one
 * live query, and streams each commit to every page; this module turns those events into strokes and paints them,
 * and sends this page's own. Points are in world units, so every page shows the same square, scaled to fit. A
 * stroke fades out over the last 15 s of its 60. Cursors are presence: the server relays them without writing them.
 */
import { COLOR_NAMES, LIFETIME_MS, MOVE_EVERY_MS, WORLD, type ColorName, type DrawEventType, type EventData } from './world.ts';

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
  w: number;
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

interface Frame {
  kind: 'status' | 'replay' | 'batch' | 'cursors';
  now?: number;
  pg?: string;
  kyber?: string;
  subscribers?: number;
  events?: Array<{ row: LogRow & { at: number }; txid?: string; sentAt?: number; clientId?: string }>;
  cursors?: Array<{ id: string; x: number; y: number; color: ColorName; width: number; drawing: boolean }>;
}

/** Velocity-sensitive calligraphy: slower strokes lay down more ink, faster ones taper. */
function calligraphicWidth(base: number, dx: number, dy: number, prevW: number): number {
  const speed = Math.hypot(dx, dy) / MOVE_EVERY_MS;
  const factor = Math.max(0.45, Math.min(1.22, 1.18 - speed * 0.34));
  return prevW * 0.65 + Math.max(1.5, base * factor) * 0.35;
}

function alphaAt(stroke: Stroke, now: number): number {
  const left = LIFETIME_MS - (now - stroke.born);
  return left >= FADE_MS ? 1 : Math.max(0, left / FADE_MS);
}

/** A smooth stroke with a tonal gradient along its path. */
function paintStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, dark: boolean, tail?: { x: number; y: number }) {
  const pts = tail ? [...stroke.points, { ...tail, w: stroke.points[stroke.points.length - 1]!.w }] : stroke.points;
  const [c0, c1] = swatchStops(stroke.color, dark);
  if (pts.length === 1) {
    const p = pts[0]!;
    ctx.fillStyle = c0;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.w / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  let style: string | CanvasGradient = c0;
  if (Math.hypot(last.x - first.x, last.y - first.y) > 4) {
    style = ctx.createLinearGradient(first.x, first.y, last.x, last.y);
    style.addColorStop(0, c0);
    style.addColorStop(1, c1);
  }
  ctx.strokeStyle = style;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1]!;
    const curr = pts[i]!;
    const next = pts[i + 1];
    const mx0 = i === 1 ? prev.x : (pts[i - 2]!.x + prev.x) / 2;
    const my0 = i === 1 ? prev.y : (pts[i - 2]!.y + prev.y) / 2;
    ctx.lineWidth = (prev.w + curr.w) / 2;
    ctx.beginPath();
    ctx.moveTo(mx0, my0);
    ctx.quadraticCurveTo(prev.x, prev.y, next ? (prev.x + curr.x) / 2 : curr.x, next ? (prev.y + curr.y) / 2 : curr.y);
    ctx.stroke();
  }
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
      const stroke: Stroke = { color: pen.color, width: pen.width, points: [{ x, y, w: pen.width }], born };
      this.strokes.push(stroke);
      pen.stroke = type === 'drag_started' ? stroke : undefined;
    } else if ((type === 'drag_moved' || type === 'drag_ended') && pen.stroke) {
      const last = pen.stroke.points[pen.stroke.points.length - 1]!;
      if (x !== last.x || y !== last.y) {
        pen.stroke.points.push({ x, y, w: calligraphicWidth(pen.stroke.width, x - last.x, y - last.y, last.w) });
      }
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
  /** Painted around the square where the canvas element is wider or taller than it. */
  margin?: (dark: boolean) => string;
  /** Called after anything `state` reports has changed. */
  onChange?: () => void;
}

/** The shared canvas on one `<canvas>`: its strokes, its connection to the server, and this visitor's pen. */
export class SharedCanvas {
  status: Status = { state: 'connecting' };
  log: LogRow[] = [];
  color: ColorName = 'purple';
  width = 8;
  empty = true;

  #canvas: HTMLCanvasElement;
  #opts: SharedCanvasOptions;
  #dark: boolean;
  #scene = new Scene();
  #clientId = `c_${Math.random().toString(36).slice(2, 10)}`;
  #view = { scale: 1, ox: 0, oy: 0 };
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
  #out = { queue: [] as Array<{ type: string; data: EventData }>, sending: false };
  #frame = 0;
  #events: EventSource;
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
      if (e.button !== 0 || this.#pen.drawing) return; // the main button alone draws
      canvas.setPointerCapture(e.pointerId);
      this.#moveTo(this.#at(e), e.timeStamp);
      this.#begin('pointer');
    });
    on('pointermove', (e) => {
      this.#pen.over = true;
      this.#moveTo(this.#at(e), e.timeStamp);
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

    this.#events = new EventSource(`${opts.api}/stream`);
    this.#events.onmessage = (msg) => this.#receive(msg.data);
    this.#events.onerror = () => {
      this.status = { state: 'offline' };
      this.#changed();
    };
  }

  /** Other visitors' cursors. */
  get peers(): Peer[] {
    const v = this.#view;
    return [...this.#peers].map(([id, p]) => ({
      id,
      x: v.ox + p.x * v.scale,
      y: v.oy + p.y * v.scale,
      size: p.width * v.scale,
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
    if (this.#pen.over && !this.#pen.drawing) this.#begin('key');
  }

  release() {
    if (this.#pen.drawing === 'key') this.#end();
  }

  destroy() {
    this.#events.close();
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
    } else if (f.kind === 'replay' && f.events) {
      this.#scene = new Scene();
      for (const e of f.events) this.#scene.apply(e.clientId ?? 'peer', e.row.type, e.row.data, e.row.at + offset);
      this.#repaint();
    } else if (f.kind === 'batch' && f.events) {
      for (const e of f.events) {
        const mine = e.clientId === this.#clientId;
        this.log.push({
          id: e.row.id,
          type: e.row.type,
          data: e.row.data,
          txid: e.txid,
          rttMs: mine && typeof e.sentAt === 'number' ? Math.max(1, Date.now() - e.sentAt) : undefined,
        });
        // This page drew its own strokes as it sent them.
        if (!mine) this.#scene.apply(e.clientId ?? 'peer', e.row.type, e.row.data, e.row.at + offset);
      }
      if (this.log.length > MAX_LOG) this.log = this.log.slice(-MAX_LOG);
      this.#repaint();
    } else if (f.kind === 'cursors' && f.cursors) {
      const seen = Date.now();
      for (const c of f.cursors) if (c.id !== this.#clientId) this.#peers.set(c.id, { ...c, seen });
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
    const scale = Math.min(rect.width, rect.height) / WORLD;
    this.#view = { scale, ox: (rect.width - WORLD * scale) / 2, oy: (rect.height - WORLD * scale) / 2 };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    const margin = this.#opts.margin?.(this.#dark);
    if (margin) {
      ctx.fillStyle = margin;
      ctx.fillRect(0, 0, rect.width, rect.height);
      ctx.clearRect(this.#view.ox, this.#view.oy, WORLD * scale, WORLD * scale);
    }
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * this.#view.ox, dpr * this.#view.oy);
    const now = Date.now();
    const fading = this.#scene.prune(now);
    const own = this.#scene.pens.get(this.#clientId)?.stroke;
    for (const s of this.#scene.strokes) {
      ctx.globalAlpha = alphaAt(s, now);
      paintStroke(ctx, s, this.#dark, s === own && this.#pen.dragging ? this.#pen.world : undefined);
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
    if (o.sending || o.queue.length === 0) return;
    o.sending = true;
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
    const clamp = (n: number) => Math.round(Math.min(WORLD, Math.max(0, n)));
    p.screen = screen;
    p.world = { x: clamp((screen.x - v.ox) / v.scale), y: clamp((screen.y - v.oy) / v.scale) };
    if (p.drawing && !p.dragging && Math.hypot(screen.x - p.downScreen.x, screen.y - p.downScreen.y) >= DRAG_AFTER_PX) {
      p.dragging = true;
      p.lastPoint = stamp;
      this.#emit('drag_started', { ...p.down, color: this.color, width: this.width });
    } else if (p.dragging && stamp - p.lastPoint >= MOVE_EVERY_MS) {
      p.lastPoint = stamp;
      this.#emit('drag_moved', { ...p.world });
    } else if (p.dragging) {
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
