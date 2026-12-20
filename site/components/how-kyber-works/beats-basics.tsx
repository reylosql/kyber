import { useEffect, useState } from 'react';
import { PlayPauseBtn, SVG_TEXT_OFFSET, useReducedMotion } from './tokens';

interface MiniRow {
  id: number;
  owner: 'ada' | 'grace' | 'linus';
  prio: number;
  done: boolean;
}

const BASE_SIX: readonly MiniRow[] = [
  { id: 1, owner: 'ada', prio: 1, done: true },
  { id: 2, owner: 'ada', prio: 2, done: false },
  { id: 3, owner: 'ada', prio: 3, done: false },
  { id: 4, owner: 'grace', prio: 1, done: false },
  { id: 5, owner: 'grace', prio: 2, done: true },
  { id: 6, owner: 'grace', prio: 3, done: false },
];

/** Beat 1: Click any row in Postgres — the database updates, the app stays stale. */
export function ForgetfulSelectBeat() {
  const [rows, setRows] = useState<MiniRow[]>(() => BASE_SIX.map((r) => ({ ...r })));
  const [appSnapshot] = useState<MiniRow[]>(() => BASE_SIX.filter((r) => r.owner === 'ada').map((r) => ({ ...r })));
  const [lastClicked, setLastClicked] = useState<number | null>(null);

  const stale = rows
    .filter((r) => r.owner === 'ada')
    .some((r, i) => r.done !== appSnapshot[i]!.done);

  function flipRow(id: number) {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, done: !r.done } : r)));
    setLastClicked(id);
  }

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        <div className="hw-mini-grid">
          <div className="hw-mini-box">
            <div className="hw-mini-head">
              <span>Postgres · todos</span>
              <span>click a row</span>
            </div>
            {rows.map((r) => (
              <button
                key={r.id}
                type="button"
                className="hw-row-pill"
                data-flash={lastClicked === r.id ? 'commit' : undefined}
                onClick={() => flipRow(r.id)}
              >
                <span>
                  #{r.id} {r.owner}
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                  <span>{r.done ? 'done' : 'open'}</span>
                  <span className="hw-row-dot" data-on={lastClicked === r.id ? 'commit' : undefined} />
                </span>
              </button>
            ))}
          </div>

          <div
            style={{
              textAlign: 'center',
              font: '500 0.75rem/1.25rem var(--font-code)',
              color: 'var(--color-fd-muted-foreground)',
            }}
            aria-hidden="true"
          >
            <div>SELECT once</div>
            <div style={{ fontSize: '1.125rem', opacity: 0.45 }}>→</div>
            <div style={{ fontSize: '0.6875rem', opacity: 0.65 }}>(forgotten)</div>
          </div>

          <div className="hw-mini-box">
            <div className="hw-mini-head">
              <span>App · Ada&apos;s list</span>
              <span style={{ color: stale ? 'var(--hw-commit)' : undefined }}>
                {stale ? 'stale' : 'in sync'}
              </span>
            </div>
            {appSnapshot.map((r) => (
              <div key={r.id} className="hw-row-pill" data-static="true">
                <span>
                  #{r.id} {r.owner}
                </span>
                <span>{r.done ? 'done' : 'open'}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {stale
          ? 'Ada’s row changed in Postgres, but the app never heard about it.'
          : 'Click any row on the left to write a commit.'}
      </figcaption>
    </figure>
  );
}

/** Beat 2: Polling ships the full result over and over even when zero rows changed. */
export function PollingBeat() {
  const reduced = useReducedMotion();
  const [playing, setPlaying] = useState(true);
  const [ms, setMs] = useState(1100);
  const [polls, setPolls] = useState(0);
  const [phase, setPhase] = useState(0); // 0..1 animation progress

  useEffect(() => {
    if (!playing || reduced) return;
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      acc += dt;
      if (acc >= ms) {
        acc %= ms;
        setPolls((n) => n + 1);
      }
      setPhase(acc / ms);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, ms, reduced]);

  // First half: request travels right->left; second half: 3 full rows travel left->right.
  const goingLeft = phase < 0.4;
  const reqX = 430 - (phase / 0.4) * 280;
  const resX = 150 + ((phase - 0.4) / 0.6) * 280;

  return (
    <figure className="hw-fig">
      <div className="hw-stage hw-stage-bare">
        <svg className="hw-svg" viewBox="0 0 580 120" role="img" aria-label="Polling animation showing repeated full-result fetches when zero rows changed">
          {/* Postgres box */}
          <rect x="20" y="20" width="124" height="80" rx="10" fill="var(--hw-row-bg)" stroke="var(--hw-row-border)" strokeWidth="1.25" />
          <text x="82" y={60 + SVG_TEXT_OFFSET.twoLineTitle} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            Postgres
          </text>
          <text x="82" y={60 + SVG_TEXT_OFFSET.twoLineSub} textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            0 commits
          </text>

          {/* App box */}
          <rect x="436" y="20" width="124" height="80" rx="10" fill="var(--hw-row-bg)" stroke="var(--hw-row-border)" strokeWidth="1.25" />
          <text x="498" y={60 + SVG_TEXT_OFFSET.twoLineTitle} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            App
          </text>
          <text x="498" y={60 + SVG_TEXT_OFFSET.twoLineSub} textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            every {(ms / 1000).toFixed(1)}s
          </text>

          {/* Wire lines */}
          <line x1="144" y1="45" x2="436" y2="45" stroke="var(--hw-stage-border)" strokeWidth="1.5" strokeDasharray="3 4" />
          <line x1="144" y1="75" x2="436" y2="75" stroke="var(--hw-stage-border)" strokeWidth="1.5" />

          {/* Outgoing poll dot */}
          {goingLeft && !reduced && (
            <circle cx={reqX} cy={45} r="5" fill="var(--color-fd-muted-foreground)" opacity="0.7" />
          )}

          {/* Returning redundant bundle of 3 full rows */}
          {!goingLeft && !reduced && (
            <g transform={`translate(${resX - 24}, 63)`}>
              <rect x="0" y="0" width="48" height="24" rx="5" fill="var(--hw-commit-soft)" stroke="var(--hw-commit)" strokeWidth="1.25" />
              <rect x="6" y="5" width="36" height="3" rx="1.5" fill="var(--hw-commit)" />
              <rect x="6" y="10.5" width="30" height="3" rx="1.5" fill="var(--hw-commit)" opacity="0.75" />
              <rect x="6" y="16" width="34" height="3" rx="1.5" fill="var(--hw-commit)" opacity="0.55" />
            </g>
          )}
        </svg>

        <div className="hw-bar">
          <PlayPauseBtn playing={playing && !reduced} onToggle={() => setPlaying((p) => !p)} label="polling simulation" />
          <div className="hw-slider-wrap">
            <span className="hw-slider-lbl">slow</span>
            <input
              type="range"
              className="hw-range"
              min={350}
              max={2000}
              step={50}
              value={2350 - ms}
              onChange={(e) => setMs(2350 - Number(e.target.value))}
              aria-label="Polling speed"
            />
            <span className="hw-slider-lbl">fast</span>
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {polls} full refetches · 0 rows changed
      </figcaption>
    </figure>
  );
}

/** Beat 3: Purple watched slice hugs only Ada's 3 rows. Click any row to feel hit vs. miss. */
export function WatchedSliceBeat() {
  const [rows, setRows] = useState<MiniRow[]>(() => BASE_SIX.map((r) => ({ ...r })));
  const [appRows, setAppRows] = useState<MiniRow[]>(() => BASE_SIX.filter((r) => r.owner === 'ada').map((r) => ({ ...r })));
  const [event, setEvent] = useState<{ id: number; hit: boolean } | null>(null);

  function clickRow(row: MiniRow) {
    const nextRows = rows.map((r) => (r.id === row.id ? { ...r, done: !r.done } : r));
    setRows(nextRows);
    const hit = row.owner === 'ada';
    setEvent({ id: row.id, hit });
    if (hit) {
      setAppRows(nextRows.filter((r) => r.owner === 'ada'));
    }
  }

  const adaRows = rows.filter((r) => r.owner === 'ada');
  const graceRows = rows.filter((r) => r.owner === 'grace');

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        <div className="hw-mini-grid">
          <div className="hw-mini-box">
            <div className="hw-mini-head">
              <span>Postgres · todos</span>
              <span>click any row</span>
            </div>
            <div className="hw-bracket">
              {adaRows.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="hw-row-pill"
                  data-in-slice="true"
                  data-flash={event?.id === r.id ? 'edit' : undefined}
                  onClick={() => clickRow(r)}
                >
                  <span>
                    #{r.id} {r.owner}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                    <span>{r.done ? 'done' : 'open'}</span>
                    <span className="hw-row-dot" data-on={event?.id === r.id ? 'edit' : 'watch'} />
                  </span>
                </button>
              ))}
            </div>
            <div className="hw-unbracket">
              {graceRows.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="hw-row-pill"
                  data-dim={event?.id === r.id ? undefined : 'true'}
                  data-flash={event?.id === r.id ? 'commit' : undefined}
                  onClick={() => clickRow(r)}
                >
                  <span>
                    #{r.id} {r.owner}
                  </span>
                  <span>{r.done ? 'done' : 'open'}</span>
                </button>
              ))}
            </div>
          </div>

          <div
            style={{
              textAlign: 'center',
              font: '500 0.75rem/1.25rem var(--font-code)',
              color: event ? (event.hit ? 'var(--hw-edit)' : 'var(--color-fd-muted-foreground)') : 'var(--hw-watch-fg)',
            }}
          >
            <div>{event ? (event.hit ? '1 row edit' : 'skipped') : 'watched'}</div>
            <div style={{ fontSize: '1.125rem' }}>{event ? (event.hit ? '◆→' : '×') : '→'}</div>
          </div>

          <div className="hw-mini-box">
            <div className="hw-mini-head">
              <span>App · Ada&apos;s list</span>
              <span style={{ color: 'var(--hw-edit)' }}>live</span>
            </div>
            {appRows.map((r) => (
              <div
                key={r.id}
                className="hw-row-pill"
                data-static="true"
                data-flash={event?.hit && event.id === r.id ? 'edit' : undefined}
              >
                <span>
                  #{r.id} {r.owner}
                </span>
                <span>{r.done ? 'done' : 'open'}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {event
          ? event.hit
            ? `Row #${event.id} is inside Ada’s slice — one edit delivered immediately.`
            : `Row #${event.id} is outside Ada’s slice — skipped with zero reruns.`
          : 'Click a Grace row below the purple slice, then click an Ada row inside it.'}
      </figcaption>
    </figure>
  );
}

const EIGHT_ROWS: readonly MiniRow[] = [
  { id: 1, owner: 'ada', prio: 1, done: false },
  { id: 4, owner: 'grace', prio: 1, done: false },
  { id: 2, owner: 'ada', prio: 2, done: true },
  { id: 7, owner: 'linus', prio: 1, done: false },
  { id: 5, owner: 'grace', prio: 2, done: false },
  { id: 3, owner: 'ada', prio: 3, done: false },
  { id: 8, owner: 'linus', prio: 2, done: true },
  { id: 6, owner: 'grace', prio: 3, done: false },
];

/** Beat 4: Toggle index ON vs. unfilterable expression OFF — watch the purple slice stretch across the table. */
export function IndexSliceBeat() {
  const reduced = useReducedMotion();
  const [indexed, setIndexed] = useState(true);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (reduced) return;
    const id = window.setInterval(() => setTick((t) => (t + 1) % EIGHT_ROWS.length), 1150);
    return () => window.clearInterval(id);
  }, [reduced]);

  const ordered = indexed
    ? [...EIGHT_ROWS].sort((a, b) => a.owner.localeCompare(b.owner) || a.id - b.id)
    : [...EIGHT_ROWS];
  const activeRow = EIGHT_ROWS[tick]!;
  const woke = !indexed || activeRow.owner === 'ada';

  const adaGroup = ordered.filter((r) => r.owner === 'ada');
  const otherGroup = ordered.filter((r) => r.owner !== 'ada');

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        {indexed ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
            <div className="hw-bracket">
              {adaGroup.map((r) => (
                <div
                  key={r.id}
                  className="hw-row-pill"
                  data-static="true"
                  data-in-slice="true"
                  data-flash={activeRow.id === r.id ? 'edit' : undefined}
                >
                  <span>
                    #{r.id} {r.owner}
                  </span>
                  <span>{activeRow.id === r.id ? 'commit → woke query' : 'in index range'}</span>
                </div>
              ))}
            </div>
            <div className="hw-unbracket">
              {otherGroup.map((r) => (
                <div
                  key={r.id}
                  className="hw-row-pill"
                  data-static="true"
                  data-dim={activeRow.id === r.id ? undefined : 'true'}
                  data-flash={activeRow.id === r.id ? 'commit' : undefined}
                >
                  <span>
                    #{r.id} {r.owner}
                  </span>
                  <span>{activeRow.id === r.id ? 'commit → skipped' : ''}</span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="hw-bracket" data-coarse="true">
            {ordered.map((r) => (
              <div
                key={r.id}
                className="hw-row-pill"
                data-static="true"
                data-flash={activeRow.id === r.id ? 'commit' : undefined}
              >
                <span>
                  #{r.id} {r.owner}
                </span>
                <span>{activeRow.id === r.id ? 'commit → wakes query' : 'whole table watched'}</span>
              </div>
            ))}
          </div>
        )}

        <div className="hw-bar">
          <div className="hw-seg" role="radiogroup" aria-label="Scan precision">
            <button type="button" role="radio" aria-checked={indexed} data-on={indexed} onClick={() => setIndexed(true)}>
              owner = &apos;ada&apos;
            </button>
            <button type="button" role="radio" aria-checked={!indexed} data-on={!indexed} onClick={() => setIndexed(false)}>
              lower(owner) = &apos;ada&apos;
            </button>
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {indexed
          ? `Commit on #${activeRow.id} (${activeRow.owner}) → ${woke ? 'inside slice, wakes query' : 'outside slice, ignored'}`
          : `Commit on #${activeRow.id} (${activeRow.owner}) → unindexable expression forces whole-table tracking`}
      </figcaption>
    </figure>
  );
}

const SIX_PRIOS = [1, 2, 3, 4, 5, 6] as const;

/** Beat 5: ORDER BY priority LIMIT N drops a dashed watermark line behind row N. */
export function LimitWatermarkBeat() {
  const reduced = useReducedMotion();
  const [limit, setLimit] = useState(3);
  const [hitPrio, setHitPrio] = useState<number>(5);

  useEffect(() => {
    if (reduced) return;
    const seq = [5, 2, 6, 4, 1, 5, 3, 6];
    let i = 0;
    const id = window.setInterval(() => {
      i = (i + 1) % seq.length;
      setHitPrio(seq[i]!);
    }, 1150);
    return () => window.clearInterval(id);
  }, [reduced]);

  const above = SIX_PRIOS.filter((p) => p <= limit);
  const below = SIX_PRIOS.filter((p) => p > limit);
  const woke = hitPrio <= limit;

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        <div className="hw-bracket">
          {above.map((p) => (
            <div
              key={p}
              className="hw-row-pill"
              data-static="true"
              data-in-slice="true"
              data-flash={hitPrio === p ? 'edit' : undefined}
            >
              <span>priority {p}</span>
              <span>{hitPrio === p ? 'commit → wakes query' : 'watched'}</span>
            </div>
          ))}
        </div>

        <div className="hw-wm-divider">
          <span>LIMIT {limit} watermark · priority &lt;= {limit}</span>
        </div>

        <div className="hw-unbracket">
          {below.map((p) => (
            <div
              key={p}
              className="hw-row-pill"
              data-static="true"
              data-dim={hitPrio === p ? undefined : 'true'}
              data-flash={hitPrio === p ? 'commit' : undefined}
            >
              <span>priority {p}</span>
              <span>{hitPrio === p ? 'commit → ignored' : 'below watermark'}</span>
            </div>
          ))}
        </div>

        <div className="hw-bar">
          <div className="hw-slider-wrap">
            <span className="hw-slider-lbl" data-caps="true">LIMIT {limit}</span>
            <input
              type="range"
              className="hw-range"
              min={2}
              max={5}
              step={1}
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
              aria-label="LIMIT row count"
            />
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        Commit at priority {hitPrio} → {woke ? 'at or above watermark, wakes query' : 'below watermark, ignored'}
      </figcaption>
    </figure>
  );
}
