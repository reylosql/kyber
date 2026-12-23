/** Reuse both ink layers while the view moves, even when the next picture isn't ready yet. */
import { alphaAt, paintStroke, shapes } from './paint.ts';
import type { Refresh } from './paper.ts';

export type Projection = Pick<DOMMatrix, 'a' | 'e' | 'f'>;

export function project(ctx: CanvasRenderingContext2D, image: ImageBitmap | HTMLCanvasElement, from: Projection) {
  const t = ctx.getTransform();
  const by = t.a / from.a;
  ctx.save();
  ctx.resetTransform();
  ctx.drawImage(image, t.e - from.e * by, t.f - from.f * by, image.width * by, image.height * by);
  ctx.restore();
}

/** The other pens in progress, independent of both the local pen and the much slower finished paper.
 * One picture in flight, never a queue. If the worker fails, paint at half resolution on the page. */
export class WetInk {
  // Paint these pens with their cursors on the page. Change the set only when the matching picture
  // is on screen: moving a pen between layers any sooner can hide it or paint it twice.
  named?: ReadonlySet<string>;
  #nextNames?: ReadonlySet<string>;
  #at = 0;
  #worker?: Worker;
  #painting?: Projection;
  #shown?: { image: ImageBitmap; from: Projection };
  #layer?: CanvasRenderingContext2D;
  #next?: CanvasRenderingContext2D;
  #part?: { picture: Refresh; start: number };
  #failed: () => void;

  constructor(allowed: boolean, repaint: () => void, failed: () => void) {
    this.#failed = () => {
      this.dispose();
      failed();
      repaint();
    };
    if (!allowed) return;
    try {
      const worker = this.#worker = new Worker(new URL('./paper.ts', import.meta.url), { type: 'module', name: 'pens' });
      worker.onmessage = ({ data }: MessageEvent<ImageBitmap>) => {
        if (this.#worker !== worker || !this.#painting) return data.close();
        this.#shown?.image.close();
        this.named = this.#nextNames;
        this.#shown = { image: data, from: this.#painting };
        this.#painting = undefined;
        repaint();
      };
      worker.onerror = () => { if (this.#worker === worker) this.#failed(); };
    } catch {
      this.#failed();
    }
  }

  dispose() {
    this.#nextNames = this.named = undefined;
    this.#worker?.terminate();
    this.#worker = undefined;
    this.#painting = undefined;
    this.#shown?.image.close();
    this.#shown = this.#layer = this.#next = this.#part = undefined;
  }

  /** Repaint until the last picture has been replaced, even when the last pen just lifted. */
  get showing() {
    return !!(this.#part || this.#shown || this.#layer);
  }

  /** Show the last picture; ask for new points only when another can be painted. */
  begin(ctx: CanvasRenderingContext2D, now: number, dark: boolean, fallback: number): Refresh | undefined {
    const part = this.#part;
    if (part) this.#slice(part.picture, part.start);
    if (this.#shown) project(ctx, this.#shown.image, this.#shown.from);
    else if (this.#layer) project(ctx, this.#layer.canvas, this.#layer.getTransform());
    if (part || this.#painting || now - this.#at < (this.#worker ? 32 : 80)) return;
    const t = ctx.getTransform();
    const { width, height } = ctx.canvas;
    // Only the anonymous moving layer pays for new pixels on every refresh of the whole crowd.
    const ratio = this.#worker ? Math.max(1, Math.sqrt(width * height / 1_200_000)) : fallback;
    return { width: Math.ceil(width / ratio), height: Math.ceil(height / ratio), scale: t.a / ratio,
      x: t.e / ratio, y: t.f / ratio, dark, at: now, strokes: [], active: true };
  }

  submit(canvas: HTMLCanvasElement, picture: Refresh, named?: ReadonlySet<string>) {
    this.#nextNames = named;
    const { strokes, scale, x, y, at, width, height } = picture;
    if (!strokes.length) {
      this.named = named;
      this.#shown?.image.close();
      this.#shown = this.#layer = undefined;
      return;
    }
    this.#at = at;
    if (this.#worker) {
      this.#painting = { a: scale, e: x, f: y };
      try {
        this.#worker.postMessage(picture);
      } catch {
        this.#failed();
      }
    } else {
      const ctx = this.#next ??= canvas.ownerDocument.createElement('canvas').getContext('2d')!;
      if (ctx.canvas.width !== width || ctx.canvas.height !== height) Object.assign(ctx.canvas, { width, height });
      ctx.resetTransform();
      ctx.clearRect(0, 0, width, height);
      ctx.setTransform(scale, 0, 0, scale, x, y);
      this.#slice(picture, 0);
    }
  }

  /** Without a worker, leave time for the local pen between pieces. Never show half a crowd. */
  #slice(picture: Refresh, start: number) {
    const { strokes, at, dark } = picture;
    const ctx = this.#next!;
    const shaped = shapes();
    const end = Math.min(start + 128, strokes.length);
    for (let i = start; i < end; i++) {
      const s = strokes[i]!;
      paintStroke(ctx, shaped, s, s.points, dark, at - s.born, alphaAt(s, at));
    }
    if (end < strokes.length) this.#part = { picture, start: end };
    else {
      this.#part = undefined;
      this.#next = this.#layer;
      this.named = this.#nextNames;
      this.#layer = ctx;
    }
  }
}
