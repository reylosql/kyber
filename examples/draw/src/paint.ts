/** The same wash and rim for ink still being drawn and finished strokes drying off the main thread. */
import { LIFETIME_MS, type ColorName } from './world.ts';

export const FADE_MS = 15_000;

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

export interface Point {
  x: number;
  y: number;
  /** When the drawing page sampled it, on that page's clock, if it said. */
  t?: number;
}

export interface Stroke {
  /** Crowded remote strokes use one path rather than a pair of full-size layers. */
  light?: boolean;
  color: ColorName;
  width: number;
  points: Point[];
  born: number;
  /** For a stroke another visitor is drawing live: who, so it plays on their pen's clock. */
  peer?: string;
  /** Whether its last point has arrived. */
  ended?: boolean;
}

export function alphaAt(stroke: Stroke, now: number): number {
  const left = LIFETIME_MS - (now - stroke.born);
  return left >= FADE_MS ? 1 : Math.max(0, left / FADE_MS) ** 1.4;
}

/** Points closer than this to the last one kept are dropped, so a pointer's every sample draws as smoothly as a peer's. */
const MIN_STEP = 4;
/** How much colour a stroke's wash lays down, the same all along it: only another stroke over it glazes it darker. */
const WASH = 0.34;
/** How much more collects at its rim, as pigment does where a wash dries. */
const RIM = 0.75;

/** Rounds off a stroke's corners, keeping its ends: two passes of Chaikin's cutting over points at least `MIN_STEP` apart. */
function smooth(points: Point[]): Point[] {
  let out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= MIN_STEP) out.push(p);
  }
  const end = points[points.length - 1];
  if (end && out[out.length - 1] !== end) {
    if (out.length > 1) out[out.length - 1] = end;
    else out.push(end);
  }
  for (let pass = 0; pass < 2 && out.length > 2; pass++) {
    const next: Point[] = [out[0]!];
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i]!;
      const b = out[i + 1]!;
      const at = (k: number): Point => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
      next.push(at(0.25), at(0.75));
    }
    next.push(out[out.length - 1]!);
    out = next;
  }
  return out;
}

type Brush = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Layers = [Brush, Brush];

/** Where a stroke is shaped when it has no layers of its own: its wash, and its rim. */
let spare: Layers | undefined;

/** How many of the page's own size in pixels the layers strokes keep may take, together. */
const KEPT_PAGES = 6;
/** Up to another 24 MB for strokes growing as they play, not multiplied by a high-resolution screen's pixel ratio. */
const GROWING_PIXELS = 6_000_000;

/**
 * Strokes already shaped, with the layers each was shaped on, so a frame only lays them on the page again: a stroke's
 * shape never changes as it ages, only its alpha. A stroke not painted in a frame is forgotten after it.
 */
export interface Shaped {
  strokes: Map<Stroke, Kept>;
  pixels: number;
  frame: number;
  /** Whether the page moves around, so strokes are shaped whole, and laid wherever they are now. */
  roam: boolean;
  /** Whether a stroke shaped at another zoom is stretched for now, rather than shaped again. */
  stretch: boolean;
}

/**
 * A stroke's layers. `x` and `y` are their corner, in device pixels from the canvas's centre at `scale`. `view` is what
 * the page showed, if they hold only the part of the stroke on it.
 */
interface Kept {
  key: string;
  layers: Layers;
  scale: number;
  x: number;
  y: number;
  view?: string;
  frame: number;
  tip?: { points: Point[]; dark: boolean };
}

export function shapes(): Shaped {
  return { strokes: new Map(), pixels: 0, frame: 0, roam: false, stretch: false };
}

export function forgetUnpainted(shaped: Shaped) {
  for (const [stroke, kept] of shaped.strokes) {
    if (kept.frame === shaped.frame) continue;
    shaped.pixels -= kept.layers[0].canvas.width * kept.layers[0].canvas.height * 2;
    shaped.strokes.delete(stroke);
  }
  shaped.frame++;
}

function layersOf(ctx: Brush): Layers {
  const { canvas } = ctx;
  const layer = () => ('ownerDocument' in canvas
    ? canvas.ownerDocument.createElement('canvas').getContext('2d')!
    : new OffscreenCanvas(1, 1).getContext('2d')!);
  return [layer(), layer()];
}

/** The part of a growing stroke's rim that can change, in its layer's pixels. Include the join just before
 * the paths differ and both ends: smoothing a new sample can take back part of the old curve. */
function changedTip(before: Point[], after: Point[], scale: number, dx: number, dy: number, pad: number) {
  let i = 0;
  while (i < before.length && i < after.length && before[i]!.x === after[i]!.x && before[i]!.y === after[i]!.y) i++;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const path of [before, after]) {
    for (let j = Math.max(0, i - 2); j < path.length; j++) {
      const p = path[j]!;
      left = Math.min(left, p.x);
      top = Math.min(top, p.y);
      right = Math.max(right, p.x);
      bottom = Math.max(bottom, p.y);
    }
  }
  const x = Math.floor(left * scale + dx - pad);
  const y = Math.floor(top * scale + dy - pad);
  return { x, y, w: Math.ceil(right * scale + dx + pad) - x, h: Math.ceil(bottom * scale + dy + pad) - y };
}

/**
 * A stroke as a smooth round watercolour wash: a round-capped, round-joined curve painted into one shape, then laid on
 * the page as an even wash with pigment pooled along its rim (the shape minus a blur of itself, so the rim follows
 * every curve and self-crossing strokes keep one tone inside with no holes). Both are multiplied onto the page, so only
 * strokes that cross each other glaze darker. As it ages it dries paler; `alphaAt` then fades it.
 */
export function paintStroke(ctx: Brush, shaped: Shaped, stroke: Stroke, points: Point[], dark: boolean, age: number, alpha: number, lift = 0) {
  const dry = Math.min(1, Math.max(0, (age - 2000) / 38_000));
  const tone = (1 - 0.4 * dry) * alpha;
  const t = ctx.getTransform();
  const { width, height } = ctx.canvas;
  const last = points[points.length - 1]!;
  const key = `${points.length} ${last.x} ${last.y} ${dark}`;
  const view = `${t.a} ${t.e} ${t.f} ${width} ${height}`;
  let kept = shaped.strokes.get(stroke);
  if (kept?.key === key && (kept.view === undefined ? kept.scale === t.a || shaped.stretch : kept.view === view)) {
    kept.frame = shaped.frame;
    const by = t.a / kept.scale;
    lay(ctx, kept.layers, t.e + kept.x * by, t.f + kept.y * by, by, dark, tone, lift);
    return;
  }

  const [color] = swatchStops(stroke.color, dark);
  const strokeW = Math.max(stroke.width, 6);
  const half = strokeW / 2;
  // The stroke's box on the page, in device pixels, with room for the rim's blur: the transform only scales and moves.
  const soften = Math.max(1.5, half * 0.5);
  const reach = half + 2 + soften * 2;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x - reach);
    y0 = Math.min(y0, p.y - reach);
    x1 = Math.max(x1, p.x + reach);
    y1 = Math.max(y1, p.y + reach);
  }
  let bx = Math.floor(t.a * x0 + t.e);
  let by = Math.floor(t.d * y0 + t.f);
  let bw = Math.ceil(t.a * x1 + t.e) - bx;
  let bh = Math.ceil(t.d * y1 + t.f) - by;
  if (bx >= width || by >= height || bx + bw <= 0 || by + bh <= 0) {
    if (kept) kept.frame = shaped.frame;
    return;
  }
  if (stroke.light) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = strokeW;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = 0.49 * tone;
    ctx.beginPath();
    ctx.moveTo(points[0]!.x, points[0]!.y);
    // Go through each retained point. Shorten the tangent as the steps change length or turn,
    // down to zero at a stop, reversal or square corner, so the curve doesn't cut across it.
    let dx = 0, dy = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!, b = points[i]!, next = points[i + 1] ?? b;
      const x = a.x + dx, y = a.y + dy;
      const ux = b.x - a.x, uy = b.y - a.y, vx = next.x - b.x, vy = next.y - b.y;
      const length2 = ux * ux + uy * uy + vx * vx + vy * vy;
      const w = length2 ? Math.max(0, ux * vx + uy * vy) / (3 * length2) : 0;
      dx = (ux + vx) * w;
      dy = (uy + vy) * w;
      ctx.bezierCurveTo(x, y, b.x - dx, b.y - dy, b.x, b.y);
    }
    if (points.length === 1) ctx.lineTo(last.x, last.y);
    ctx.stroke();
    ctx.restore();
    return;
  }
  // Only the part on the page, unless the page moves around and the whole of it isn't much bigger.
  const whole = shaped.roam && bw * bh <= 2 * width * height;
  const growing = !stroke.ended || stroke.peer !== undefined;
  if (whole && growing) {
    // Leave a little room as the pen moves: a resize loses both layers.
    const step = 32;
    const x = Math.floor(bx / step) * step;
    const y = Math.floor(by / step) * step;
    bw = Math.ceil((bx + bw) / step) * step - x;
    bh = Math.ceil((by + bh) / step) * step - y;
    bx = x;
    by = y;
  } else if (!whole) {
    bw = Math.min(width, bx + bw) - Math.max(0, bx);
    bh = Math.min(height, by + bh) - Math.max(0, by);
    bx = Math.max(0, bx);
    by = Math.max(0, by);
  }
  const pts = smooth(points);
  const isDot = pts.length === 1 || (pts.length === 2 && Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y) < MIN_STEP);

  // Check the budget again as the stroke grows, including any layers it already holds.
  const limit = KEPT_PAGES * width * height + (growing ? GROWING_PIXELS : 0);
  if (kept) shaped.pixels -= kept.layers[0].canvas.width * kept.layers[0].canvas.height * 2;
  let layers: Layers;
  const dx = t.e - bx;
  const dy = t.f - by;
  let before: Point[] | undefined;
  if (shaped.pixels + bw * bh * 2 <= limit) {
    shaped.pixels += bw * bh * 2;
    layers = kept?.layers ?? layersOf(ctx);
    if (growing && kept?.tip?.dark === dark && kept.x === -dx && kept.y === -dy && kept.scale === t.a
        && layers[0].canvas.width === bw && layers[0].canvas.height === bh) before = kept.tip.points;
    shaped.strokes.set(stroke, {
      layers, key, scale: t.a, x: -dx, y: -dy, view: whole ? undefined : view, frame: shaped.frame,
      tip: growing ? { points: pts, dark } : undefined,
    });
  } else {
    if (kept) shaped.strokes.delete(stroke);
    layers = spare ??= layersOf(ctx);
  }

  const [wash, rim] = layers;
  for (const l of layers) {
    if (l.canvas.width !== bw || l.canvas.height !== bh) {
      l.canvas.width = bw;
      l.canvas.height = bh;
    }
  }
  // Keep the wash whole: even at a crossing it must be painted as one shape.
  wash.resetTransform();
  wash.clearRect(0, 0, bw, bh);
  wash.setTransform(t.a, 0, 0, t.d, dx, dy);
  if (isDot) {
    const p = pts[0]!;
    wash.fillStyle = color;
    wash.beginPath();
    wash.arc(p.x, p.y, half, 0, Math.PI * 2);
    wash.fill();
  } else {
    wash.strokeStyle = color;
    wash.lineWidth = strokeW;
    wash.lineCap = 'round';
    wash.lineJoin = 'round';
    wash.beginPath();
    wash.moveTo(pts[0]!.x, pts[0]!.y);
    for (let i = 1; i < pts.length; i++) wash.lineTo(pts[i]!.x, pts[i]!.y);
    wash.stroke();
  }
  // The rim: the wash, less a blur of itself, which takes away all but a band along the edge.
  rim.save();
  if (before && before.length > 2 && pts.length > 2) {
    const area = changedTip(before, pts, t.a, dx, dy, (half + 4 * soften) * t.a + 4);
    rim.beginPath();
    rim.rect(area.x, area.y, area.w, area.h);
    rim.clip();
  }
  rim.clearRect(0, 0, bw, bh);
  rim.drawImage(wash.canvas, 0, 0);
  rim.globalCompositeOperation = 'destination-out';
  rim.filter = `blur(${soften * t.a}px)`;
  rim.drawImage(wash.canvas, 0, 0);
  rim.restore();
  lay(ctx, layers, bx, by, 1, dark, tone, lift);
}

/** A stroke's wash and rim, `by` times the size they were shaped, multiplied onto the page at `tone`. */
function lay(ctx: Brush, [wash, rim]: Layers, x: number, y: number, by: number, dark: boolean, tone: number, lift: number) {
  const w = wash.canvas.width * by;
  const h = wash.canvas.height * by;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = dark ? 'screen' : 'multiply';
  ctx.globalAlpha = WASH * tone;
  ctx.drawImage(wash.canvas, x, y, w, h);
  ctx.globalAlpha = RIM * tone;
  ctx.drawImage(rim.canvas, x, y, w, h);
  // Keep this page's own ink legible even on fully saturated paper. Use the same shape,
  // fading to the usual blend before it joins the finished strokes.
  if (lift > 0) {
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = lift * tone;
    ctx.drawImage(wash.canvas, x, y, w, h);
  }
  ctx.restore();
}
