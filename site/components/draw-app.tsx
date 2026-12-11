import { useEffect, useRef, useState } from 'react';
import './draw-app.css';

/**
 * The drawing app at /draw, for recording Kyber's demo. Every click, drag and the points along it,
 * color and width change and clear goes to `/api/draw/events`, which the site's Vite server writes to
 * Postgres as rows of `events` (`server/draw-events.ts`); `draw/watch.ts` prints each one as it is
 * committed. Moving the pointer without drawing logs nothing. Holding D over the canvas draws as the main
 * button does, from wherever the pointer is.
 */

const COLORS = { black: '#1c1917', brown: '#6b4226', red: '#e5484d', orange: '#f76b15', green: '#30a46c', blue: '#0090ff', purple: '#8e4ec6' };
type Color = keyof typeof COLORS;
const WIDTHS = [3, 8, 16];
/** Milliseconds between two "drag_moved" events: 20 a second, so a stroke reads line by line. Moving without drawing logs nothing. */
const MOVE_EVERY = 50;
/** A press logs "drag_started" only once the pointer has moved this far, so a click logs one "clicked" line. */
const DRAG_AFTER = 3;

type DrawEvent = { type: string; data: Record<string, unknown> };

/** Sends events in order, a batch at a time: whatever queued while one request was out goes in the next. */
function useEmit() {
  const state = useRef({ queue: [] as DrawEvent[], sending: false });
  const flush = async () => {
    const s = state.current;
    if (s.sending || !s.queue.length) return;
    s.sending = true;
    const events = s.queue;
    s.queue = [];
    try {
      await fetch('/api/draw/events', { method: 'POST', body: JSON.stringify({ events }) });
    } catch {}
    s.sending = false;
    void flush();
  };
  return (type: string, data: Record<string, unknown>) => {
    state.current.queue.push({ type, data });
    void flush();
  };
}

export function DrawApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [color, setColor] = useState<Color>('black');
  const [width, setWidth] = useState(8);
  const pen = useRef({ x: 0, y: 0, over: false, color: 'black' as Color, width: 8, drawing: null as 'pointer' | 'key' | null, dragging: false, down: { x: 0, y: 0 }, lastMove: 0 });
  const emit = useEmit();

  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d')!;
    const fit = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = devicePixelRatio || 1;
      const keep = canvas.width ? ctx.getImageData(0, 0, canvas.width, canvas.height) : null;
      canvas.width = Math.round(r.width * dpr);
      canvas.height = Math.round(r.height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (keep) ctx.putImageData(keep, 0, 0);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  const ctx = () => canvasRef.current!.getContext('2d')!;
  const at = (e: React.PointerEvent) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: Math.round(e.clientX - r.left), y: Math.round(e.clientY - r.top) };
  };

  /** A stroke starts with a dot at the pen, by the main button or by D. */
  const begin = (by: 'pointer' | 'key') => {
    const p = pen.current;
    Object.assign(p, { drawing: by, dragging: false, down: { x: p.x, y: p.y } });
    const c = ctx();
    c.strokeStyle = c.fillStyle = COLORS[p.color];
    c.lineWidth = p.width;
    c.beginPath();
    c.arc(p.x, p.y, p.width / 2, 0, Math.PI * 2);
    c.fill();
  };
  /** A stroke ends where the pen is: a drag if it moved DRAG_AFTER, else a click. */
  const end = () => {
    const p = pen.current;
    const dragged = p.dragging;
    Object.assign(p, { drawing: null, dragging: false });
    if (dragged) emit('drag_ended', { x: p.x, y: p.y });
    else emit('clicked', p.down);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || pen.current.drawing) return; // only the main button draws: a right-click opens the menu and logs nothing
    e.currentTarget.setPointerCapture(e.pointerId);
    Object.assign(pen.current, at(e));
    begin('pointer');
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = pen.current;
    const to = at(e);
    p.over = true;
    if (p.drawing) {
      const c = ctx();
      c.beginPath();
      c.moveTo(p.x, p.y);
      c.lineTo(to.x, to.y);
      c.stroke();
      if (!p.dragging && Math.hypot(to.x - p.down.x, to.y - p.down.y) >= DRAG_AFTER) {
        p.dragging = true;
        emit('drag_started', p.down);
      }
    }
    Object.assign(p, to);
    if (p.dragging && e.timeStamp - p.lastMove >= MOVE_EVERY) {
      p.lastMove = e.timeStamp;
      emit('drag_moved', to);
    }
  };
  const onPointerEnd = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (pen.current.drawing !== 'pointer') return;
    Object.assign(pen.current, at(e));
    end();
  };
  // Leaving the canvas ends a stroke D started, since the canvas sees no move outside it.
  const onPointerLeave = () => {
    pen.current.over = false;
    if (pen.current.drawing === 'key') end();
  };

  // Holding D draws from the pointer, as the main button does; letting go, or leaving the window, ends the stroke.
  // The docs' theme toggle is also D, and its transition takes the pointer from the canvas: so this page claims D in
  // the capture phase, before that listener, which leaves a key whose default is prevented alone.
  useEffect(() => {
    const isD = (e: KeyboardEvent) => e.code === 'KeyD' && !e.metaKey && !e.ctrlKey && !e.altKey;
    const down = (e: KeyboardEvent) => {
      if (!isD(e)) return;
      e.preventDefault();
      if (e.repeat || !pen.current.over || pen.current.drawing) return;
      begin('key');
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'KeyD' && pen.current.drawing === 'key') end();
    };
    const blur = () => {
      if (pen.current.drawing === 'key') end();
    };
    addEventListener('keydown', down, true);
    addEventListener('keyup', up);
    addEventListener('blur', blur);
    return () => {
      removeEventListener('keydown', down, true);
      removeEventListener('keyup', up);
      removeEventListener('blur', blur);
    };
  });

  const pickColor = (name: Color) => {
    if (pen.current.color === name) return;
    pen.current.color = name;
    setColor(name);
    emit('color_changed', { color: name });
  };
  const pickWidth = (w: number) => {
    if (pen.current.width === w) return;
    pen.current.width = w;
    setWidth(w);
    emit('width_changed', { width: w });
  };
  // A click leaves focus on the canvas's page, not on the button: a button that kept it would wear the browser's focus
  // ring the moment D is pressed. Tab still focuses the buttons.
  const keepFocus = (e: React.PointerEvent) => e.preventDefault();
  const clear = () => {
    const canvas = canvasRef.current!;
    ctx().clearRect(0, 0, canvas.width, canvas.height);
    emit('canvas_cleared', {});
  };

  return (
    <div className="kdraw">
      <div className="kdraw-app">
        <div className="kdraw-bar">
          <div className="kdraw-group">
            {(Object.keys(COLORS) as Color[]).map((name) => (
              <button
                key={name}
                type="button"
                className="kdraw-swatch"
                data-color={name}
                title={name}
                aria-pressed={color === name}
                style={{ '--c': COLORS[name] } as React.CSSProperties}
                onPointerDown={keepFocus}
                onClick={() => pickColor(name)}
              />
            ))}
          </div>
          <div className="kdraw-group" style={{ '--pen': COLORS[color] } as React.CSSProperties}>
            {WIDTHS.map((w) => (
              <button key={w} type="button" className="kdraw-size" data-width={w} title={`${w}px`} aria-pressed={width === w} onPointerDown={keepFocus} onClick={() => pickWidth(w)}>
                <i style={{ width: Math.max(4, w), height: Math.max(4, w) }} />
              </button>
            ))}
          </div>
          <button type="button" className="kdraw-clear" id="clear" onPointerDown={keepFocus} onClick={clear}>
            <span>Clear</span>
          </button>
        </div>
        <canvas
          ref={canvasRef}
          onPointerDown={onPointerDown}
          onPointerEnter={() => (pen.current.over = true)}
          onPointerLeave={onPointerLeave}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        />
      </div>
    </div>
  );
}
