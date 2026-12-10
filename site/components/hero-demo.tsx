import { useEffect, useRef, useState } from 'react';

interface DrawEventRow {
  id: number;
  type: 'drag started' | 'cursor moved' | 'drag ended' | 'color changed' | 'width changed' | 'canvas cleared';
  data: Record<string, number | string>;
  txid: number;
}

type ColorName = 'purple' | 'ink' | 'red' | 'orange' | 'green' | 'blue';

const COLORS: { name: ColorName; label: string; dark: string; light: string }[] = [
  { name: 'purple', label: 'Purple', dark: '#b56bff', light: '#7c3aed' },
  { name: 'ink', label: 'Ink', dark: '#f4f4f5', light: '#1c1917' },
  { name: 'red', label: 'Red', dark: '#f87171', light: '#e5484d' },
  { name: 'orange', label: 'Orange', dark: '#fb923c', light: '#f76b15' },
  { name: 'green', label: 'Green', dark: '#4ade80', light: '#30a46c' },
  { name: 'blue', label: 'Blue', dark: '#38bdf8', light: '#0090ff' },
];

const WIDTHS = [3, 8, 16] as const;
const MOVE_EVERY_MS = 28;
const MAX_EVENTS = 120;

interface StrokeSegment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  color: ColorName;
  width: number;
}

function resolveColor(name: ColorName, dark: boolean): string {
  const entry = COLORS.find((c) => c.name === name) ?? COLORS[0]!;
  return dark ? entry.dark : entry.light;
}

function formatData(data: Record<string, number | string>): string {
  const entries = Object.entries(data);
  if (entries.length === 0) return '{}';
  return `{ ${entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? `"${v}"` : v}`).join(', ')} }`;
}

export function HeroDemo() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const segmentsRef = useRef<StrokeSegment[]>([]);
  const penRef = useRef({ x: 0, y: 0, color: 'purple' as ColorName, width: 8, drawing: false });
  const lastMoveRef = useRef(0);
  const nextIdRef = useRef(1);
  const nextTxRef = useRef(742);
  const queueRef = useRef<Array<{ type: DrawEventRow['type']; data: Record<string, number | string> }>>([]);
  const sendingRef = useRef(false);

  const [color, setColor] = useState<ColorName>('purple');
  const [width, setWidth] = useState<number>(8);
  const [events, setEvents] = useState<DrawEventRow[]>([]);
  const [totalEvents, setTotalEvents] = useState(0);
  const [hasDrawn, setHasDrawn] = useState(false);
  const [isDark, setIsDark] = useState(true);
  const [liveConnected, setLiveConnected] = useState(false);

  // Track dark/light theme changes so ink and purple strokes re-render cleanly.
  useEffect(() => {
    const check = () => setIsDark(document.documentElement.classList.contains('dark'));
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  // Redraw strokes on resize or theme switch.
  const redraw = (dark: boolean) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.clearRect(0, 0, rect.width, rect.height);
    for (const s of segmentsRef.current) {
      ctx.strokeStyle = resolveColor(s.color, dark);
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.moveTo(s.x0, s.y0);
      ctx.lineTo(s.x1, s.y1);
      ctx.stroke();
    }
  };

  useEffect(() => {
    redraw(isDark);
  }, [isDark]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => redraw(document.documentElement.classList.contains('dark')));
    ro.observe(canvas);
    return () => ro.disconnect();
  }, []);

  // Optional real Postgres + Kyber SSE backend (active only when configured via VITE_DEMO_API).
  const demoApi = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEMO_API;

  useEffect(() => {
    if (!demoApi) return;
    const es = new EventSource(`${demoApi.replace(/\/$/, '')}/stream`);
    es.onopen = () => setLiveConnected(true);
    es.onerror = () => setLiveConnected(false);
    es.onmessage = (msg) => {
      try {
        const payload = JSON.parse(msg.data) as { kind?: string; row?: DrawEventRow };
        if (payload.kind === 'added' && payload.row) {
          const row = payload.row;
          setEvents((prev) => [...prev.slice(-(MAX_EVENTS - 1)), row]);
          setTotalEvents((n) => n + 1);
        }
      } catch {
        // ignore malformed SSE frames
      }
    };
    return () => es.close();
  }, [demoApi]);

  // Keep the terminal pinned to the newest event as rows stream in.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [events.length]);

  const flushRemote = async () => {
    if (!demoApi || sendingRef.current || queueRef.current.length === 0) return;
    sendingRef.current = true;
    const batch = queueRef.current;
    queueRef.current = [];
    try {
      await fetch(`${demoApi.replace(/\/$/, '')}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: batch }),
      });
    } catch {
      // fall back silently if server is unreachable
    }
    sendingRef.current = false;
    if (queueRef.current.length > 0) void flushRemote();
  };

  const emit = (type: DrawEventRow['type'], data: Record<string, number | string>) => {
    if (demoApi && liveConnected) {
      queueRef.current.push({ type, data });
      void flushRemote();
      return;
    }
    const row: DrawEventRow = {
      id: nextIdRef.current++,
      type,
      data,
      txid: nextTxRef.current++,
    };
    setEvents((prev) => [...prev.slice(-(MAX_EVENTS - 1)), row]);
    setTotalEvents((n) => n + 1);
  };

  const pointOf = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(e.clientX - rect.left),
      y: Math.round(e.clientY - rect.top),
    };
  };

  const drawSegment = (x0: number, y0: number, x1: number, y1: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dark = document.documentElement.classList.contains('dark');
    const c = penRef.current.color;
    const w = penRef.current.width;
    segmentsRef.current.push({ x0, y0, x1, y1, color: c, width: w });
    ctx.strokeStyle = resolveColor(c, dark);
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = pointOf(e);
    penRef.current.x = p.x;
    penRef.current.y = p.y;
    penRef.current.drawing = true;
    setHasDrawn(true);
    drawSegment(p.x, p.y, p.x, p.y);
    emit('drag started', { x: p.x, y: p.y });
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = pointOf(e);
    if (penRef.current.drawing) {
      drawSegment(penRef.current.x, penRef.current.y, p.x, p.y);
    }
    penRef.current.x = p.x;
    penRef.current.y = p.y;
    if (e.timeStamp - lastMoveRef.current >= MOVE_EVERY_MS) {
      lastMoveRef.current = e.timeStamp;
      emit('cursor moved', { x: p.x, y: p.y });
    }
  };

  const onPointerEnd = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!penRef.current.drawing) return;
    const p = pointOf(e);
    penRef.current.x = p.x;
    penRef.current.y = p.y;
    penRef.current.drawing = false;
    emit('drag ended', { x: p.x, y: p.y });
  };

  const pickColor = (next: ColorName) => {
    if (penRef.current.color === next) return;
    penRef.current.color = next;
    setColor(next);
    emit('color changed', { color: next });
  };

  const pickWidth = (next: number) => {
    if (penRef.current.width === next) return;
    penRef.current.width = next;
    setWidth(next);
    emit('width changed', { width: next });
  };

  const clearCanvas = () => {
    segmentsRef.current = [];
    redraw(isDark);
    setHasDrawn(false);
    emit('canvas cleared', {});
  };

  const activeHex = resolveColor(color, isDark);

  return (
    <div className="kd-win kd-draw-win">
      <div className="kd-bar">
        <div className="kd-bar-flow">
          <span>Canvas</span>
          <span className="kd-arrow" aria-hidden="true">→</span>
          <code>INSERT INTO events</code>
          <span className="kd-arrow" aria-hidden="true">→</span>
          <code>sql.watch</code>
        </div>
        <div className="kd-bar-right">
          <span className="kd-live-state" data-live={liveConnected || undefined}>
            <i className="kd-dot" aria-hidden="true" />
            {liveConnected ? 'Live Postgres · shared' : 'Interactive preview'}
          </span>
          <span className="kd-count">{totalEvents} {totalEvents === 1 ? 'event' : 'events'}</span>
        </div>
      </div>

      <div className="kd-draw-grid">
        {/* Left pane: minimalist drawing canvas matching kyber-draw */}
        <section className="kd-draw-pane" aria-label="Drawing canvas">
          <div className="kd-draw-bar">
            <div className="kd-draw-group" role="group" aria-label="Pen color">
              {COLORS.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  className="kd-swatch"
                  title={c.label}
                  aria-label={c.label}
                  aria-pressed={color === c.name}
                  style={{ '--swatch': isDark ? c.dark : c.light } as React.CSSProperties}
                  onClick={() => pickColor(c.name)}
                />
              ))}
            </div>

            <div
              className="kd-draw-group"
              role="group"
              aria-label="Pen width"
              style={{ '--pen': activeHex } as React.CSSProperties}
            >
              {WIDTHS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className="kd-size"
                  title={`${w}px`}
                  aria-label={`${w}px pen`}
                  aria-pressed={width === w}
                  onClick={() => pickWidth(w)}
                >
                  <i style={{ width: `${Math.max(4, w)}px`, height: `${Math.max(4, w)}px` }} />
                </button>
              ))}
            </div>

            <button type="button" className="kd-clear" onClick={clearCanvas}>
              Clear
            </button>
          </div>

          <div className="kd-canvas-wrap">
            <canvas
              ref={canvasRef}
              className="kd-canvas"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerEnd}
              onPointerCancel={onPointerEnd}
            />
            {!hasDrawn && (
              <div className="kd-canvas-hint" aria-hidden="true">
                Draw here to write rows to Postgres
              </div>
            )}
          </div>
        </section>

        {/* Right pane: live watch.ts terminal stream */}
        <section className="kd-col kd-col-events kd-draw-term" aria-label="Live watch.ts output">
          <div className="kd-col-head">
            <span className="kd-col-title">watch.ts</span>
            <code className="kd-col-sub">select type, data from events order by id</code>
          </div>
          <div ref={logRef} className="kd-col-body kd-draw-log" aria-live="polite">
            <div className="kd-term-cmd">
              <span className="tk-dim">$</span> node watch.ts
            </div>
            {events.length === 0 ? (
              <div className="kd-empty">
                Move or draw on the canvas to watch <code>added</code> row events stream in as commits land.
              </div>
            ) : (
              <ol className="kd-draw-lines">
                {events.map((ev) => (
                  <li key={ev.id} className="kd-draw-line">
                    <span className="kd-kind" data-kind="added">added</span>
                    <span className="kd-ev-type" data-accent={ev.type !== 'cursor moved' || undefined}>
                      {ev.type}
                    </span>
                    <span className="kd-ev-data">{formatData(ev.data)}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
          <div className="kd-col-foot kd-draw-foot">
            <span>for await (const e of live) console.log(e.kind, e.row.type, e.row.data)</span>
          </div>
        </section>
      </div>
    </div>
  );
}
