import { useEffect, useRef, useState, type ReactNode } from 'react';

type EventType =
  | 'drag_started'
  | 'cursor_moved'
  | 'drag_ended'
  | 'color_changed'
  | 'width_changed'
  | 'canvas_cleared';

interface DrawEventRow {
  id: number;
  type: EventType;
  data: Record<string, number | string>;
  txid?: string;
  rttMs?: number;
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

const Kw = ({ children }: { children: ReactNode }) => <span className="tk-kw">{children}</span>;
const Fn = ({ children }: { children: ReactNode }) => <span className="tk-fn">{children}</span>;
const Str = ({ children }: { children: ReactNode }) => <span className="tk-str">{children}</span>;
const Ty = ({ children }: { children: ReactNode }) => <span className="tk-ty">{children}</span>;
const Cm = ({ children }: { children: ReactNode }) => <span className="tk-cm">{children}</span>;

function resolveColor(name: ColorName, dark: boolean): string {
  const entry = COLORS.find((c) => c.name === name) ?? COLORS[0]!;
  return dark ? entry.dark : entry.light;
}

function formatData(data: Record<string, number | string>): string {
  const entries = Object.entries(data);
  if (entries.length === 0) return '{}';
  return `{ ${entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? `"${v}"` : v}`).join(', ')} }`;
}

export interface DemoStatus {
  state: 'connecting' | 'live' | 'offline';
  pg?: string;
  kyber?: string;
  subscribers?: number;
}

export function HeroDemo({ onStatus }: { onStatus?: (status: DemoStatus) => void }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const segmentsRef = useRef<StrokeSegment[]>([]);
  const penRef = useRef({ x: 0, y: 0, color: 'purple' as ColorName, width: 8, drawing: false });
  const remotePensRef = useRef(new Map<string, { x: number; y: number; color: ColorName; width: number; drawing: boolean }>());
  const clientIdRef = useRef(`c_${Math.random().toString(36).slice(2, 10)}`);
  const lastMoveRef = useRef(0);
  const queueRef = useRef<Array<{ type: EventType; data: Record<string, number | string> }>>([]);
  const sendingRef = useRef(false);

  const [color, setColor] = useState<ColorName>('purple');
  const [width, setWidth] = useState<number>(8);
  const [tab, setTab] = useState<'terminal' | 'watch' | 'query'>('terminal');
  const [events, setEvents] = useState<DrawEventRow[]>([]);
  const [hasDrawn, setHasDrawn] = useState(false);
  const [isDark, setIsDark] = useState(true);
  const [status, setStatus] = useState<DemoStatus>({ state: 'connecting' });

  const demoApi =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEMO_API?.replace(/\/$/, '') ??
    '/api/demo';

  useEffect(() => {
    const check = () => setIsDark(document.documentElement.classList.contains('dark'));
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  const drawSegment = (x0: number, y0: number, x1: number, y1: number, segColor: ColorName, segWidth: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dark = document.documentElement.classList.contains('dark');
    segmentsRef.current.push({ x0, y0, x1, y1, color: segColor, width: segWidth });
    ctx.strokeStyle = resolveColor(segColor, dark);
    ctx.lineWidth = segWidth;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  };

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

  // Connect to real Postgres + kyber via SSE. Never simulate fake events in the browser.
  useEffect(() => {
    const update = (next: DemoStatus) => {
      setStatus(next);
      onStatus?.(next);
    };

    const es = new EventSource(`${demoApi}/stream`);
    es.onmessage = (msg) => {
      try {
        const payload = JSON.parse(msg.data) as {
          kind?: string;
          pg?: string;
          kyber?: string;
          subscribers?: number;
          row?: DrawEventRow;
          txids?: string[];
          sentAt?: number;
          clientId?: string;
        };
        if (payload.kind === 'status') {
          update({ state: 'live', pg: payload.pg, kyber: payload.kyber, subscribers: payload.subscribers });
        } else if (payload.kind === 'added' && payload.row) {
          const rttMs =
            typeof payload.sentAt === 'number' && payload.clientId === clientIdRef.current
              ? Math.max(1, Date.now() - payload.sentAt)
              : undefined;
          const row: DrawEventRow = {
            ...payload.row,
            txid: payload.txids?.[0],
            rttMs,
          };
          setEvents((prev) => [...prev.slice(-(MAX_EVENTS - 1)), row]);

          // Replay commits from OTHER tabs onto this canvas so multi-tab Postgres sync is visible.
          if (payload.clientId && payload.clientId !== clientIdRef.current) {
            const peer = remotePensRef.current.get(payload.clientId) ?? {
              x: 0,
              y: 0,
              color: 'purple' as ColorName,
              width: 8,
              drawing: false,
            };
            remotePensRef.current.set(payload.clientId, peer);
            const d = payload.row.data;
            if (payload.row.type === 'color_changed' && typeof d.color === 'string') {
              peer.color = d.color as ColorName;
            } else if (payload.row.type === 'width_changed' && typeof d.width === 'number') {
              peer.width = d.width;
            } else if (payload.row.type === 'drag_started' && typeof d.x === 'number' && typeof d.y === 'number') {
              peer.x = d.x;
              peer.y = d.y;
              peer.drawing = true;
              setHasDrawn(true);
              drawSegment(d.x, d.y, d.x, d.y, peer.color, peer.width);
            } else if (payload.row.type === 'cursor_moved' && typeof d.x === 'number' && typeof d.y === 'number') {
              if (peer.drawing) drawSegment(peer.x, peer.y, d.x, d.y, peer.color, peer.width);
              peer.x = d.x;
              peer.y = d.y;
            } else if (payload.row.type === 'drag_ended') {
              peer.drawing = false;
            } else if (payload.row.type === 'canvas_cleared') {
              segmentsRef.current = [];
              redraw(document.documentElement.classList.contains('dark'));
              setHasDrawn(false);
            }
          }
        }
      } catch {
        // ignore malformed frames
      }
    };
    es.onerror = () => {
      update({ state: 'offline' });
    };
    return () => es.close();
  }, [demoApi]);

  useEffect(() => {
    const el = logRef.current;
    if (el && tab === 'terminal') el.scrollTop = el.scrollHeight;
  }, [events.length, tab]);

  const flush = async () => {
    if (sendingRef.current || queueRef.current.length === 0) return;
    sendingRef.current = true;
    const batch = queueRef.current;
    queueRef.current = [];
    try {
      await fetch(`${demoApi}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: batch, sentAt: Date.now(), clientId: clientIdRef.current }),
      });
    } catch {
      // handled by EventSource status
    }
    sendingRef.current = false;
    if (queueRef.current.length > 0) void flush();
  };

  const emit = (type: EventType, data: Record<string, number | string>) => {
    if (status.state !== 'live') return;
    queueRef.current.push({ type, data });
    void flush();
  };

  const pointOf = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(e.clientX - rect.left),
      y: Math.round(e.clientY - rect.top),
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = pointOf(e);
    penRef.current.x = p.x;
    penRef.current.y = p.y;
    penRef.current.drawing = true;
    setHasDrawn(true);
    drawSegment(p.x, p.y, p.x, p.y, penRef.current.color, penRef.current.width);
    emit('drag_started', { x: p.x, y: p.y });
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = pointOf(e);
    if (penRef.current.drawing) {
      drawSegment(penRef.current.x, penRef.current.y, p.x, p.y, penRef.current.color, penRef.current.width);
    }
    penRef.current.x = p.x;
    penRef.current.y = p.y;
    if (e.timeStamp - lastMoveRef.current >= MOVE_EVERY_MS) {
      lastMoveRef.current = e.timeStamp;
      emit('cursor_moved', { x: p.x, y: p.y });
    }
  };

  const onPointerEnd = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!penRef.current.drawing) return;
    const p = pointOf(e);
    penRef.current.x = p.x;
    penRef.current.y = p.y;
    penRef.current.drawing = false;
    emit('drag_ended', { x: p.x, y: p.y });
  };

  const pickColor = (next: ColorName) => {
    if (penRef.current.color === next) return;
    penRef.current.color = next;
    setColor(next);
    emit('color_changed', { color: next });
  };

  const pickWidth = (next: number) => {
    if (penRef.current.width === next) return;
    penRef.current.width = next;
    setWidth(next);
    emit('width_changed', { width: next });
  };

  const clearCanvas = () => {
    segmentsRef.current = [];
    redraw(isDark);
    setHasDrawn(false);
    emit('canvas_cleared', {});
  };

  const activeHex = resolveColor(color, isDark);

  return (
    <div className="kd-win kd-draw-win">
      <div className="kd-draw-grid">
        {/* Left pane: writer (canvas with matching header bar & inset floating pen controls) */}
        <section className="kd-draw-pane" aria-label="Drawing canvas">
          <div className="kd-pane-bar">
            <span className="kd-pane-label">
              Canvas <span className="kd-pane-muted">· writes rows via INSERT</span>
            </span>
            <button type="button" className="kd-tab-btn" onClick={clearCanvas}>
              Clear
            </button>
          </div>

          <div className="kd-canvas-wrap">
            <div className="kd-canvas-tools">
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
            </div>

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
                Draw here to commit rows to Postgres
              </div>
            )}
          </div>
        </section>

        {/* Right pane: live Postgres subscriber (node watch.ts | watch.ts | query.sql) */}
        <section className="kd-col kd-col-events kd-draw-term" aria-label="Live Postgres subscriber">
          <div className="kd-term-tabs" role="tablist" aria-label="Subscriber view">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'terminal'}
              data-state={tab === 'terminal' ? 'active' : undefined}
              onClick={() => setTab('terminal')}
            >
              node watch.ts
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'watch'}
              data-state={tab === 'watch' ? 'active' : undefined}
              onClick={() => setTab('watch')}
            >
              watch.ts
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'query'}
              data-state={tab === 'query' ? 'active' : undefined}
              onClick={() => setTab('query')}
            >
              query.sql
            </button>
          </div>

          {tab === 'terminal' && (
            <div ref={logRef} className="kd-draw-log" aria-live="polite">
              <div className="kd-term-cmd">
                <span className="tk-dim">$</span> node watch.ts{' '}
                <span className="tk-dim">
                  {status.state === 'live'
                    ? `# subscribed to demo_draw_events${status.subscribers && status.subscribers > 1 ? ` (${status.subscribers} tabs)` : ''}`
                    : ''}
                </span>
              </div>
              {status.state === 'offline' ? (
                <div className="kd-empty">
                  Live Postgres demo backend is offline. Start <code>node site/server/demo.ts</code> against a Postgres
                  database with <code>CREATE EXTENSION kyber</code> to stream real commits.
                </div>
              ) : events.length === 0 ? (
                <div className="kd-empty">
                  Waiting for commits on <code>demo_draw_events</code>… draw on the left (or open a second tab).
                </div>
              ) : (
                <ol className="kd-draw-lines">
                  {events.map((ev) => (
                    <li key={ev.id} className="kd-draw-line">
                      <span className="kd-ev-tx">{ev.txid ? `#${ev.txid}` : ''}</span>
                      <span className="kd-ev-rtt">{ev.rttMs !== undefined ? `${ev.rttMs}ms` : ''}</span>
                      <span className="kd-kind" data-kind="added">added</span>
                      <span className="kd-ev-type" data-accent={ev.type !== 'cursor_moved' || undefined}>
                        {ev.type}
                      </span>
                      <span className="kd-ev-data">{formatData(ev.data)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}

          {tab === 'watch' && (
            <div className="kd-draw-code">
              <pre className="kh-code">
                <Kw>import</Kw> postgres <Kw>from</Kw> <Str>&quot;kybersql&quot;</Str>;{'\n'}
                {'\n'}
                <Kw>const</Kw> sql = <Fn>postgres</Fn>(process.env.DATABASE_URL!);{'\n'}
                <Kw>await using</Kw> live = <Kw>await</Kw> sql.<Fn>watch</Fn><Str>`</Str>{'\n'}
                <Str>  select id, type, data from demo_draw_events order by id</Str>{'\n'}
                <Str>`</Str>;{'\n'}
                {'\n'}
                <Kw>for await</Kw> (<Kw>const</Kw> e <Kw>of</Kw> live) {'{'}{'\n'}
                {'  '}console.<Fn>log</Fn>(e.txids[0], e.kind, e.row.type, e.row.data);{'\n'}
                {'}'}
              </pre>
            </div>
          )}

          {tab === 'query' && (
            <div className="kd-draw-code">
              <pre className="kh-code">
                <Cm>-- table written by the canvas</Cm>{'\n'}
                <Kw>create table</Kw> demo_draw_events ({'\n'}
                {'  '}id   <Ty>bigint</Ty> <Kw>generated always as identity primary key</Kw>,{'\n'}
                {'  '}type <Ty>text</Ty> <Kw>not null</Kw>,{'\n'}
                {'  '}data <Ty>jsonb</Ty> <Kw>not null</Kw>{'\n'}
                );{'\n'}
                {'\n'}
                <Cm>-- live query watched inside Postgres</Cm>{'\n'}
                <Kw>select</Kw> id, type, data{'\n'}
                <Kw>from</Kw> demo_draw_events{'\n'}
                <Kw>order by</Kw> id;
              </pre>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
