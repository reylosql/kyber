/** A worker for one view. Receive each finished stroke once; reuse its shape as it dries and fades. */
import { alphaAt, forgetUnpainted, paintStroke, shapes, type Stroke } from './paint.ts';
import { LIFETIME_MS } from './world.ts';

export interface Refresh {
  width: number;
  height: number;
  scale: number;
  x: number;
  y: number;
  dark: boolean;
  at: number;
  /** Pens in progress replace their whole picture. Finished strokes are added to the previous ones. */
  active?: boolean;
  /** A partial first picture only. The next one brings the whole history in order. */
  preview?: boolean;
  /** A first look at new paper, never a replacement for full detail already visible. */
  quick?: boolean;
  /** A chunk of the first minute. Wait for the rest before painting. */
  more?: boolean;
  strokes: Stroke[];
}

let sheet: OffscreenCanvas;
let strokes: Stroke[] = [];
const shaped = shapes();

self.onmessage = ({ data }: MessageEvent<Refresh>) => {
  const { width, height, scale, x, y, at, dark } = data;
  if (data.more) {
    strokes.push(...data.strokes);
    return;
  }
  if (!sheet || sheet.width !== width || sheet.height !== height) sheet = new OffscreenCanvas(width, height);
  const ctx = sheet.getContext('2d')!;
  ctx.setTransform(scale, 0, 0, scale, x, y);
  strokes = data.active ? data.strokes : strokes.concat(data.strokes).filter((s) => at - s.born < LIFETIME_MS);
  for (const s of strokes) {
    const brush = data.quick && !s.light ? { ...s, light: true } : s;
    paintStroke(ctx, shaped, brush, s.points, dark, at - s.born, alphaAt(s, at));
  }
  if (data.preview) strokes = [];
  forgetUnpainted(shaped);
  // The transfer leaves a blank canvas for the next picture.
  const image = sheet.transferToImageBitmap();
  self.postMessage(image, { transfer: [image] });
};
