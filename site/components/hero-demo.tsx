import { useEffect, useRef, useState, type ReactNode } from 'react';
import { COLORS, WIDTHS, swatchStops, useSharedCanvas, type DemoStatus, type EventData } from './shared-canvas.ts';

export type { DemoStatus } from './shared-canvas.ts';

const Kw = ({ children }: { children: ReactNode }) => <span className="tk-kw">{children}</span>;
const Fn = ({ children }: { children: ReactNode }) => <span className="tk-fn">{children}</span>;
const Str = ({ children }: { children: ReactNode }) => <span className="tk-str">{children}</span>;
const Ty = ({ children }: { children: ReactNode }) => <span className="tk-ty">{children}</span>;
const Cm = ({ children }: { children: ReactNode }) => <span className="tk-cm">{children}</span>;

function formatData(data: EventData): string {
  const entries = Object.entries(data);
  if (entries.length === 0) return '{}';
  return `{ ${entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? `"${v}"` : v}`).join(', ')} }`;
}

/** The homepage's view of the shared canvas (`shared-canvas.ts`), beside a terminal printing each commit it makes. */
export function HeroDemo({ onStatus }: { onStatus?: (status: DemoStatus) => void }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<'terminal' | 'watch' | 'query'>('terminal');
  const [isDark, setIsDark] = useState(true);

  const demoApi =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEMO_API?.replace(/\/$/, '') ??
    '/api/demo';
  const { status, log: events, hasStrokes, color, width, pickColor, pickWidth, pointer, peers } = useSharedCanvas({
    api: demoApi,
    canvasRef,
    dark: isDark,
  });

  useEffect(() => {
    const check = () => setIsDark(document.documentElement.classList.contains('dark'));
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    onStatus?.(status);
  }, [status]);

  useEffect(() => {
    const el = logRef.current;
    if (el && tab === 'terminal') el.scrollTop = el.scrollHeight;
  }, [events.length, tab]);

  const [activeHex] = swatchStops(color, isDark);

  return (
    <div className="kd-win kd-draw-win">
      <div className="kd-draw-grid">
        {/* Left pane: writer (canvas with matching header bar & inset floating pen controls) */}
        <section className="kd-draw-pane" aria-label="Drawing canvas">
          <div className="kd-pane-bar">
            <span className="kd-pane-label">
              Canvas <span className="kd-pane-muted">· writes rows via INSERT</span>
            </span>
            <span className="kd-pane-label kd-pane-muted">Strokes fade after 60s</span>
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

            <canvas ref={canvasRef} className="kd-canvas" {...pointer} />

            {/* Live shared peer cursors sized and colored to each visitor's pen */}
            {peers.map((peer) => {
              const [c0] = swatchStops(peer.color, isDark);
              const size = Math.max(8, peer.size + 2);
              return (
                <span
                  key={peer.id}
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

            {!hasStrokes && (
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
                    ? `# events${status.subscribers && status.subscribers > 1 ? ` · ${status.subscribers} tabs` : ''}`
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
                  Waiting for commits on <code>events</code>… draw on the left or open a second tab.
                </div>
              ) : (
                <ol className="kd-draw-lines">
                  {events.map((ev) => (
                    <li key={ev.id} className="kd-draw-line">
                      <span className="kd-ev-tx">{ev.txid ? `#${ev.txid}` : ''}</span>
                      <span className="kd-ev-rtt">{ev.rttMs !== undefined ? `${ev.rttMs}ms` : ''}</span>
                      <span className="kd-kind" data-kind="added">added</span>
                      <span className="kd-ev-type" data-accent={ev.type !== 'drag_moved' || undefined}>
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
                <Str>  select id, type, data from events order by id</Str>{'\n'}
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
                <Kw>create table</Kw> events ({'\n'}
                {'  '}id     <Ty>bigint</Ty> <Kw>generated always as identity primary key</Kw>,{'\n'}
                {'  '}type   <Ty>text</Ty> <Kw>not null</Kw>,{'\n'}
                {'  '}data   <Ty>jsonb</Ty> <Kw>not null</Kw>,{'\n'}
                {'  '}client <Ty>text</Ty>,{'\n'}
                {'  '}at     <Ty>timestamptz</Ty> <Kw>not null default</Kw> clock_timestamp(){'\n'}
                );{'\n'}
                {'\n'}
                <Cm>-- live query watched inside Postgres</Cm>{'\n'}
                <Kw>select</Kw> id, type, data{'\n'}
                <Kw>from</Kw> events{'\n'}
                <Kw>order by</Kw> id;
              </pre>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
