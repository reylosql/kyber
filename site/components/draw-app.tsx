import { useEffect, useRef } from 'react';
import { COLORS, WIDTHS, WORLD, swatchStops, useSharedCanvas } from './shared-canvas.ts';
import './draw-app.css';

/**
 * The shared canvas at /draw, fitted to the window: the homepage hero's drawing (`shared-canvas.ts`), full size.
 * A click logs `clicked`, and a drag `drag_started`, its points as `drag_moved` and `drag_ended`, each a row of
 * `events` that `draw/watch.ts` prints as it is committed. Holding D over the canvas draws as the main button does,
 * from wherever the pointer is.
 */
export function DrawApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const api =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEMO_API?.replace(/\/$/, '') ??
    '/api/demo';
  const { color, width, pickColor, pickWidth, pointer, press, release, peers } = useSharedCanvas({ api, canvasRef, dark: false });

  // Holding D draws from the pointer, as the main button does; letting go, or leaving the window, ends the stroke.
  // The docs' theme toggle is also D, and its transition takes the pointer from the canvas: so this page claims D in
  // the capture phase, before that listener, which leaves a key whose default is prevented alone.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'KeyD' || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      if (!e.repeat) press();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'KeyD') release();
    };
    addEventListener('keydown', down, true);
    addEventListener('keyup', up);
    addEventListener('blur', release);
    return () => {
      removeEventListener('keydown', down, true);
      removeEventListener('keyup', up);
      removeEventListener('blur', release);
    };
  });

  // A click leaves focus on the page, not on the button: a button that kept it would wear the browser's focus ring
  // the moment D is pressed. Tab still focuses the buttons.
  const keepFocus = (e: React.PointerEvent) => e.preventDefault();

  return (
    <div className="kdraw">
      <div className="kdraw-app" style={{ aspectRatio: `${WORLD.w} / ${WORLD.h}` }}>
        <div className="kdraw-bar">
          <div className="kdraw-group">
            {COLORS.map((c) => (
              <button
                key={c.name}
                type="button"
                className="kdraw-swatch"
                data-color={c.name}
                title={c.label}
                aria-pressed={color === c.name}
                style={{ '--c': c.light[0] } as React.CSSProperties}
                onPointerDown={keepFocus}
                onClick={() => pickColor(c.name)}
              />
            ))}
          </div>
          <div className="kdraw-group" style={{ '--pen': swatchStops(color, false)[0] } as React.CSSProperties}>
            {WIDTHS.map((w) => (
              <button key={w} type="button" className="kdraw-size" data-width={w} title={`${w}px`} aria-pressed={width === w} onPointerDown={keepFocus} onClick={() => pickWidth(w)}>
                <i style={{ width: Math.max(4, w), height: Math.max(4, w) }} />
              </button>
            ))}
          </div>
        </div>
        <canvas ref={canvasRef} {...pointer} />
        {peers.map((peer) => {
          const size = Math.max(8, peer.size + 2);
          return (
            <span
              key={peer.id}
              className="kdraw-peer"
              aria-hidden="true"
              style={{ transform: `translate(${peer.x - size / 2}px, ${peer.y - size / 2}px)`, width: size, height: size, background: swatchStops(peer.color, false)[0] }}
            />
          );
        })}
      </div>
    </div>
  );
}
