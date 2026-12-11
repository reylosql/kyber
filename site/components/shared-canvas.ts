import { useEffect, useRef, useState } from 'react';
import { COLOR_NAMES, LIFETIME_MS, WORLD } from './canvas-world.ts';

export { WIDTHS, WORLD } from './canvas-world.ts';

/**
 * One canvas every visitor draws on, shown by the homepage hero and by /draw. `server/demo.ts` writes each
 * stroke's events to Postgres, follows them with one live query, and streams them to every page; this module
 * turns those events into strokes and paints them. Points are in world units, so the hero's small canvas and
 * /draw's full window show the same drawing, each scaled to fit. A stroke fades out over the last 15 s of its
 * 60 s, as the server deletes its rows. Cursors are presence: the server relays them without writing them.
 */

const FADE_MS = 15_000;
/** Milliseconds between two "drag_moved" points. Every page computes a point's width from this, not from when it arrived. */
export const MOVE_EVERY_MS = 33;
/** A press is a "clicked" until the pointer moves this many screen pixels. */
const DRAG_AFTER_PX = 3;
const CURSOR_EVERY_MS = 50;
const CURSOR_TTL_MS = 4500;
const MAX_LOG = 120;

export type ColorName = (typeof COLOR_NAMES)[number];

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

export type DrawEventType = 'clicked' | 'drag_started' | 'drag_moved' | 'drag_ended' | 'color_changed' | 'width_changed';
export type EventData = Record<string, number | string>;

export interface LogRow {
  id: number;
  type: DrawEventType;
  data: EventData;
  txid?: string;
  rttMs?: number;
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

/** Velocity-sensitive calligraphy: slower strokes lay down more ink, faster ones taper. */
function calligraphicWidth(base: number, dx: number, dy: number, prevW: number): number {
  const speed = Math.hypot(dx, dy) / MOVE_EVERY_MS;
  const factor = Math.max(0.45, Math.min(1.22, 1.18 - speed * 0.34));
  const target = Math.max(1.5, base * factor);
  return prevW * 0.65 + target * 0.35;
}

function alphaAt(stroke: Stroke, now: number): number {
  const left = LIFETIME_MS - (now - stroke.born);
  return left >= FADE_MS ? 1 : Math.max(0, left / FADE_MS);
}

/** A smooth stroke with a tonal gradient along its path. */
function paintStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, dark: boolean, tail?: { x: number; y: number }) {
  const pts = tail ? [...stroke.points, { ...tail, w: stroke.points[stroke.points.length - 1]!.w }] : stroke.points;
  if (pts.length === 0) return;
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
    const grad = ctx.createLinearGradient(first.x, first.y, last.x, last.y);
    grad.addColorStop(0, c0);
    grad.addColorStop(1, c1);
    style = grad;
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
    const mx1 = next ? (prev.x + curr.x) / 2 : curr.x;
    const my1 = next ? (prev.y + curr.y) / 2 : curr.y;
    ctx.lineWidth = (prev.w + curr.w) / 2;
    ctx.beginPath();
    ctx.moveTo(mx0, my0);
    ctx.quadraticCurveTo(prev.x, prev.y, mx1, my1);
    ctx.stroke();
  }
}

/** Every visitor's strokes, built from their events in order. */
class Scene {
  strokes: Stroke[] = [];
  pens = new Map<string, Pen>();

  apply(client: string, type: string, d: EventData, born: number) {
    const pen = this.pens.get(client) ?? { color: 'purple', width: 8 };
    this.pens.set(client, pen);
    const x = Number(d.x);
    const y = Number(d.y);
    if (typeof d.color === 'string' && COLORS.some((c) => c.name === d.color)) pen.color = d.color as ColorName;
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

  /** Drops faded strokes; says whether any stroke is fading, so the page keeps repainting. */
  prune(now: number): boolean {
    this.strokes = this.strokes.filter((s) => now - s.born < LIFETIME_MS);
    return this.strokes.some((s) => now - s.born > LIFETIME_MS - FADE_MS);
  }
}

export interface DemoStatus {
  state: 'connecting' | 'live' | 'offline';
  pg?: string;
  kyber?: string;
  subscribers?: number;
}

export interface PeerCursor {
  id: string;
  x: number;
  y: number;
  color: ColorName;
  width: number;
  drawing: boolean;
}

interface Frame {
  kind: 'status' | 'replay' | 'batch' | 'cursors';
  now?: number;
  pg?: string;
  kyber?: string;
  subscribers?: number;
  events?: Array<{ row: LogRow & { at: number }; txid?: string; sentAt?: number; clientId?: string }>;
  cursors?: Array<PeerCursor & { at: number }>;
}

/**
 * The shared canvas on `canvasRef`: its strokes, its connection to `server/demo.ts` at `api`, and this visitor's pen.
 * Spread `pointer` onto the canvas; `press` and `release` draw from wherever the pointer is, for a key held down.
 */
export function useSharedCanvas({ api, canvasRef, dark }: { api: string; canvasRef: React.RefObject<HTMLCanvasElement | null>; dark: boolean }) {
  const scene = useRef(new Scene());
  const clientId = useRef(`c_${Math.random().toString(36).slice(2, 10)}`);
  const view = useRef({ scale: 1, ox: 0, oy: 0 });
  const darkRef = useRef(dark);
  const pen = useRef({
    color: 'purple' as ColorName,
    width: 8,
    over: false,
    screen: { x: 0, y: 0 },
    world: { x: 0, y: 0 },
    drawing: null as 'pointer' | 'key' | null,
    dragging: false,
    down: { x: 0, y: 0 },
    downScreen: { x: 0, y: 0 },
    lastPoint: 0,
    lastCursor: 0,
  });
  const out = useRef({ queue: [] as Array<{ type: string; data: EventData }>, sending: false });
  const frame = useRef(0);
  const [status, setStatus] = useState<DemoStatus>({ state: 'connecting' });
  const [color, setColor] = useState<ColorName>('purple');
  const [width, setWidth] = useState(8);
  const [log, setLog] = useState<LogRow[]>([]);
  const [peers, setPeers] = useState<Array<PeerCursor & { seen: number }>>([]);
  const [hasStrokes, setHasStrokes] = useState(false);

  const paint = () => {
    frame.current = 0;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const scale = Math.min(rect.width / WORLD.w, rect.height / WORLD.h);
    view.current = { scale, ox: (rect.width - WORLD.w * scale) / 2, oy: (rect.height - WORLD.h * scale) / 2 };
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * view.current.ox, dpr * view.current.oy);
    const now = Date.now();
    const fading = scene.current.prune(now);
    const own = scene.current.pens.get(clientId.current)?.stroke;
    for (const s of scene.current.strokes) {
      ctx.globalAlpha = alphaAt(s, now);
      paintStroke(ctx, s, darkRef.current, s === own && pen.current.dragging ? pen.current.world : undefined);
    }
    ctx.globalAlpha = 1;
    setHasStrokes(scene.current.strokes.length > 0);
    if (fading) frame.current = requestAnimationFrame(paint);
  };
  const repaint = () => {
    if (!frame.current) frame.current = requestAnimationFrame(paint);
  };

  useEffect(() => {
    darkRef.current = dark;
    repaint();
  }, [dark]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(repaint);
    ro.observe(canvas);
    // A stroke starts fading 45 s in, with nothing new to paint: check once a second.
    const tick = window.setInterval(() => {
      repaint();
      setPeers((list) => {
        const now = Date.now();
        const kept = list.filter((p) => now - p.seen < CURSOR_TTL_MS);
        return kept.length === list.length ? list : kept;
      });
    }, 1000);
    return () => {
      ro.disconnect();
      window.clearInterval(tick);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, []);

  useEffect(() => {
    const es = new EventSource(`${api}/stream`);
    es.onmessage = (msg) => {
      let f: Frame;
      try {
        f = JSON.parse(msg.data) as Frame;
      } catch {
        return;
      }
      // The server's clock, for how old each row already is.
      const offset = typeof f.now === 'number' ? Date.now() - f.now : 0;
      if (f.kind === 'status') {
        setStatus({ state: 'live', pg: f.pg, kyber: f.kyber, subscribers: f.subscribers });
      } else if (f.kind === 'replay' && f.events) {
        scene.current = new Scene();
        for (const e of f.events) scene.current.apply(e.clientId ?? 'peer', e.row.type, e.row.data, e.row.at + offset);
        repaint();
      } else if (f.kind === 'batch' && f.events) {
        const rows: LogRow[] = [];
        for (const e of f.events) {
          const mine = e.clientId === clientId.current;
          rows.push({
            id: e.row.id,
            type: e.row.type,
            data: e.row.data,
            txid: e.txid,
            rttMs: mine && typeof e.sentAt === 'number' ? Math.max(1, Date.now() - e.sentAt) : undefined,
          });
          // This page drew its own strokes as it sent them.
          if (!mine) scene.current.apply(e.clientId ?? 'peer', e.row.type, e.row.data, e.row.at + offset);
        }
        setLog((prev) => [...prev, ...rows].slice(-MAX_LOG));
        repaint();
      } else if (f.kind === 'cursors' && f.cursors) {
        const now = Date.now();
        setPeers((list) => {
          const next = new Map(list.map((p) => [p.id, p]));
          for (const c of f.cursors!) if (c.id !== clientId.current) next.set(c.id, { ...c, seen: now });
          return [...next.values()];
        });
      }
    };
    es.onerror = () => setStatus({ state: 'offline' });
    return () => es.close();
  }, [api]);

  const flush = async () => {
    const o = out.current;
    if (o.sending || o.queue.length === 0) return;
    o.sending = true;
    const events = o.queue;
    o.queue = [];
    try {
      await fetch(`${api}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events, sentAt: Date.now(), clientId: clientId.current }),
      });
    } catch {
      // the stream's status says the server is gone
    }
    o.sending = false;
    void flush();
  };
  const send = (type: string, data: EventData) => {
    out.current.queue.push({ type, data });
    void flush();
  };
  /** Draws an event of this page's own at once, and sends it. */
  const emit = (type: DrawEventType, data: EventData) => {
    scene.current.apply(clientId.current, type, data, Date.now());
    repaint();
    send(type, data);
  };

  const toWorld = (sx: number, sy: number) => {
    const v = view.current;
    const clamp = (n: number, max: number) => Math.round(Math.min(max, Math.max(0, n)));
    return { x: clamp((sx - v.ox) / v.scale, WORLD.w), y: clamp((sy - v.oy) / v.scale, WORLD.h) };
  };
  const at = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const moveTo = (screen: { x: number; y: number }, stamp: number) => {
    const p = pen.current;
    p.screen = screen;
    p.world = toWorld(screen.x, screen.y);
    if (p.drawing && !p.dragging && Math.hypot(screen.x - p.downScreen.x, screen.y - p.downScreen.y) >= DRAG_AFTER_PX) {
      p.dragging = true;
      p.lastPoint = stamp;
      emit('drag_started', { ...p.down, color: p.color, width: p.width });
    } else if (p.dragging && stamp - p.lastPoint >= MOVE_EVERY_MS) {
      p.lastPoint = stamp;
      emit('drag_moved', { ...p.world });
    } else if (p.dragging) {
      repaint();
    }
    if (stamp - p.lastCursor >= CURSOR_EVERY_MS) {
      p.lastCursor = stamp;
      send('cursor_moved', { ...p.world });
    }
  };
  const begin = (by: 'pointer' | 'key') => {
    const p = pen.current;
    Object.assign(p, { drawing: by, dragging: false, down: { ...p.world }, downScreen: { ...p.screen } });
  };
  /** A press that moved DRAG_AFTER_PX was a drag; one that didn't, a click, drawn as a dot. */
  const end = () => {
    const p = pen.current;
    if (!p.drawing) return;
    if (p.dragging) emit('drag_ended', { ...p.world });
    else emit('clicked', { ...p.down, color: p.color, width: p.width });
    Object.assign(p, { drawing: null, dragging: false });
  };

  const pointer = {
    onPointerDown: (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0 || pen.current.drawing) return; // the main button alone draws
      e.currentTarget.setPointerCapture(e.pointerId);
      moveTo(at(e), e.timeStamp);
      begin('pointer');
    },
    onPointerMove: (e: React.PointerEvent<HTMLCanvasElement>) => {
      pen.current.over = true;
      moveTo(at(e), e.timeStamp);
    },
    onPointerUp: (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (pen.current.drawing !== 'pointer') return;
      moveTo(at(e), e.timeStamp);
      end();
    },
    onPointerCancel: () => {
      if (pen.current.drawing === 'pointer') end();
    },
    onPointerEnter: () => {
      pen.current.over = true;
    },
    // The canvas sees no move outside it, so leaving it ends a stroke a key started.
    onPointerLeave: () => {
      pen.current.over = false;
      if (pen.current.drawing === 'key') end();
    },
  };

  const pickColor = (next: ColorName) => {
    if (pen.current.color === next) return;
    pen.current.color = next;
    setColor(next);
    emit('color_changed', { color: next });
  };
  const pickWidth = (next: number) => {
    if (pen.current.width === next) return;
    pen.current.width = next;
    setWidth(next);
    emit('width_changed', { width: next });
  };

  const toScreen = (x: number, y: number) => {
    const v = view.current;
    return { x: v.ox + x * v.scale, y: v.oy + y * v.scale };
  };

  return {
    status,
    log,
    hasStrokes,
    color,
    width,
    pickColor,
    pickWidth,
    pointer,
    /** Starts a stroke at the pointer, if it is over the canvas and nothing is drawing. */
    press: () => {
      if (pen.current.over && !pen.current.drawing) begin('key');
    },
    release: () => {
      if (pen.current.drawing === 'key') end();
    },
    /** Other visitors' cursors, in the canvas's pixels and at their pen's size. */
    peers: peers.map((p) => ({ ...p, ...toScreen(p.x, p.y), size: p.width * view.current.scale })),
  };
}
