/**
 * One canvas every visitor draws on. `server.ts` writes movements to Postgres, follows them with live queries
 * and streams them to the pages; this module turns those events into strokes and paints them,
 * and sends this page's own. Points are in CSS pixels from the canvas's centre, which every page puts at its own
 * centre, so a wide window shows more of the drawing than a phone. A stroke fades out over the last 15 s of its 60.
 * Other visitors' pens play back a little behind, on the clock their own pages sampled them by.
 */
import { COLOR_NAMES, CROWDED, EXTENT, LIFETIME_MS, MAX_HOVERING, MOVE_EVERY_MS, PACKET, WIDTHS, isWidth, moves, type ColorName, type DrawEventType, type EventData } from './world.ts';
import { FADE_MS, alphaAt, forgetUnpainted, paintStroke, shapes, type Point, type Stroke } from './paint.ts';
import type { Refresh } from './paper.ts';
import { WetInk, project, type Projection } from './wet.ts';
import { Pace, type Status as Advice } from './pace.ts';
import { MAX_SHEETS, assemble, earlierFades, lines, unpack, type Drawn, type Path } from './history.ts';

export * from './world.ts';
export { COLORS, swatchStops } from './paint.ts';

/** A press sends no `drag_moved` until the pointer moves this many screen pixels, so a click stays a dot. */
const DRAG_AFTER_PX = 4;
/** The pointer goes out at most this often, about once a frame at 60 Hz, each position with the moment it was sampled. */
const CURSOR_EVERY_MS = 15;
const CURSOR_TTL_MS = 4500;
/**
 * Other visitors' pens play back a little behind, on a steady clock: each position comes with the moment its page
 * sampled it, so the bursts the network brings them in come out as the motion the hand made, their cursors and the
 * strokes they are drawing alike. Playback stays behind by twice as much as the positions lately needed to have
 * arrived in time, and gets there by running up to PACE faster or slower, never by stopping.
 */
const PACE = 0.12;
/** How far from its delay playback has to be to run PACE off real time; nearer, it runs nearer real time. */
const PACE_OFF_MS = 50;
/** The delay a pen starts at, before any of its positions has said how late they come. */
const DELAY_START_MS = 120;
/**
 * How many times over playback covers the lateness positions lately had, so a burst later than any lately still
 * arrives in time. Nobody watching one page can see the lag this adds, and everyone can see a pen that stops.
 */
const DELAY_SCALE = 2;
/** Kept over the delay positions lately needed. */
const DELAY_MARGIN_MS = 10;
/** How long a late arrival keeps the delay up. */
const DELAY_MEMORY_MS = 5000;
/** When playback gets this close to a pen's newest position, it slows to meet it, rather than stopping there. */
const EASE_MS = 40;
/** A gap between two positions this long is a pause: a moving pointer reports every frame. */
const PAUSE_MS = 100;
/** A few names plus the ink from every pen, rather than overlapping names covering the paper. */
const CROWD_MARKERS = 8;
/** At this many pens, refresh the other pens separately from the visitor's own. */
const BUSY_PENS = 64;
/** Back off only after several late frames, then stay there until the rush subsides. */
const MISSED_FRAMES = 5;
/** A minute with this much ink opens with a lighter brush. */
const LARGE_PICTURE = 240;
/** On crowded paper, keep fresh local ink visible a little longer. */
const CROWDED_PAPER = 1800;
/** After a pause, the pen sets off this long before its first new position, about a frame. */
const SET_OFF_MS = 16;

/** The time as `Date.now()` gives it, to a fraction of a millisecond, so motion played from it moves evenly. */
function clock(): number {
  return performance.timeOrigin + performance.now();
}

/** A pointer event's time on the same clock, to a tenth of a millisecond. */
function sampled(stamp: number): number {
  return Math.round((performance.timeOrigin + stamp) * 10) / 10;
}
const MAX_LOG = 120;

/** The closest and furthest a page that can move around shows the canvas, in CSS pixels to one of the canvas's. */
const MAX_ZOOM = 2;
const MIN_ZOOM = 0.25;
/** A page this big opens at full size; a smaller one opens zoomed out, to half at most, to show about as much. */
const FULL_VIEW = { w: 1000, h: 700 };
/** A finger draws once it has been down this long or has moved, so a second finger coming down to pan leaves no dot. */
const TOUCH_WAIT_MS = 100;
/** How long after its last move the view has settled, and strokes stretched by a zoom are shaped again. */
const SETTLE_MS = 120;
/** How much bigger than the page the sheet laid while it moves is, each way. */
const SHEET = 1.5;
/** How long a sheet stands in for its strokes, which go on drying and fading. */
const SHEET_MS = 1000;
/** How long one frame may spend shaping strokes again after a zoom, behind the stretched sheet, until all are. */
const SHAPE_MS = 8;
/** On a busy canvas, refresh the finished ink separately. The ink under a moving pen still changes every frame. */
const BUSY_STROKES = 8;
const REFRESH_MS = 100;

export interface LogRow {
  id: number;
  batchId: number;
  client?: string;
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

/** What a page shows of the canvas: the point at its middle, its zoom, its own size, and whether it's where it opened. */
export interface View {
  x: number;
  y: number;
  zoom: number;
  width: number;
  height: number;
  home: boolean;
}

/** A position of another visitor's pen, as their page sampled it. */
interface Sample {
  x: number;
  y: number;
  t: number;
  /** Where the pen rested through a pause, timed to set off when it moved again. */
  rest?: boolean;
}

/** Another visitor's pen: where it has been lately, and where playback has got. */
interface Track {
  /** Positions oldest first, on that page's clock, or on the server's until that page has timed one. */
  path: Sample[];
  timed: boolean;
  /** Possible quickest trips in the last DELAY_MEMORY_MS, quickest first: arrival, then arrival less sample time. */
  trips: Array<[number, number]>;
  /** The quickest of those: the two clocks' difference, plus the quickest trip. */
  offset: number;
  /** Possible longest waits for playback, longest first: arrival, then arrival less the time two samples back. */
  needs: Array<[number, number]>;
  /** How far behind playback must stay, on top of `offset`, for positions to arrive before it needs them. */
  delay: number;
  /** Ignore the old, crowded cadence until the last of its long round trips ages out. */
  recoveringUntil?: number;
  /** Where playback is, on that page's clock, and when this page put it there. */
  s?: number;
  at: number;
  x: number;
  y: number;
  color: ColorName;
  width: number;
  drawing: boolean;
  seen: number;
}

/**
 * The pen's position at `s`: a curve through its positions that keeps their speed and turns smoothly at each one,
 * so motion sampled once a frame plays as one motion. Still where the pen rested.
 */
function penAt(path: Sample[], s: number): { x: number; y: number } {
  let i = 0;
  while (i + 1 < path.length && path[i + 1]!.t <= s) i++;
  const a = path[i]!;
  const b = path[i + 1];
  if (!b || s <= a.t || (a.x === b.x && a.y === b.y)) return a;
  const h = b.t - a.t;
  const u = (s - a.t) / h;
  const p = path[i - 1];
  const n = path[i + 2];
  // Each end's velocity, from the positions on either side of it: cubic Hermite, as Catmull-Rom on uneven times.
  const va = p ? [(b.x - p.x) / (b.t - p.t), (b.y - p.y) / (b.t - p.t)] : [(b.x - a.x) / h, (b.y - a.y) / h];
  const vb = n ? [(n.x - a.x) / (n.t - a.t), (n.y - a.y) / (n.t - a.t)] : [(b.x - a.x) / h, (b.y - a.y) / h];
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = (u3 - 2 * u2 + u) * h;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = (u3 - u2) * h;
  return { x: h00 * a.x + h10 * va[0]! + h01 * b.x + h11 * vb[0]!, y: h00 * a.y + h10 * va[1]! + h01 * b.y + h11 * vb[1]! };
}

/** A stored event as the server sends it: `at` is when it was written, on the server's clock, `t` when its page sampled it. */
interface Row {
  id: number;
  type: DrawEventType;
  data: EventData;
  via?: number[];
  at: number;
  t?: number;
  client: string | null;
}

/** The last 60 s, up to the event `lastId`: the stream's as events, and a live file's as strokes, `points` `x, y, x, y, …`. */
interface Replay {
  now: number;
  lastId: number;
  events?: Row[];
  strokes?: Drawn[];
  paths?: Path[];
  older?: number;
  slots?: number[];
  sheets?: string[];
}

interface Frame extends Advice {
  kind: 'status' | 'batch' | 'cursors';
  pg?: string;
  kyber?: string;
  /** How many names the live files have, for pages to share between them. */
  copies?: number;
  txid?: string;
  /** When each visitor in a batch sent it, for their own round trip. */
  sent?: Record<string, number>;
  events?: Row[];
  /**
   * `[id, x, y, color, width, drawing, at, t, trail]`: `at` when the server got that position, `t` when its page
   * sampled it, and `trail` every position since the last frame, as `[x, y, dt]`, `dt` milliseconds after `t`.
   * A lone timed position needs neither `at` nor `trail`. On busy canvases a final number gives the sender
   * the trip to the server, including the difference between their clocks.
   */
  cursors?: Array<[string, number, number, ColorName, number, 0 | 1, (number | null)?, (number | null)?, (Array<[number, number, number]> | null)?, number?]>;
}

const RECONNECT_MS = 1500;
/**
 * How long before a file of the live feed begins a page asks for it, so it is open when the one before ends: each page
 * at a time of its own in between, as a CDN refuses some of the pages that ask at once for a file it hasn't got yet.
 */
const ASK_AHEAD_MS = [1000, 5000] as const;
/** How many times a page asks again for a file it was refused. */
const ASK_AGAIN = 8;
/** The server says something every second, so a feed this quiet has stopped. */
const QUIET_MS = 5000;
/** Feeds that may stop before a page follows the stream instead, where something in between holds the files back. */
const MAX_STOPPED = 2;
/** A cursors frame this late is from before the page joined the file, and shows where pens no longer are. */
const STALE_MS = 1000;
/** Let the live file catch up to within one busy flush before requesting another sheet. */
const CAUGHT_UP_MS = 200;
const HIDDEN_GRACE_MS = 30_000;

/** Spread the retries. Keep the first four quick for brief interruptions, then wait up to ten seconds. */
function retryIn(attempt: number) {
  return (RECONNECT_MS + Math.random() * 1000) * 2 ** Math.min(2, Math.max(0, attempt - 3));
}

/** A busy server is not a broken shared feed. A private stream per reader would add to its load. */
class Busy extends Error {}

function busy(res: Response) {
  return res.status === 429 || res.status >= 500;
}

interface Sheet {
  ctx: CanvasRenderingContext2D;
  strokes: Set<Stroke>;
  at: number;
}

/** Reuse the finished ink on a sheet. Its worker only needs the strokes added since. */
interface Background extends Sheet {
  view?: string;
  ready?: boolean;
  added: Stroke[];
  worker?: Worker;
  painting: boolean;
  /** Ink finished while the next picture was painting. Add one layer, not every stroke again. */
  top?: CanvasRenderingContext2D;
  next?: { ctx: CanvasRenderingContext2D; at: number; strokes: Iterator<Stroke> };
}

/**
 * The part of another visitor's stroke their pen has drawn by `pen.s`, on their page's clock: the points sampled by
 * then, and the pen itself as its tip, so the ink ends under the cursor. Undefined before the stroke has begun.
 */
function played(stroke: Stroke, pen: Track): Point[] | undefined {
  const pts = stroke.points;
  const s = pen.s!;
  if (s < pts[0]!.t!) return undefined;
  let n = 0;
  while (n < pts.length && (pts[n]!.t ?? -Infinity) <= s) n++;
  if (n === pts.length) {
    if (stroke.ended || !pen.drawing) return pts;
    return [...pts, { x: pen.x, y: pen.y }];
  }
  return [...pts.slice(0, n), { x: pen.x, y: pen.y }];
}

/** The live preview and this visitor's older pen in a replay can both be open. */
const LOCAL = Symbol('preview');

/** Every visitor's strokes, built from their events in order. */
class Scene {
  /** While a background exists, walk just the strokes not yet on it. */
  foreground?: Set<Stroke>;
  /** How many strokes the last frame showed without a background. */
  direct = 0;
  strokes: Stroke[] = [];
  /** Current tips only. A long-lived page must forget a visitor when their last stroke ends. */
  pens = new Map<string | typeof LOCAL, Stroke>();

  /** Applies one event, sampled at `t` on its page's clock, and returns the stroke it started, if it started one. */
  apply(client: string | typeof LOCAL, type: string, d: EventData, born: number, t?: number, via?: number[]): Stroke | undefined {
    if (type === 'canvas_cleared') {
      this.strokes = [];
      this.pens.clear();
      this.foreground?.clear();
      return;
    }
    const current = this.pens.get(client);
    const x = Number(d.x);
    const y = Number(d.y);
    if (type === 'clicked' || type === 'drag_started') {
      if (current) current.ended = true;
      // Every start carries the colour and width in effect on that page.
      const color = (COLOR_NAMES as readonly string[]).includes(d.color as string) ? d.color as ColorName : 'purple';
      const width = isWidth(d.width) ? d.width : 8;
      const stroke: Stroke = { color, width, points: [{ x, y, t }], born, ended: type === 'clicked' };
      this.strokes.push(stroke);
      this.foreground?.add(stroke);
      if (stroke.ended) this.pens.delete(client);
      else this.pens.set(client, stroke);
      return stroke;
    }
    if (!current || (type !== 'drag_moved' && type !== 'drag_ended')) return;
    if (via) for (let i = 0; i < via.length; i += 3) current.points.push({ x: via[i]!, y: via[i + 1]!, t: via[i + 2] });
    const last = current.points.at(-1)!;
    if (x !== last.x || y !== last.y) current.points.push({ x, y, t });
    if (type === 'drag_ended') {
      current.ended = true;
      this.pens.delete(client);
    }
  }

  /** Adds a stroke drawn before this page came, which its pen goes on with if it hasn't ended. */
  add({ client, color, width, points, ended }: Drawn, born: number) {
    const stroke: Stroke = { color: color as ColorName, width, points: [], born, ended };
    for (let i = 0; i + 1 < points.length; i += 2) stroke.points.push({ x: points[i]!, y: points[i + 1]! });
    this.strokes.push(stroke);
    if (!ended) this.pens.set(client, stroke);
  }

  checked = 0;
  fading = false;

  /** Drops faded strokes, and says whether any is fading, so the page keeps repainting. */
  prune(now: number, paper?: Background): boolean {
    // The paper ages only when it refreshes, not at the speed of the moving pen.
    if (this.strokes.length > CROWDED_PAPER && now - this.checked < 500) return this.fading;
    this.checked = now;
    const before = this.strokes.length;
    this.strokes = this.strokes.filter((s) => {
      if (now - s.born < LIFETIME_MS) return true;
      this.foreground?.delete(s);
      paper?.strokes.delete(s);
      return false;
    });
    // Don't wait for a refresh to retire its inputs. A slow page can receive ink faster than it paints.
    if (before !== this.strokes.length && paper?.added.length) {
      paper.added = paper.added.filter((s) => paper.strokes.has(s));
    }
    this.fading = this.strokes.some((s) => now - s.born > LIFETIME_MS - FADE_MS);
    return this.fading;
  }
}

export interface SharedCanvasOptions {
  /** The server's API, such as `https://draw.kybersql.com/api/demo`. */
  api: string;
  dark?: boolean;
  /**
   * Whether the visitor can move around the canvas: two fingers, a trackpad, the wheel or the middle button pan it, and
   * a pinch zooms it. A small page then opens zoomed out.
   */
  roam?: boolean;
  /** Called after anything `state` reports has changed. */
  onChange?: () => void;
}

/** The shared canvas on one `<canvas>`: its strokes, its connection to the server, and this visitor's pen. */
export class SharedCanvas {
  /** An embedded canvas leaves scrolling to the surrounding page, but still takes a pinch. */
  readonly wheelPans: boolean;
  status: Status = { state: 'connecting' };
  /** Whether the strokes already on the canvas have arrived and been painted. */
  loaded = false;
  log: LogRow[] = [];
  color: ColorName = COLOR_NAMES[Math.floor(Math.random() * COLOR_NAMES.length)]!;
  width: number = WIDTHS[Math.floor(Math.random() * WIDTHS.length)]!;
  empty = true;
  #announced = false;

  #canvas: HTMLCanvasElement;
  #opts: SharedCanvasOptions;
  #dark: boolean;
  #scene = new Scene();
  /** Reopening the very same file must not erase local marks made since its starting picture. */
  #boundary?: { at: number; last: number; missing?: Map<Stroke, number> };
  /** Client time of the first local stroke still on this picture. Earlier echoes belong in the replay. */
  #previewFrom = Infinity;
  #shaped = shapes();
  #clientId = `c_${Math.random().toString(36).slice(2, 10)}`;
  /** Where the canvas's centre is on the page, in CSS pixels, and the zoom. */
  #view = { ox: 0, oy: 0, z: 1 };
  /** The point at the middle of the page and the zoom, which `#view` is made from with the page's size. */
  #look = { x: 0, y: 0, zoom: 1 };
  #home = true;
  #size = { w: 0, h: 0 };
  /** The view last painted. */
  #shown = '';
  #viewListeners = new Set<(view: View) => void>();
  /** Whether the view moved in the last SETTLE_MS, and the timer that says it has settled. */
  #moving = false;
  #settle = 0;
  #flight = 0;
  /** While the view moves: its finished strokes painted at once, at this transform, to be laid as one picture. */
  #sheet?: Sheet & { a: number; e: number; f: number };
  #background?: Background;
  #wet?: WetInk;
  #wetFailed = false;
  #lastWork = 0;
  #idleFrame = 0;
  /** Briefly keep this page's own strokes over the other pens, even after the pen lifts. */
  #mine = new WeakMap<Stroke, number>();
  #expensive = 0;
  #recoverBelow = 1;
  #canRefresh = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
    && typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function';
  /** Fingers down, and the two a pinch started from; one that comes up from a pinch draws nothing until all are up. */
  #touches = new Map<number, { x: number; y: number }>();
  #pinching = false;
  #waiting = 0;
  /** The pointer panning the canvas, by the middle button or with `grab` on. */
  #panning?: { id: number; x: number; y: number };
  #grab = false;
  #pen = {
    over: false,
    screen: { x: 0, y: 0 },
    world: { x: 0, y: 0 },
    drawing: null as 'pointer' | 'key' | null,
    dragging: false,
    down: { x: 0, y: 0 },
    downScreen: { x: 0, y: 0 },
    lastPoint: 0,
    /** The pointer's last time, and where it was when it pressed, each as `sampled` gives it. */
    t: 0,
    downT: 0,
    stamp: 0,
    lastCursor: 0,
    /** The newest position no `cursor_moved` has carried yet, and the timer that sends it if the pointer stops. */
    unsent: null as { x: number; y: number; t: number; stamp: number } | null,
    cursorTimer: 0,
  };
  #peers = new Map<string, Track>();
  /** The frame time peers were last played to. */
  #played = 0;
  #peerListeners = new Set<() => void>();
  #peerFrame = 0;
  /** How far ahead this page's clock runs of the server's, from the quickest frames lately: their delay is least. */
  #skews: number[] = [];
  #skew = 0;
  #out = { queue: [] as Array<{ type: string; data: EventData }>, sending: false, timer: 0 };
  /** How many names each live file has, and which of them this page asks for, from 0 to 1. */
  #copies = 1;
  #copy = Math.random();
  /** How often this page sends, as the server last asked. */
  #pace = new Pace();
  /** When only the last cursor position was sent, play the ink in its batch as the positions before it. */
  #paths = new Map<string, Array<[number, number, number]>>();
  #socket?: WebSocket;
  #socketRetry = 0;
  #frame = 0;
  #events?: EventSource;
  /** Feeds that stopped, one after another. */
  #stopped = 0;
  #lastId = 0;
  #batchSeq = 0;
  #session?: AbortController;
  #clockAttempts = 0;
  #socketAttempts = 0;
  #retry = 0;
  #cleanup: Array<() => void> = [];

  constructor(canvas: HTMLCanvasElement, opts: SharedCanvasOptions) {
    this.#canvas = canvas;
    this.#opts = opts;
    this.#dark = opts.dark ?? false;
    this.#shaped.roam = opts.roam ?? false;
    this.wheelPans = !!opts.roam && window === window.parent;

    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      canvas.addEventListener(type, fn);
      this.#cleanup.push(() => canvas.removeEventListener(type, fn));
    };
    on('pointerdown', (e) => {
      if (opts.roam && e.pointerType === 'touch') return this.#touchDown(e);
      if (opts.roam && (e.button === 1 || (e.button === 0 && this.#grab)) && !this.#pen.drawing) {
        e.preventDefault();
        canvas.setPointerCapture(e.pointerId);
        this.#panning = { id: e.pointerId, ...this.#at(e) };
        return;
      }
      // the main button alone draws, once the strokes already there have arrived
      if (e.button !== 0 || this.#pen.drawing || !this.loaded) return;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // synthetic or non-captured pointer events still draw normally
      }
      this.#moveTo(this.#at(e), e.timeStamp);
      this.#begin('pointer');
    });
    // Every sample the pointer reported since the last frame, so this page's own stroke follows the hand exactly.
    on('pointermove', (e) => {
      if (this.#touches.has(e.pointerId) && this.#touchMove(e)) return;
      this.#pen.over = true;
      const pan = this.#panning;
      if (pan?.id === e.pointerId) {
        const at = this.#at(e);
        this.#panBy(pan.x - at.x, pan.y - at.y);
        Object.assign(pan, at);
      }
      for (const s of e.getCoalescedEvents?.() ?? [e]) this.#moveTo(this.#at(s), s.timeStamp);
    });
    on('pointerup', (e) => {
      if (this.#panning?.id === e.pointerId) this.#panning = undefined;
      if (this.#touches.has(e.pointerId) && this.#touchUp(e)) return;
      if (this.#pen.drawing !== 'pointer') return;
      this.#moveTo(this.#at(e), e.timeStamp);
      this.#end();
    });
    on('pointercancel', (e) => {
      if (this.#panning?.id === e.pointerId) this.#panning = undefined;
      if (this.#touches.has(e.pointerId)) {
        clearTimeout(this.#waiting);
        this.#waiting = 0;
        this.#touchUp(e);
      }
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

    if (opts.roam) {
      on('wheel', (e) => {
        const pinch = e.ctrlKey || e.metaKey;
        if (!this.wheelPans && !pinch) return;
        e.preventDefault();
        const unit = e.deltaMode === 0 ? 1 : 16;
        if (pinch) this.#zoomAt(this.#at(e), this.#look.zoom * Math.exp(-Math.max(-25, Math.min(25, e.deltaY * unit)) * 0.01));
        else this.#panBy(e.deltaX * unit, e.deltaY * unit);
      });
      // Safari reports a trackpad's pinch as gestures of its own, and a screen's too, which the fingers already handle.
      let from = 1;
      const gesture = (e: Event) => {
        e.preventDefault();
        if (this.#touches.size > 0) return;
        const { scale, clientX, clientY } = e as MouseEvent & { scale: number };
        if (e.type === 'gesturestart') from = this.#look.zoom;
        else this.#zoomAt(this.#at({ clientX, clientY }), from * scale);
      };
      for (const type of ['gesturestart', 'gesturechange']) {
        canvas.addEventListener(type, gesture);
        this.#cleanup.push(() => canvas.removeEventListener(type, gesture));
      }
      this.#cleanup.push(() => {
        clearTimeout(this.#settle);
        clearTimeout(this.#waiting);
        cancelAnimationFrame(this.#flight);
      });
    }

    const resize = new ResizeObserver(() => this.#repaint());
    resize.observe(canvas);
    // A stroke starts fading 45 s in with nothing new to paint, and a cursor goes quiet: check once a second.
    const tick = setInterval(() => {
      this.#repaint();
      const now = Date.now();
      const stale = now - CURSOR_TTL_MS;
      for (const [id, stroke] of this.#scene.pens) if (now - stroke.born >= LIFETIME_MS) this.#scene.pens.delete(id);
      let gone = false;
      for (const [id, p] of this.#peers) if (p.seen < stale) gone = this.#peers.delete(id);
      if (gone) this.#changed();
    }, 1000);
    this.#cleanup.push(
      () => resize.disconnect(),
      () => clearInterval(tick),
      () => cancelAnimationFrame(this.#frame),
      () => cancelAnimationFrame(this.#idleFrame),
      () => cancelAnimationFrame(this.#peerFrame),
    );

    // A visible window can be watching without focus. Keep both connections through short tab switches.
    let pause = 0;
    const visibility = () => {
      clearTimeout(pause);
      if (document.hidden) {
        this.#leave();
        if (this.#session) {
          pause = window.setTimeout(() => {
            this.#disconnect();
            this.#changed();
          }, HIDDEN_GRACE_MS);
        }
      } else if (!this.#session) {
        this.#resume();
      }
    };
    document.addEventListener('visibilitychange', visibility);
    this.#cleanup.push(() => {
      document.removeEventListener('visibilitychange', visibility);
      clearTimeout(pause);
    });
    visibility();
  }

  #resume() {
    this.#clockAttempts = this.#socketAttempts = 0;
    this.#stopped = 0;
    this.#session = new AbortController();
    void this.#connect();
    this.#openSocket();
  }

  #disconnect() {
    this.#boundary = undefined;
    this.#forgetSheets();
    this.#session?.abort();
    this.#session = undefined;
    clearTimeout(this.#retry);
    clearTimeout(this.#socketRetry);
    this.#socket?.close();
    this.#socket = undefined;
    this.#events?.close();
    this.#events = undefined;
    this.#peers.clear();
    this.#paths.clear();
    this.#announced = false;
    this.loaded = false;
    this.status = { state: 'connecting' };
  }

  /** The WebSocket this page sends on, opened again a while after it closes; posts carry what it can't meanwhile. */
  #openSocket() {
    if (!this.#session) return;
    const url = new URL(`${this.#opts.api}/events`, location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = (this.#socket = new WebSocket(url));
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      this.#socketAttempts = 0;
      void this.#flush();
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      this.#socketRetry = window.setTimeout(() => this.#openSocket(), retryIn(this.#socketAttempts++));
    };
  }

  /** Paints the last 60 s, then follows every commit after them. */
  async #connect() {
    const signal = this.#session?.signal;
    if (!signal) return;
    try {
      this.#pace.forgetTrips();
      const asked = clock();
      const live = this.#stopped < MAX_STOPPED ? await fetch(`${this.#opts.api}/live`, { signal }) : undefined;
      signal.throwIfAborted();
      if (live && busy(live)) throw new Busy();
      if (live?.ok) {
        const { now, every, copies, status } = (await live.json()) as {
          now: number; every: number; copies: number; status?: Advice & { entry?: number };
        };
        signal.throwIfAborted();
        if (status) this.#pace.status(status, this.#clientId);
        this.#copies = copies;
        this.#skews = [(this.#skew = (asked + clock()) / 2 - now)];
        const entry = status?.entry === undefined ? undefined : { start: Math.floor(now / every), group: status.entry };
        await this.#follow(Math.floor(this.#serverNow() / every), every, signal, entry);
        return;
      }
      this.#stopped = 0;
      const doc = await this.#askJson<Replay>('replay', signal);
      this.#skews = [(this.#skew = clock() - doc.now)];
      this.#start(doc);
      this.#clockAttempts = 0;
      this.#stream();
    } catch (err) {
      if (!signal.aborted) this.#reconnect(err);
    }
  }

  /** Fetches from the server, and again shortly if it or what is in front of it is too busy. */
  async #ask(what: string, signal: AbortSignal): Promise<Response> {
    for (let again = 0; ; again++) {
      const res = await fetch(`${this.#opts.api}/${what}`, { signal, cache: 'no-store' });
      if (res.ok) return res;
      if (!busy(res)) throw new Error(String(res.status));
      if (res.status === 429 || again === ASK_AGAIN) throw new Busy();
      await new Promise((resolve) => window.setTimeout(resolve, 200 + Math.random() * 400));
      signal.throwIfAborted();
    }
  }

  async #askJson<T>(what: string, signal: AbortSignal): Promise<T> {
    const body = (await (await this.#ask(what, signal)).json()) as T;
    signal.throwIfAborted();
    return body;
  }

  /** Paints the 60 s up to where a feed starts. */
  #start(doc: Replay) {
    // A fresh picture replaces all previews. A pen held across the gap starts a new section at its tip.
    const held = this.#pen.drawing;
    if (held) this.#end();
    this.#previewFrom = Infinity;
    this.#boundary = undefined;
    this.#forgetSheets();
    this.#scene = new Scene();
    for (const r of doc.events ?? []) this.#scene.apply(r.client ?? 'peer', r.type, r.data, r.at + this.#skew, undefined, moves(r.data, r.t, r.via));
    for (const s of doc.strokes ?? []) this.#scene.add(s, s.at + this.#skew);
    for (const path of doc.paths ?? []) this.#scene.add(unpack(path), path[3] + this.#skew);
    // Open pens have to move before the worker finishes painting the paper behind them.
    const many = this.#pace.crowd || this.#scene.strokes.length + (doc.older ?? 0) >= LARGE_PICTURE;
    if (many || this.#scene.strokes.length >= BUSY_STROKES) {
      for (const s of this.#scene.strokes) s.light = many || !s.ended;
    }
    // Save object references, not indices: the oldest lines can fade while the rest downloads.
    const open = new Map(doc.slots?.map((slot, i) => [this.#scene.strokes[i]!, slot]));
    this.#lastId = doc.lastId;
    if (held) {
      this.#pen.t = sampled(performance.now());
      this.#begin(held);
    }
    this.#paint();
    this.loaded = true;
    this.#changed();
    return open;
  }

  /** Read the newest sheet first, giving the live feed a turn between requests. A clear wins. */
  async *#earlier(scene: Scene, rest: AsyncIterable<string>, first: Replay, open: Map<Stroke, number>, signal: AbortSignal) {
    const groups: Stroke[][] = [];
    let expires = first.now + LIFETIME_MS;
    let remaining = first.older!;
    for (const key of first.sheets?.slice().reverse() ?? [undefined]) {
      if (groups.length) yield;
      if (signal.aborted || scene !== this.#scene) return;
      if (key && this.#serverNow() >= expires) break;
      const parts = key ? lines(await this.#ask(`start/${key}.bin`, signal)) : rest;
      const past = new Scene();
      for await (const line of parts) {
        if (signal.aborted || scene !== this.#scene) return;
        const doc = JSON.parse(line) as { key?: string; lastId?: number; paths: Path[] };
        if (!doc.paths || (key ? doc.key !== key : doc.lastId !== first.lastId)) throw new Error('wrong starting picture');
        for (const path of doc.paths) past.add(unpack(path), path[3] + this.#skew);
        if (key) expires = earlierFades(doc.paths[0]![3]);
      }
      if (past.pens.size || !past.strokes.length) throw new Error('invalid earlier strokes');
      remaining -= past.strokes.length;
      groups.unshift(past.strokes);
    }
    if (signal.aborted || scene !== this.#scene) return;
    if (remaining < 0 || (remaining && groups.length === (first.sheets?.length ?? 1))) {
      throw new Error('incomplete starting picture');
    }
    const paper = groups.flat();
    if (this.#pace.crowd || scene.strokes.length + paper.length >= LARGE_PICTURE) {
      for (const stroke of paper) stroke.light = true;
    }
    // Keep the visible ink, including the moving pens, until a replacement is ready.
    this.#sheet = undefined;
    if (this.#background) this.#background.view = undefined;
    scene.strokes = assemble(paper, scene.strokes, open, remaining);
    if (this.#boundary) this.#boundary.missing = undefined;
    this.#repaint();
  }

  /**
   * Follows the live feed, files of `every` milliseconds that arrive as the server writes them, each the same for every
   * page so a CDN can share it. The next is open before one ends, and read only then, so nothing is missed or early.
   */
  async #follow(n: number, every: number, signal: AbortSignal, entry?: { start: number; group: number }) {
    const ended = new AbortController();
    let quiet = 0;
    let ahead = 0;
    const stop = () => {
      clearTimeout(quiet);
      clearTimeout(ahead);
      ended.abort();
    };
    signal.addEventListener('abort', stop);
    const heard = () => {
      clearTimeout(quiet);
      quiet = window.setTimeout(stop, QUIET_MS);
    };
    const open = (file: number) => {
      const suffix = entry && file <= entry.start + 1 ? `?join=${entry.start}-${entry.group}`
        : this.#copies > 1 ? `?${Math.floor(this.#copy * this.#copies)}` : '';
      return this.#ask(`live/${file}.bin${suffix}`, ended.signal);
    };
    const [latest, earliest] = ASK_AHEAD_MS;
    try {
      let file = open(n);
      file.catch(() => {});
      const paper = lines(await this.#ask(`start/${n}.bin?paths`, ended.signal));
      const head = await paper.next();
      ended.signal.throwIfAborted();
      if (head.done) throw new Error('empty starting picture');
      const first = JSON.parse(head.value) as Replay;
      if (first.sheets && (!first.sheets.length || first.sheets.length > MAX_SHEETS ||
        new Set(first.sheets).size !== first.sheets.length || !first.sheets.every((key) => /^[a-f0-9-]{36}$/.test(key)))) {
        throw new Error('invalid starting picture keys');
      }
      if (this.#boundary?.at !== first.now || this.#boundary.last !== first.lastId) {
        const open = this.#start(first);
        this.#boundary = { at: first.now, last: first.lastId, missing: first.older ? open : undefined };
      }
      const missing = this.#boundary.missing;
      let earlier = missing && this.#earlier(this.#scene, paper, first, missing, ended.signal);
      const advance = () => {
        if (!earlier) return;
        const reader = earlier;
        earlier = undefined;
        void reader.next().then(({ done }) => { if (!done) earlier = reader; }, stop);
      };
      if (!missing || first.sheets) await paper.return();
      else advance();
      heard();
      for (;;) {
        const response = await file;
        ended.signal.throwIfAborted();
        const following = n + 1;
        let next: Promise<Response> | undefined;
        ahead = window.setTimeout(() => {
          next = open(following);
          next.catch(() => {});
        }, following * every - latest - Math.random() * (earliest - latest) - this.#serverNow());
        let whole = false;
        for await (const line of lines(response, heard)) {
          ended.signal.throwIfAborted();
          if (line === '{"kind":"end"}') {
            whole = true;
            break;
          }
          this.#clockAttempts = 0;
          // On a slow connection, give the live file time to catch up before
          // asking for older sheets. Open tips already came in the first piece.
          if (this.#receive(line)) advance();
        }
        if (!whole) throw new Error('cut short');
        // A slow join may have buffered this whole file. Ask now, not on a timer
        // that could run after the reader has advanced to another file.
        clearTimeout(ahead);
        this.#stopped = 0;
        file = next ?? open(following);
        n = following;
      }
    } catch (err) {
      if (!signal.aborted && !(err instanceof Busy)) this.#stopped++;
      throw err;
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  }

  #stream() {
    if (!this.#session) return;
    const es = new EventSource(`${this.#opts.api}/stream?since=${this.#lastId}`);
    this.#events = es;
    es.onmessage = (msg) => {
      if (this.#events === es) this.#receive(msg.data);
    };
    es.onerror = () => {
      if (this.#events !== es) return;
      es.close();
      this.#events = undefined;
      this.#reconnect();
    };
  }

  #reconnect(err?: unknown) {
    if (!this.#session) return;
    clearTimeout(this.#retry);
    this.status = { state: 'offline' };
    this.#changed();
    const wait = err instanceof Busy || err instanceof TypeError ? retryIn(this.#clockAttempts++) : RECONNECT_MS;
    this.#retry = window.setTimeout(() => void this.#connect(), wait);
  }

  /** Other visitors' cursors, where playback has got to. */
  get peers(): Peer[] {
    const v = this.#view;
    // Old labels linger briefly after the rush. Don't bring hundreds back for their final second.
    const crowd = this.#pace.crowd || this.#peers.size > MAX_HOVERING + CROWDED;
    const peers: Peer[] = [];
    const limit = this.#expensive >= MISSED_FRAMES ? CROWD_MARKERS / 2 : CROWD_MARKERS;
    let outside = 0;
    for (const [id, p] of this.#peers) {
      const x = v.ox + p.x * v.z;
      const y = v.oy + p.y * v.z;
      if (crowd && (x < 0 || x > this.#size.w || y < 0 || y > this.#size.h) && ++outside > limit / 4) continue;
      peers.push({ id, x, y, size: p.width, color: p.color, drawing: p.drawing });
      if (crowd && peers.length === limit) break;
    }
    return peers;
  }

  /** Calls `fn` on every frame other visitors' cursors move, which is more often than `onChange`. */
  onPeers(fn: () => void): () => void {
    this.#peerListeners.add(fn);
    return () => this.#peerListeners.delete(fn);
  }

  get view(): View {
    return { ...this.#look, width: this.#size.w, height: this.#size.h, home: this.#home };
  }

  /** Calls `fn` on every frame the view moves. */
  onView(fn: (view: View) => void): () => void {
    this.#viewListeners.add(fn);
    return () => this.#viewListeners.delete(fn);
  }

  /** While on, the main button pans instead of drawing. */
  grab(on: boolean) {
    this.#grab = on;
  }

  /** Moves the view smoothly to where it opened, or to the visitor `id`. */
  goTo(id?: string) {
    const peer = id === undefined ? undefined : this.#peers.get(id);
    if (id !== undefined && !peer) return;
    const a = { ...this.#look };
    const b = peer ? { x: peer.x, y: peer.y, zoom: a.zoom } : this.#opening();
    const start = performance.now();
    const ms = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 350;
    cancelAnimationFrame(this.#flight);
    const step = () => {
      const u = ms ? Math.min(1, (performance.now() - start) / ms) : 1;
      const e = 1 - (1 - u) ** 3;
      this.#moveView({ x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e, zoom: a.zoom + (b.zoom - a.zoom) * e });
      if (u < 1) this.#flight = requestAnimationFrame(step);
      else this.#home = !peer;
    };
    step();
  }

  /** The view a page opens with. */
  #opening() {
    const { w, h } = this.#size;
    return { x: 0, y: 0, zoom: this.#opts.roam ? Math.max(0.5, Math.min(1, w / FULL_VIEW.w, h / FULL_VIEW.h)) : 1 };
  }

  #setView() {
    const { w, h } = this.#size;
    const { x, y, zoom } = this.#look;
    this.#view = { ox: w / 2 - x * zoom, oy: h / 2 - y * zoom, z: zoom };
  }

  #moveView(to: { x: number; y: number; zoom: number }) {
    const within = (n: number) => Math.min(EXTENT, Math.max(-EXTENT, n));
    this.#moving = true;
    clearTimeout(this.#settle);
    this.#settle = window.setTimeout(() => {
      this.#moving = false;
      this.#repaint();
    }, SETTLE_MS);
    this.#look = { x: within(to.x), y: within(to.y), zoom: to.zoom };
    this.#home = false;
    this.#setView();
    // The pointer is over another point of the canvas now, and a stroke being drawn goes there.
    if (this.#pen.over && this.#touches.size === 0) this.#moveTo(this.#pen.screen, performance.now());
    this.#repaint();
  }

  /** Pans by this many CSS pixels of the page. */
  #panBy(dx: number, dy: number) {
    cancelAnimationFrame(this.#flight);
    const { x, y, zoom } = this.#look;
    this.#moveView({ x: x + dx / zoom, y: y + dy / zoom, zoom });
  }

  /** Zooms with the canvas's point at `from` on the page going to `at`, which is the same place unless fingers moved. */
  #zoomAt(at: { x: number; y: number }, zoom: number, from = at) {
    cancelAnimationFrame(this.#flight);
    const v = this.#view;
    const { w, h } = this.#size;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    const x = (from.x - v.ox) / v.z;
    const y = (from.y - v.oy) / v.z;
    this.#moveView({ x: x + (w / 2 - at.x) / z, y: y + (h / 2 - at.y) / z, zoom: z });
  }

  #touchDown(e: PointerEvent) {
    const at = this.#at(e);
    this.#canvas.setPointerCapture(e.pointerId);
    this.#touches.set(e.pointerId, at);
    if (this.#touches.size === 1) {
      if (!this.loaded || this.#pen.drawing) return;
      this.#moveTo(at, e.timeStamp);
      this.#waiting = window.setTimeout(() => {
        this.#waiting = 0;
        this.#begin('pointer');
      }, TOUCH_WAIT_MS);
      return;
    }
    clearTimeout(this.#waiting);
    this.#waiting = 0;
    if (this.#pen.drawing === 'pointer') this.#end();
    this.#pinching = true;
  }

  /** The middle of the first two fingers down, and how far apart they are. */
  #fingers() {
    const [a, b] = [...this.#touches.values()];
    return { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2, apart: Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y)) };
  }

  /** Takes a finger's move, unless it is drawing. */
  #touchMove(e: PointerEvent): boolean {
    const at = this.#at(e);
    if (this.#pinching) {
      const before = this.#touches.size > 1 ? this.#fingers() : undefined;
      this.#touches.set(e.pointerId, at);
      if (before) {
        const now = this.#fingers();
        this.#zoomAt(now, (this.#look.zoom * now.apart) / before.apart, before);
      }
      return true;
    }
    this.#touches.set(e.pointerId, at);
    if (!this.#waiting) return this.#pen.drawing !== 'pointer';
    const from = this.#pen.screen;
    if (Math.hypot(at.x - from.x, at.y - from.y) < DRAG_AFTER_PX) return true;
    clearTimeout(this.#waiting);
    this.#waiting = 0;
    this.#begin('pointer');
    return false;
  }

  /** Takes a finger coming up, unless it was drawing. A tap is a dot. */
  #touchUp(e: PointerEvent): boolean {
    this.#touches.delete(e.pointerId);
    if (this.#touches.size === 0) this.#pen.over = false;
    if (this.#pinching) {
      if (this.#touches.size === 0) this.#pinching = false;
      return true;
    }
    if (!this.#waiting) return this.#pen.drawing !== 'pointer';
    clearTimeout(this.#waiting);
    this.#waiting = 0;
    this.#begin('pointer');
    this.#end();
    return true;
  }

  /** The server's clock, now. */
  #serverNow() {
    return clock() - this.#skew;
  }

  #animatePeers(frame: number) {
    this.#peerFrame = 0;
    const moving = this.#play(performance.timeOrigin + frame);
    for (const fn of this.#peerListeners) fn();
    if (moving) this.#peerFrame = requestAnimationFrame((f) => this.#animatePeers(f));
  }

  /** Takes positions of another visitor's pen, each `[x, y, t]` with `t` on their page's clock, as they arrive. */
  #arrive(p: Track, samples: Array<[number, number, number]>) {
    const arrived = clock();
    for (const [x, y, t] of samples) {
      const last = p.path[p.path.length - 1];
      if (last && t <= last.t) continue;
      if (last && t - last.t >= (this.#pace.crowd ? 450 : PAUSE_MS)) p.path.push({ x: last.x, y: last.y, t: t - SET_OFF_MS, rest: true });
      p.path.push({ x, y, t });
      // A later, quicker trip will outlast every slower one it beats. The longest wait works in reverse.
      const trip = arrived - t;
      while (p.trips.length && p.trips.at(-1)![1] >= trip) p.trips.pop();
      p.trips.push([arrived, trip]);
      // Playback between the two positions before this one needs this one, for the turn it takes at the second.
      const n = p.path.length;
      const before = p.path[n - 2]?.rest ? p.path[n - 2] : p.path[n - 3];
      if (before) {
        const need = arrived - before.t;
        while (p.needs.length && p.needs.at(-1)![1] <= need) p.needs.pop();
        p.needs.push([arrived, need]);
      }
    }
    const old = arrived - DELAY_MEMORY_MS;
    while (p.trips.length > 1 && p.trips[0]![0] < old) p.trips.shift();
    while (p.needs.length > 1 && p.needs[0]![0] < old) p.needs.shift();
    p.offset = p.trips[0]![1];
    p.delay = p.needs.length ? (p.needs[0]![1] - p.offset) * DELAY_SCALE + DELAY_MARGIN_MS : DELAY_START_MS;
    if (this.#pace.crowd) {
      p.delay = this.#pace.interval + 130;
      p.recoveringUntil = arrived + DELAY_MEMORY_MS + 2 * this.#pace.interval;
    } else if (arrived < (p.recoveringUntil ?? 0)) p.delay = Math.min(p.delay, 180);
  }

  /**
   * Moves every other visitor's pen to where it was `delay` behind `now`, at a pace within PACE of real time, and
   * says whether any still has positions ahead of it. Idempotent within a frame, so cursors and ink agree.
   */
  #play(now: number): boolean {
    let moving = false;
    if (now === this.#played) {
      for (const p of this.#peers.values()) if (p.s! < p.path[p.path.length - 1]!.t) moving = true;
      return moving;
    }
    this.#played = now;
    for (const p of this.#peers.values()) {
      const target = now - p.offset - p.delay;
      const path = p.path;
      const newest = path[path.length - 1]!.t;
      // The first frame, or the first in a while: a hidden page paints nothing.
      if (p.s === undefined || now - p.at > 250) p.s = target;
      else {
        const catchUp = now < (p.recoveringUntil ?? 0) && target - p.s > 100;
        const pace = catchUp ? 0.5 : PACE;
        const step = (now - p.at) * (1 + pace * Math.max(-1, Math.min(1, (target - p.s) / PACE_OFF_MS)));
        p.s += step * Math.min(1, Math.max(0, newest - p.s) / EASE_MS);
      }
      p.at = now;
      let i = 0;
      while (i + 1 < path.length && path[i + 1]!.t <= p.s) i++;
      // A pen at rest has nothing to show until it moves, so playback can skip ahead to that, or to where it should be.
      const next = path[i + 1];
      if (next?.rest) p.s = Math.max(p.s, Math.min(target, next.t));
      // Stop at the last sample. A fraction of a tenth of a millisecond is smaller than
      // the sampling clock, and easing alone can leave a pen forever a rounding error short.
      if (newest - p.s < 0.1) p.s = newest;
      while (path.length > 3 && path[2]!.t <= p.s) path.shift();
      const at = penAt(path, p.s);
      p.x = at.x;
      p.y = at.y;
      if (p.s < path[path.length - 1]!.t) moving = true;
    }
    return moving;
  }

  setDark(dark: boolean) {
    if (this.#dark !== dark) this.#forgetSheets();
    this.#dark = dark;
    this.#repaint();
  }

  pickColor(next: ColorName) {
    if (this.color === next) return;
    this.color = next;
    this.#emit('color_changed', { color: next });
  }

  pickWidth(next: number) {
    if (!isWidth(next) || this.width === next) return;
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
    this.#leave();
    this.#disconnect();
    clearTimeout(this.#out.timer);
    clearTimeout(this.#pen.cursorTimer);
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
    // A single file can hold more than a window of old frames. Don't let a page
    // catching up on them mistake the age of the file for a difference in clocks.
    const stamp = f.now;
    const fresh = typeof stamp === 'number' && this.#serverNow() - stamp <= STALE_MS;
    if (fresh) {
      this.#skews.push(clock() - stamp);
      if (this.#skews.length > 40) this.#skews.shift();
      this.#skew = Math.min(...this.#skews);
    }
    if (f.kind === 'status') {
      if (f.now !== undefined && f.now < this.#pace.latest) return;
      this.status = { state: 'live', pg: f.pg, kyber: f.kyber, subscribers: f.subscribers };
      this.#pace.status(f, this.#clientId);
      if (f.copies) this.#copies = f.copies;
    } else if (f.kind === 'batch' && f.events) {
      const sentAt = f.sent?.[this.#clientId];
      const batchId = ++this.#batchSeq;
      this.#paths.clear();
      for (const r of f.events) {
        if (r.id <= this.#lastId) continue;
        this.#lastId = r.id;
        const mine = r.client === this.#clientId;
        const rttMs =
          mine && sentAt !== undefined
            ? Math.max(1, Math.round(Date.now() - sentAt))
            : Math.max(1, Math.round(this.#serverNow() - r.at));
        this.log.push({
          id: r.id,
          batchId,
          client: r.client ?? undefined,
          type: r.type,
          data: r.data,
          txid: f.txid,
          rttMs,
        });
        // This page drew its own strokes as it sent them; another visitor's plays on their pen's clock, if it says.
        if (mine && r.type !== 'canvas_cleared' && (r.t === undefined || r.t >= this.#previewFrom)) continue;
        if (r.type === 'canvas_cleared') {
          this.#scene = new Scene();
          if (this.#boundary) this.#boundary.missing = undefined;
          this.#forgetSheets();
        }
        const via = moves(r.data, r.t, r.via);
        const started = this.#scene.apply(r.client ?? 'peer', r.type, r.data, r.at + this.#skew, r.t, via);
        if (mine) continue;
        if (started && r.client && r.t !== undefined) started.peer = r.client;
        if (started && (this.#pace.crowd || this.#expensive >= MISSED_FRAMES)) started.light = true;
        if (this.#pace.crowd && r.client && r.t !== undefined && r.data.x !== undefined) {
          const path = this.#paths.get(r.client) ?? [];
          if (via) for (let i = 0; i < via.length; i += 3) path.push([via[i]!, via[i + 1]!, via[i + 2]!]);
          path.push([+r.data.x, +r.data.y!, r.t]);
          this.#paths.set(r.client, path);
        }
      }
      if (this.log.length > MAX_LOG) this.log = this.log.slice(-MAX_LOG);
      this.#repaint();
    } else if (f.kind === 'cursors' && f.cursors) {
      if (!fresh) return;
      const seen = Date.now();
      for (const [id, x, y, color, width, drawing, got, t, trail, trip] of f.cursors) {
        if (id === this.#clientId) {
          if (typeof trip === 'number') this.#pace.notice(trip);
          continue;
        }
        const peer: Track = this.#peers.get(id) ?? { path: [], timed: false, trips: [], offset: 0, needs: [], delay: DELAY_START_MS, at: 0, x, y, color, width, drawing: false, seen };
        Object.assign(peer, { color, width, drawing: drawing === 1, seen });
        // Each position at the time its page sampled it; until its page has timed one, when the server wrote it. The
        // two clocks can't be ordered against each other, so the first timed position starts the pen's path afresh.
        if (typeof t === 'number') {
          if (!peer.timed) Object.assign(peer, { path: [], timed: true, trips: [], needs: [], s: undefined });
          const path = this.#paths.get(id) ?? [];
          if (trail?.length) for (const [px, py, dt] of trail) path.push([px, py, t + dt]);
          else path.push([x, y, t]);
          this.#arrive(peer, path);
        } else if (!peer.timed) this.#arrive(peer, [[x, y, got ?? f.now ?? this.#serverNow()]]);
        if (peer.path.length > 0) this.#peers.set(id, peer);
      }
      this.#paths.clear();
      if (!this.#peerFrame) this.#peerFrame = requestAnimationFrame((frame) => this.#animatePeers(frame));
    }
    this.#changed();
    return fresh && this.#serverNow() - stamp <= CAUGHT_UP_MS;
  }

  #repaint() {
    if (!this.#frame) this.#frame = requestAnimationFrame((frame) => this.#paint(frame));
  }

  #paint(frame?: number) {
    this.#frame = 0;
    const canvas = this.#canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const crowded = this.#scene.strokes.length > CROWDED_PAPER;
    // A slow page can enlist the worker earlier and paint at CSS resolution. Keep the same view and input.
    if (this.#pace.active < this.#recoverBelow && !crowded) {
      this.#expensive = this.#lastWork = 0;
      this.#recoverBelow = 1;
    } else if (this.#expensive < MISSED_FRAMES && frame !== undefined) {
      const gap = frame - this.#lastWork;
      if (this.#lastWork && gap <= 500) {
        // Eight on-time frames repay one late frame. Don't count a single long stall as a slow page.
        const missed = gap < 20 ? -0.125 : Math.min(3, Math.floor(gap / 20));
        this.#expensive = Math.max(0, this.#expensive + missed);
        if (this.#expensive >= MISSED_FRAMES) {
          // Try full detail again when the room empties or the load has at least halved.
          this.#recoverBelow = Math.max(1, Math.min(CROWDED, Math.ceil(this.#pace.active / 2)));
          for (const [id, s] of this.#scene.pens) if (id !== LOCAL) s.light = true;
        }
      }
      this.#lastWork = frame;
    }
    const device = window.devicePixelRatio || 1;
    const slow = this.#expensive >= MISSED_FRAMES;
    const dpr = slow ? Math.min(device, 1) : device;
    const fallback = slow || this.#pace.crowd || this.#scene.strokes.length >= LARGE_PICTURE
      ? 2 * Math.max(1, dpr) : 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    if (this.#size.w !== rect.width || this.#size.h !== rect.height) {
      this.#size = { w: rect.width, h: rect.height };
      if (this.#home) this.#look = this.#opening();
      this.#setView();
    }
    const { ox, oy, z } = this.#view;
    const shown = `${ox} ${oy} ${z}`;
    if (shown !== this.#shown) {
      this.#shown = shown;
      for (const fn of this.#viewListeners) fn(this.view);
      for (const fn of this.#peerListeners) fn();
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    // On whole device pixels, so a stroke's layers are laid as they were shaped wherever the page has moved.
    const whole = this.#shaped.roam ? Math.round : (n: number) => n;
    ctx.setTransform(dpr * z, 0, 0, dpr * z, whole(dpr * ox), whole(dpr * oy));
    const now = Date.now();
    const fading = this.#scene.prune(now, this.#background);
    // Other visitors' pens to this frame, the same frame their cursors are drawn at.
    this.#play(frame === undefined ? clock() : performance.timeOrigin + frame);
    const large = this.#scene.strokes.length >= BUSY_STROKES;
    if (large || (!this.#moving && this.#sheet && this.#sharpen(ctx, now))) this.#sheet = undefined;
    this.#shaped.stretch = this.#moving;
    if (this.#sheet || (this.#moving && !large)) {
      this.#dropBackground();
      this.#laySheet(ctx, now);
    } else if (this.#session && large) {
      this.#layBackground(ctx, now, fallback);
    } else this.#dropBackground();
    if (this.#background && (this.#pace.active >= BUSY_PENS || slow)) {
      this.#wet ??= new WetInk(this.#canRefresh && !this.#wetFailed, () => this.#repaint(), () => { this.#wetFailed = true; });
    } else {
      this.#wet?.dispose();
      this.#wet = undefined;
    }
    const live = this.#wet?.begin(ctx, now, this.#dark, fallback);
    const named = live && this.#peerListeners.size && this.#pace.crowd
      ? new Set(this.peers.map((p) => p.id)) : undefined;
    const own = crowded ? this.#scene.pens.get(LOCAL) : undefined;
    const lift = crowded ? Math.min(0.8, 1 - CROWDED_PAPER / this.#scene.strokes.length) : 0;
    let playing = this.#wet?.showing ?? false;
    for (const s of this.#scene.foreground ?? this.#scene.strokes) {
      if (this.#sheet?.strokes.has(s)) continue;
      const direct = s.peer !== undefined && this.#wet?.named?.has(s.peer);
      if (this.#wet && s.light && !direct && !live && !s.ended) {
        playing = true;
        continue;
      }
      const pen = s.peer === undefined ? undefined : this.#peers.get(s.peer);
      const shown = pen?.s === undefined ? s.points : played(s, pen);
      if (shown === undefined) {
        playing = true;
        continue;
      }
      if (shown !== s.points) playing = true;
      else if (s.ended) s.peer = undefined;
      if (this.#wet && s.light) {
        if (live && (s.peer === undefined ? !s.ended : !named?.has(s.peer))) live.strokes.push({ ...s, points: shown });
        if (direct) paintStroke(ctx, this.#shaped, s, shown, this.#dark, now - s.born, alphaAt(s, now));
        // Show the picture just prepared on the next frame, including dots that went straight to paper.
        playing = true;
      } else {
        const left = crowded ? (this.#mine.get(s) ?? 0) - now : 0;
        const amount = s === own ? lift : left > 0 ? lift * Math.min(1, left / 500) : 0;
        paintStroke(ctx, this.#shaped, s, shown, this.#dark, now - s.born, alphaAt(s, now), amount);
        if (left > 0) {
          playing = true;
          continue;
        }
      }
      // A stroke may finish while a refresh is in flight. Show it now, on top of this picture and the next.
      const bg = this.#background;
      if (bg && s.ended && s.peer === undefined) {
        this.#addTo(bg, s, bg.painting ? bg.top : undefined);
        this.#scene.foreground?.delete(s);
        if (this.#canRefresh || bg.painting) bg.added.push(s);
      }
    }
    this.#scene.direct = this.#background ? 0 : this.#scene.strokes.length;
    if (live) this.#wet!.submit(canvas, live, named);
    // Keep individual shapes through a pan or zoom until the view settles.
    if (!this.#sheet) forgetUnpainted(this.#shaped);
    ctx.globalAlpha = 1;
    const empty = this.#scene.strokes.length === 0;
    if (empty !== this.empty) {
      this.empty = empty;
      this.#changed();
    }
    if (fading || playing || (this.#sheet && !this.#moving)) this.#repaint();
    else if (frame && !this.#frame && this.#lastWork === frame) {
      // A display refresh with nothing to draw is a pause in the input, not a dropped frame.
      this.#idleFrame = requestAnimationFrame(() => {
        if (!this.#frame && this.#lastWork === frame) this.#lastWork = 0;
      });
    }
  }

  #forgetSheets() {
    this.#sheet = undefined;
    this.#wet?.dispose();
    this.#wet = undefined;
    this.#dropBackground();
  }

  #dropBackground() {
    this.#scene.foreground = undefined;
    this.#background?.worker?.terminate();
    this.#background = undefined;
  }

  /** A stroke still playing must stay on top, even if its last point has already arrived. */
  #addTo(sheet: Sheet, stroke: Stroke, overlay?: CanvasRenderingContext2D) {
    if (!stroke.ended || stroke.peer !== undefined) return;
    const at = overlay ? Date.now() : sheet.at;
    paintStroke(overlay ?? sheet.ctx, this.#shaped, stroke, stroke.points, this.#dark, at - stroke.born, alphaAt(stroke, at));
    sheet.strokes.add(stroke);
  }

  /** As the ink dries, have the worker paint it again, never more than one picture at a time. */
  #layBackground(ctx: CanvasRenderingContext2D, now: number, fallback: number) {
    const t = ctx.getTransform();
    // Keep the last picture through pans and changes of drawing speed, even mid-refresh.
    const pad = this.#opts.roam ? Math.round(ctx.canvas.width / 6) : 0;
    const width = ctx.canvas.width + 2 * pad, height = ctx.canvas.height + 2 * pad;
    const x = t.e + pad, y = t.f + pad;
    const ratio = this.#canRefresh ? 1 : fallback;
    const view = `${width} ${height} ${ratio}`;
    let bg = this.#background;
    if (!bg || view !== bg.view) {
      const previous = bg;
      this.#dropBackground();
      const onto = ctx.canvas.ownerDocument.createElement('canvas').getContext('2d')!;
      Object.assign(onto.canvas, { width: Math.ceil(width / ratio), height: Math.ceil(height / ratio) });
      onto.setTransform(t.a / ratio, 0, 0, t.d / ratio, x / ratio, y / ratio);
      bg = this.#background = { ctx: onto, strokes: new Set(), at: now, view, added: [], painting: false };
      if (previous) {
        this.#showPaper(onto, previous);
        bg.ready = previous.ready;
      }
      // Keep the few strokes painted directly last time until the first worker picture arrives.
      this.#scene.foreground = new Set();
      let direct = this.#scene.direct;
      for (const s of this.#scene.strokes) {
        if (!s.ended || s.peer !== undefined || (this.#mine.get(s) ?? 0) > now) this.#scene.foreground.add(s);
        else if (direct > 0) {
          this.#addTo(bg, s);
          bg.ready = true;
        } else bg.strokes.add(s);
        direct--;
      }
      if (this.#canRefresh) this.#refresh(bg, { width, height, scale: t.a, x, y, dark: this.#dark, at: now, strokes: [...bg.strokes] });
      else if (previous || bg.ready) bg.at = 0; // Paint the new snapshot behind this one, not over it.
      else bg.next = { ctx: onto, at: now, strokes: [...bg.strokes].values() };
    }
    const last = bg.ctx.getTransform();
    // Browsers may round the transform to single precision.
    const moved = !this.#moving && (Math.abs(last.a - t.a / ratio) > 1e-5 ||
      Math.abs(last.e - x / ratio) > 0.01 || Math.abs(last.f - y / ratio) > 0.01);
    if (!this.#canRefresh) {
      this.#drySlice(bg, now, { a: t.a / ratio, e: x / ratio, f: y / ratio }, moved);
    } else if (!bg.painting && (moved || now - bg.at >= REFRESH_MS)) {
      this.#refresh(bg, { width, height, scale: t.a, x, y, dark: this.#dark, at: now, strokes: bg.added });
    }
    this.#showPaper(ctx, bg);
  }

  #showPaper(ctx: CanvasRenderingContext2D, bg: Background) {
    project(ctx, bg.ctx.canvas, bg.ctx.getTransform());
    if (bg.painting && bg.top && bg.added.length) project(ctx, bg.top.canvas, bg.top.getTransform());
  }

  /** Paint new ink above a refresh, then fold it in when the whole picture is ready. */
  #overlay(bg: Background, width: number, height: number, { a, e, f }: Projection) {
    const top = bg.top ??= bg.ctx.canvas.ownerDocument.createElement('canvas').getContext('2d')!;
    if (top.canvas.width !== width || top.canvas.height !== height) Object.assign(top.canvas, { width, height });
    top.resetTransform();
    top.clearRect(0, 0, width, height);
    top.setTransform(a, 0, 0, a, e, f);
  }

  /** Without a worker, refresh a snapshot a few milliseconds at a time. Walking the live set could
   * take forever if new strokes arrived faster than we could paint them. */
  #drySlice(bg: Background, now: number, view: Projection, moved: boolean) {
    if (!bg.next) {
      if (!moved && now - bg.at < 1000) return;
      const { width, height, ownerDocument } = bg.ctx.canvas;
      const ctx = ownerDocument.createElement('canvas').getContext('2d')!;
      Object.assign(ctx.canvas, { width, height });
      ctx.setTransform(view.a, 0, 0, view.a, view.e, view.f);
      this.#overlay(bg, width, height, view);
      bg.painting = true;
      bg.next = { ctx, at: now, strokes: [...bg.strokes].values() };
    }
    const { ctx, at, strokes } = bg.next;
    const until = performance.now() + 3;
    let left = 48;
    do {
      const item = strokes.next();
      if (item.done) {
        if (bg.top && bg.added.length) {
          ctx.save();
          ctx.resetTransform();
          ctx.drawImage(bg.top.canvas, 0, 0);
          ctx.restore();
          bg.added.length = 0;
        }
        bg.painting = false;
        bg.ctx = ctx;
        bg.at = now;
        bg.next = undefined;
        if (moved) this.#repaint();
        return;
      }
      const s = item.value;
      if (now - s.born < LIFETIME_MS) paintStroke(ctx, this.#shaped, s, s.points, this.#dark, at - s.born, alphaAt(s, at));
    } while (--left && performance.now() < until);
    this.#repaint();
  }

  #refresh(bg: Background, picture: Refresh) {
    const failed = () => {
      if (this.#background !== bg || bg.view === undefined) return;
      // The browser may have OffscreenCanvas but not 2D in a worker, or refuse the worker script.
      this.#canRefresh = false;
      bg.worker?.terminate();
      bg.view = undefined;
      this.#repaint();
    };
    try {
      // On a full canvas paint the latest strokes first, then the whole minute, including any intervening additions.
      picture.quick = !bg.worker && !bg.ready;
      const preview = picture.quick && picture.strokes.length > 2 * CROWDED_PAPER;
      const worker = bg.worker ??= new Worker(new URL('./paper.ts', import.meta.url), { type: 'module' });
      worker.onerror = failed;
      worker.onmessage = ({ data: image }: MessageEvent<ImageBitmap>) => {
        try {
          if (this.#background !== bg || bg.view === undefined) return;
          const { ctx, strokes } = bg;
          ctx.save();
          ctx.resetTransform();
          ctx.clearRect(0, 0, picture.width, picture.height);
          ctx.drawImage(image, 0, 0);
          if (bg.top && bg.added.length) ctx.drawImage(bg.top.canvas, 0, 0);
          ctx.restore();
          ctx.setTransform(picture.scale, 0, 0, picture.scale, picture.x, picture.y);
          bg.at = preview ? 0 : Date.now();
          bg.ready = true;
          if (preview) bg.added = [...strokes];
          bg.painting = false;
          this.#repaint();
        } finally {
          image.close();
        }
      };
      this.#overlay(bg, picture.width, picture.height, { a: picture.scale, e: picture.x, f: picture.y });
      bg.painting = true;
      if (!preview && picture.strokes.length > 2 * CROWDED_PAPER) {
        // A structured clone of a minute of points can stall input even when a worker will paint it.
        let i = 0;
        const pump = () => {
          if (this.#background !== bg || bg.view === undefined) return;
          const end = Math.min(i + 1200, picture.strokes.length);
          const more = end < picture.strokes.length;
          try {
            worker.postMessage({ ...picture, more, strokes: picture.strokes.slice(i, end) });
          } catch {
            failed();
            return;
          }
          i = end;
          if (more) requestAnimationFrame(pump);
        };
        pump();
      } else worker.postMessage(preview ? { ...picture, preview, strokes: picture.strokes.slice(-48) } : picture);
      bg.added = [];
    } catch {
      failed();
    }
  }

  /** Shapes the sheet's strokes at the zoom they are shown at now, for up to SHAPE_MS, and says whether all are. */
  #sharpen(ctx: CanvasRenderingContext2D, now: number): boolean {
    const until = performance.now() + SHAPE_MS;
    const { a } = ctx.getTransform();
    this.#shaped.stretch = false;
    for (const s of this.#sheet!.strokes) {
      const kept = this.#shaped.strokes.get(s);
      if (!kept || kept.view !== undefined || kept.scale === a) continue;
      if (performance.now() > until) return false;
      // Laid with nothing to see: shaping it is the point.
      paintStroke(ctx, this.#shaped, s, s.points, this.#dark, now - s.born, 0);
    }
    return true;
  }

  /**
   * Lays every finished stroke as one picture, painted once on a sheet bigger than the page and moved and stretched
   * with the view. Painted again when the view goes past its edges, or it has aged.
   */
  #laySheet(ctx: CanvasRenderingContext2D, now: number) {
    const { a, e, f } = ctx.getTransform();
    const { width, height } = ctx.canvas;
    const w = Math.ceil(width * SHEET);
    const h = Math.ceil(height * SHEET);
    let sheet = this.#sheet;
    const at = (s: NonNullable<typeof sheet>) => ({ by: a / s.a, x: e - (s.e * a) / s.a, y: f - (s.f * a) / s.a });
    let to = sheet && at(sheet);
    const covers = to && to.x <= 0 && to.y <= 0 && to.x + w * to.by >= width && to.y + h * to.by >= height;
    if (!sheet || !to || !covers || to.by > 2 || (this.#moving && now - sheet.at > SHEET_MS) || sheet.ctx.canvas.width !== w || sheet.ctx.canvas.height !== h) {
      const onto = sheet?.ctx ?? ctx.canvas.ownerDocument.createElement('canvas').getContext('2d')!;
      Object.assign(onto.canvas, { width: w, height: h });
      sheet = this.#sheet = { ctx: onto, strokes: new Set(), a, e: e + Math.round((w - width) / 2), f: f + Math.round((h - height) / 2), at: now };
      onto.setTransform(a, 0, 0, a, sheet.e, sheet.f);
      for (const s of this.#scene.strokes) this.#addTo(sheet, s);
      to = at(sheet);
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(sheet.ctx.canvas, to.x, to.y, w * to.by, h * to.by);
    ctx.restore();
  }

  /** A hidden tab can suspend its timer before the end of a long packet reaches the other pages. */
  #leave() {
    this.#end();
    clearTimeout(this.#out.timer);
    this.#out.timer = 0;
    void this.#flush(true);
  }

  async #flush(leaving = false) {
    const o = this.#out;
    if (o.sending || o.queue.length === 0 || o.timer) return;
    const socket = this.#socket?.readyState === WebSocket.OPEN ? this.#socket : undefined;
    const now = Date.now();
    const wait = leaving ? 0 : this.#pace.wait(now, !socket, o.queue);
    if (wait > 0) {
      o.timer = window.setTimeout(() => {
        o.timer = 0;
        void this.#flush();
      }, wait);
      return;
    }
    const events = this.#pace.packet(o.queue, now);
    o.queue = [];
    if (!events.length) return;
    o.queue = events.slice(PACKET);
    const body = this.#pace.encode(events.slice(0, PACKET), now, this.#clientId);
    if (socket) {
      socket.send(body);
      void this.#flush(leaving);
      return;
    }
    o.sending = true;
    try {
      await fetch(`${this.#opts.api}/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: leaving });
    } catch {
      // the stream's status says the server is gone
    }
    o.sending = false;
    // The page may have left while an earlier post held back the final pen lift.
    void this.#flush(leaving || !this.#session || document.hidden);
  }

  #send(type: string, data: EventData) {
    // Ink arriving behind a hovering pointer can have an earlier deadline than its pending timer.
    if (this.#out.timer && type !== 'cursor_moved' && this.#out.queue.every((e) => e.type === 'cursor_moved')) {
      clearTimeout(this.#out.timer);
      this.#out.timer = 0;
    }
    if (!this.#announced && type !== 'color_changed' && type !== 'width_changed') {
      this.#announced = true;
      if (this.color !== 'purple') this.#out.queue.push({ type: 'color_changed', data: { color: this.color } });
      if (this.width !== 8) this.#out.queue.push({ type: 'width_changed', data: { width: this.width } });
    }
    this.#out.queue.push({ type, data });
    void this.#flush();
  }

  /** Draws an event of this page's own at once, and sends it. */
  #emit(type: DrawEventType, data: EventData) {
    const stamp = Date.now();
    if (type === 'drag_ended') {
      const s = this.#scene.pens.get(LOCAL);
      if (s) this.#mine.set(s, stamp + 2300);
    }
    this.#scene.apply(LOCAL, type, data, stamp, typeof data.t === 'number' ? data.t : undefined);
    this.#repaint();
    this.#send(type, data);
    this.#changed();
  }

  #at(e: { clientX: number; clientY: number }) {
    const r = this.#canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  #moveTo(screen: { x: number; y: number }, stamp: number) {
    const p = this.#pen;
    const v = this.#view;
    const clamp = (n: number) => Math.round(Math.min(EXTENT, Math.max(-EXTENT, n)));
    p.screen = screen;
    p.world = { x: clamp((screen.x - v.ox) / v.z), y: clamp((screen.y - v.oy) / v.z) };
    p.stamp = stamp;
    p.t = sampled(stamp);
    // A thin line can take longer to fill the server's point limit than the whole lifetime of the ink.
    // Join two sections at the same sample, so old ink can fade without taking the moving tip with it.
    if (p.drawing && p.dragging && p.t - p.downT >= LIFETIME_MS / 4) {
      const by = p.drawing;
      this.#end();
      this.#begin(by);
      p.dragging = true;
      p.lastPoint = stamp;
    } else if (p.drawing && !p.dragging && Math.hypot(screen.x - p.downScreen.x, screen.y - p.downScreen.y) >= DRAG_AFTER_PX) {
      p.dragging = true;
      p.lastPoint = stamp;
    } else if (p.dragging && stamp - p.lastPoint >= MOVE_EVERY_MS) {
      // On a fixed grid, so a stroke keeps about MOVE_EVERY_MS of the hand's motion per point.
      p.lastPoint = Math.max(p.lastPoint + MOVE_EVERY_MS, stamp - MOVE_EVERY_MS);
      this.#emit('drag_moved', { ...p.world, t: p.t });
    } else if (p.dragging) {
      // Drawn here at once and sent at the next MOVE_EVERY_MS, so other pages get 30 points a second.
      const own = this.#scene.pens.get(LOCAL);
      const last = own?.points[own.points.length - 1];
      if (own && (last?.x !== p.world.x || last?.y !== p.world.y)) own.points.push({ ...p.world, t: p.t });
      this.#repaint();
    }
    p.unsent = { ...p.world, t: p.t, stamp };
    if (stamp - p.lastCursor >= CURSOR_EVERY_MS) this.#sendCursor();
    else p.cursorTimer ||= window.setTimeout(() => this.#sendCursor(), CURSOR_EVERY_MS);
  }

  /** The pointer's newest position, so the last one before it stops goes out too. */
  #sendCursor() {
    const p = this.#pen;
    clearTimeout(p.cursorTimer);
    p.cursorTimer = 0;
    if (!p.unsent) return;
    const { stamp, ...at } = p.unsent;
    p.unsent = null;
    p.lastCursor = stamp;
    this.#send('cursor_moved', at);
  }

  /** A press starts a stroke at once, so every page and live query sees the pen go down. */
  #begin(by: 'pointer' | 'key') {
    const p = this.#pen;
    this.#previewFrom = Math.min(this.#previewFrom, p.t);
    Object.assign(p, { drawing: by, dragging: false, down: { ...p.world }, downScreen: { ...p.screen }, downT: p.t });
    this.#emit('drag_started', { ...p.down, color: this.color, width: this.width, t: p.downT });
  }

  /** A press that moved DRAG_AFTER_PX ends where the pointer is; one that didn't, where it went down, as a dot. */
  #end() {
    const p = this.#pen;
    if (!p.drawing) return;
    this.#emit('drag_ended', p.dragging ? { ...p.world, t: p.t } : { ...p.down, t: p.downT });
    Object.assign(p, { drawing: null, dragging: false });
  }
}
