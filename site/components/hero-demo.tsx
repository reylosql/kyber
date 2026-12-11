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

interface SwatchSpec {
  name: ColorName;
  label: string;
  dark: [string, string];
  light: [string, string];
}

/** Two-stop tonal gradient per pen color for calligraphic depth. */
const COLORS: SwatchSpec[] = [
  { name: 'purple', label: 'Purple', dark: ['#9933ff', '#d8b4fe'], light: ['#6d28d9', '#a855f7'] },
  { name: 'ink', label: 'Ink', dark: ['#d4d4d8', '#ffffff'], light: ['#18181b', '#52525b'] },
  { name: 'red', label: 'Red', dark: ['#ef4444', '#fca5a5'], light: ['#dc2626', '#f87171'] },
  { name: 'orange', label: 'Orange', dark: ['#f97316', '#fdba74'], light: ['#ea580c', '#fb923c'] },
  { name: 'green', label: 'Green', dark: ['#22c55e', '#86efac'], light: ['#16a34a', '#4ade80'] },
  { name: 'blue', label: 'Blue', dark: ['#0ea5e9', '#7dd3fc'], light: ['#0284c7', '#38bdf8'] },
];

const WIDTHS = [3, 8, 16] as const;
const MOVE_EVERY_MS = 28;
const MAX_EVENTS = 120;
const CURSOR_TTL_MS = 4500;

interface StrokePoint {
  x: number;
  y: number;
  w: number;
}

interface CalligraphicStroke {
  color: ColorName;
  baseWidth: number;
  points: StrokePoint[];
}

interface PeerCursor {
  x: number;
  y: number;
  color: ColorName;
  width: number;
  drawing: boolean;
  lastSeen: number;
  stroke?: CalligraphicStroke;
  lastPointAt: number;
  smoothWidth: number;
}

const Kw = ({ children }: { children: ReactNode }) => <span className="tk-kw">{children}</span>;
const Fn = ({ children }: { children: ReactNode }) => <span className="tk-fn">{children}</span>;
const Str = ({ children }: { children: ReactNode }) => <span className="tk-str">{children}</span>;
const Ty = ({ children }: { children: ReactNode }) => <span className="tk-ty">{children}</span>;
const Cm = ({ children }: { children: ReactNode }) => <span className="tk-cm">{children}</span>;

function swatchStops(name: ColorName, dark: boolean): [string, string] {
  const entry = COLORS.find((c) => c.name === name) ?? COLORS[0]!;
  return dark ? entry.dark : entry.light;
}

function formatData(data: Record<string, number | string>): string {
  const entries = Object.entries(data);
  if (entries.length === 0) return '{}';
  return `{ ${entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? `"${v}"` : v}`).join(', ')} }`;
}

/** Velocity-sensitive calligraphy width: slower strokes lay down more ink, faster strokes taper. */
function calligraphicWidth(base: number, dx: number, dy: number, dtMs: number, prevW: number): number {
  const dist = Math.hypot(dx, dy);
  const speed = dist / Math.max(8, dtMs); // px per ms
  const factor = Math.max(0.45, Math.min(1.22, 1.18 - speed * 0.34));
  const target = Math.max(1.5, base * factor);
  return prevW * 0.65 + target * 0.35;
}

/** Render a smooth calligraphic stroke with subtle tonal gradient along its path. */
function paintStroke(ctx: CanvasRenderingContext2D, stroke: CalligraphicStroke, dark: boolean) {
  const pts = stroke.points;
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
  const span = Math.hypot(last.x - first.x, last.y - first.y);
  let style: string | CanvasGradient = c0;
  if (span > 4) {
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

export interface DemoStatus {
  state: 'connecting' | 'live' | 'offline';
  pg?: string;
  kyber?: string;
  subscribers?: number;
}

export function HeroDemo({ onStatus }: { onStatus?: (status: DemoStatus) => void }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const strokesRef = useRef<CalligraphicStroke[]>([]);
  const activeStrokeRef = useRef<CalligraphicStroke | null>(null);
  const penRef = useRef({
    x: 0,
    y: 0,
    color: 'purple' as ColorName,
    width: 8,
    drawing: false,
    lastPointAt: 0,
    smoothWidth: 8,
  });
  const peersRef = useRef(new Map<string, PeerCursor>());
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
  const [cursorTick, setCursorTick] = useState(0);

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

  const renderCanvas = (dark: boolean) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    for (const s of strokesRef.current) {
      paintStroke(ctx, s, dark);
    }
  };

  useEffect(() => {
    renderCanvas(isDark);
  }, [isDark]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => renderCanvas(document.documentElement.classList.contains('dark')));
    ro.observe(canvas);
    return () => ro.disconnect();
  }, []);

  // Expire idle peer cursors cleanly.
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [k, p] of peersRef.current) {
        if (now - p.lastSeen > CURSOR_TTL_MS) {
          peersRef.current.delete(k);
          changed = true;
        }
      }
      if (changed) setCursorTick((n) => n + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const applyPeerEvent = (peerId: string, row: DrawEventRow, isReplay: boolean) => {
    const now = Date.now();
    const peer: PeerCursor = peersRef.current.get(peerId) ?? {
      x: 0,
      y: 0,
      color: 'purple',
      width: 8,
      drawing: false,
      lastSeen: isReplay ? 0 : now,
      lastPointAt: now,
      smoothWidth: 8,
    };
    if (!isReplay) peer.lastSeen = now;
    peersRef.current.set(peerId, peer);

    const d = row.data;
    if (row.type === 'color_changed' && typeof d.color === 'string') {
      peer.color = d.color as ColorName;
    } else if (row.type === 'width_changed' && typeof d.width === 'number') {
      peer.width = d.width;
      peer.smoothWidth = d.width;
    } else if (row.type === 'drag_started' && typeof d.x === 'number' && typeof d.y === 'number') {
      if (typeof d.color === 'string') peer.color = d.color as ColorName;
      if (typeof d.width === 'number') peer.width = d.width;
      peer.x = d.x;
      peer.y = d.y;
      peer.drawing = true;
      peer.lastPointAt = now;
      peer.smoothWidth = peer.width;
      const stroke: CalligraphicStroke = {
        color: peer.color,
        baseWidth: peer.width,
        points: [{ x: d.x, y: d.y, w: peer.width }],
      };
      peer.stroke = stroke;
      strokesRef.current.push(stroke);
      setHasDrawn(true);
    } else if (row.type === 'cursor_moved' && typeof d.x === 'number' && typeof d.y === 'number') {
      if (peer.drawing && peer.stroke) {
        const dt = now - peer.lastPointAt;
        const w = calligraphicWidth(peer.width, d.x - peer.x, d.y - peer.y, dt, peer.smoothWidth);
        peer.smoothWidth = w;
        peer.lastPointAt = now;
        peer.stroke.points.push({ x: d.x, y: d.y, w });
      }
      peer.x = d.x;
      peer.y = d.y;
    } else if (row.type === 'drag_ended') {
      peer.drawing = false;
      peer.stroke = undefined;
    } else if (row.type === 'canvas_cleared') {
      strokesRef.current = [];
      peer.stroke = undefined;
      setHasDrawn(false);
    }
  };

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
          events?: Array<{
            row: DrawEventRow;
            txid?: string;
            sentAt?: number;
            clientId?: string;
          }>;
        };

        if (payload.kind === 'status') {
          update({ state: 'live', pg: payload.pg, kyber: payload.kyber, subscribers: payload.subscribers });
        } else if (payload.kind === 'replay' && Array.isArray(payload.events)) {
          strokesRef.current = [];
          for (const item of payload.events) {
            const peerId = item.clientId ?? 'peer';
            applyPeerEvent(peerId, item.row, true);
          }
          renderCanvas(document.documentElement.classList.contains('dark'));
        } else if (payload.kind === 'batch' && Array.isArray(payload.events)) {
          const incoming: DrawEventRow[] = [];
          let peerTouched = false;
          for (const item of payload.events) {
            const rttMs =
              typeof item.sentAt === 'number' && item.clientId === clientIdRef.current
                ? Math.max(1, Date.now() - item.sentAt)
                : undefined;
            incoming.push({ ...item.row, txid: item.txid, rttMs });
            if (item.clientId && item.clientId !== clientIdRef.current) {
              applyPeerEvent(item.clientId, item.row, false);
              peerTouched = true;
            }
          }
          if (incoming.length > 0) {
            setEvents((prev) => [...prev, ...incoming].slice(-MAX_EVENTS));
          }
          if (peerTouched) {
            renderCanvas(document.documentElement.classList.contains('dark'));
            setCursorTick((n) => n + 1);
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
    const now = performance.now();
    const pen = penRef.current;
    pen.x = p.x;
    pen.y = p.y;
    pen.drawing = true;
    pen.lastPointAt = now;
    pen.smoothWidth = pen.width;

    const stroke: CalligraphicStroke = {
      color: pen.color,
      baseWidth: pen.width,
      points: [{ x: p.x, y: p.y, w: pen.width }],
    };
    activeStrokeRef.current = stroke;
    strokesRef.current.push(stroke);
    setHasDrawn(true);
    renderCanvas(document.documentElement.classList.contains('dark'));
    emit('drag_started', { x: p.x, y: p.y, color: pen.color, width: pen.width });
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = pointOf(e);
    const pen = penRef.current;
    if (pen.drawing && activeStrokeRef.current) {
      const now = performance.now();
      const dt = now - pen.lastPointAt;
      const w = calligraphicWidth(pen.width, p.x - pen.x, p.y - pen.y, dt, pen.smoothWidth);
      pen.smoothWidth = w;
      pen.lastPointAt = now;
      activeStrokeRef.current.points.push({ x: p.x, y: p.y, w });
      renderCanvas(document.documentElement.classList.contains('dark'));
    }
    pen.x = p.x;
    pen.y = p.y;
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
    activeStrokeRef.current = null;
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
    penRef.current.smoothWidth = next;
    setWidth(next);
    emit('width_changed', { width: next });
  };

  const clearCanvas = () => {
    strokesRef.current = [];
    activeStrokeRef.current = null;
    renderCanvas(isDark);
    setHasDrawn(false);
    emit('canvas_cleared', {});
  };

  const [activeHex] = swatchStops(color, isDark);
  const now = Date.now();
  const visiblePeers = Array.from(peersRef.current.entries()).filter(([, p]) => now - p.lastSeen <= CURSOR_TTL_MS);
  void cursorTick;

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
                {COLORS.map((c) => {
                  const [c0, c1] = isDark ? c.dark : c.light;
                  return (
                    <button
                      key={c.name}
                      type="button"
                      className="kd-swatch"
                      title={c.label}
                      aria-label={c.label}
                      aria-pressed={color === c.name}
                      style={{ '--swatch': c0, '--swatch-end': c1 } as React.CSSProperties}
                      onClick={() => pickColor(c.name)}
                    />
                  );
                })}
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

            {/* Live shared peer cursors sized and colored to each visitor's pen */}
            {visiblePeers.map(([id, peer]) => {
              const [c0] = swatchStops(peer.color, isDark);
              const size = Math.max(8, peer.width + 2);
              return (
                <span
                  key={id}
                  className="kd-peer-cursor"
                  data-drawing={peer.drawing || undefined}
                  aria-hidden="true"
                  style={{
                    transform: `translate(${peer.x - size / 2}px, ${peer.y - size / 2}px)`,
                    width: `${size}px`,
                    height: `${size}px`,
                    background: c0,
                  }}
                />
              );
            })}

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
                    ? `# demo_draw_events${status.subscribers && status.subscribers > 1 ? ` · ${status.subscribers} tabs` : ''}`
                    : ''}
                </span>
              </div>
              {status.state === 'offline' ? (
                <div className="kd-empty">
                  Demo Postgres backend is offline. Start <code>node site/server/demo.ts</code> against a Postgres
                  database with <code>CREATE EXTENSION kyber</code> to stream live commits.
                </div>
              ) : events.length === 0 ? (
                <div className="kd-empty">
                  Waiting for commits on <code>demo_draw_events</code>… draw on the left or open a second tab.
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
