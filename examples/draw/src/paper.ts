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
  strokes: Stroke[];
}

let sheet: OffscreenCanvas;
let strokes: Stroke[] = [];
const shaped = shapes();

self.onmessage = ({ data }: MessageEvent<Refresh>) => {
  const { width, height, scale, x, y, at, dark } = data;
  sheet ??= new OffscreenCanvas(width, height);
  const ctx = sheet.getContext('2d')!;
  ctx.setTransform(scale, 0, 0, scale, x, y);
  strokes = strokes.concat(data.strokes).filter((s) => at - s.born < LIFETIME_MS);
  for (const s of strokes) paintStroke(ctx, shaped, s, s.points, dark, at - s.born, alphaAt(s, at));
  forgetUnpainted(shaped);
  // The transfer leaves a blank canvas for the next picture.
  const image = sheet.transferToImageBitmap();
  self.postMessage(image, { transfer: [image] });
};
