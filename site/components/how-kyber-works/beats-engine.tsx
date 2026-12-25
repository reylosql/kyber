import { useEffect, useState } from 'react';
import { SVG_TEXT_OFFSET, useReducedMotion } from './tokens';

interface WalDot {
  id: number;
  x: number;
  aborted: boolean;
}

/** Beat 6: WAL conveyor belt — committed writes flow into the worker; rolled-back writes vanish at the commit gate. */
export function WalBeltBeat() {
  const reduced = useReducedMotion();
  const [dots, setDots] = useState<WalDot[]>([
    { id: 1, x: 165, aborted: false },
    { id: 2, x: 295, aborted: false },
    { id: 3, x: 425, aborted: false },
  ]);
  const [nextId, setNextId] = useState(4);

  useEffect(() => {
    if (reduced) return;
    let raf = 0;
    let last = performance.now();
    let spawnAcc = 0;
    const step = (now: number) => {
      const dt = Math.min(50, now - last);
      last = now;
      spawnAcc += dt;
      setDots((prev) => {
        const moved = prev
          .map((d) => ({ ...d, x: d.x + dt * 0.085 }))
          .filter((d) => (d.aborted ? d.x < 335 : d.x < 462));
        if (spawnAcc >= 1400) {
          spawnAcc = 0;
          moved.push({ id: Math.random(), x: 138, aborted: false });
        }
        return moved;
      });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [reduced]);

  function dropRollback() {
    setDots((prev) => [...prev, { id: nextId, x: 138, aborted: true }]);
    setNextId((n) => n + 1);
  }

  return (
    <figure className="hw-fig">
      <div className="hw-stage hw-stage-bare">
        <svg className="hw-svg" viewBox="0 0 580 120" role="img" aria-label="WAL stream carrying committed transactions through a commit gate into the Kyber worker while rolled-back transactions vanish at the gate">
          {/* Postgres tables */}
          <rect x="18" y="24" width="116" height="72" rx="10" fill="var(--hw-row-bg)" stroke="var(--hw-row-border)" strokeWidth="1.25" />
          <text x="76" y={60 + SVG_TEXT_OFFSET.twoLineTitle} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            Postgres
          </text>
          <text x="76" y={60 + SVG_TEXT_OFFSET.twoLineSub} textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            writes WAL
          </text>

          {/* WAL track */}
          <line x1="134" y1="60" x2="454" y2="60" stroke="var(--hw-stage-border)" strokeWidth="2" />

          {/* Commit gate */}
          <line x1="322" y1="22" x2="322" y2="98" stroke="var(--hw-watch-ring)" strokeWidth="1.5" strokeDasharray="4 4" />
          <text x="322" y="112" textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            commit gate
          </text>

          {/* Kyber worker */}
          <rect x="454" y="24" width="108" height="72" rx="10" fill="var(--hw-watch-soft)" stroke="var(--hw-watch)" strokeWidth="1.5" />
          <text x="508" y={60 + SVG_TEXT_OFFSET.twoLineTitle} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            Kyber worker
          </text>
          <text x="508" y={60 + SVG_TEXT_OFFSET.twoLineSub} textAnchor="middle" fontSize="10" fill="var(--hw-watch-fg)">
            in-process
          </text>

          {/* Dots moving along WAL */}
          {dots.map((d) => {
            const fading = d.aborted && d.x > 290;
            const opacity = fading ? Math.max(0, 1 - (d.x - 290) / 42) : 1;
            const pastGate = !d.aborted && d.x > 322;
            return (
              <g key={d.id} transform={`translate(${d.x.toFixed(1)}, 60)`} opacity={opacity}>
                <circle
                  r="8"
                  fill={d.aborted ? 'var(--hw-err-soft)' : pastGate ? 'var(--hw-watch)' : 'var(--hw-commit)'}
                  stroke={d.aborted ? 'var(--hw-err)' : 'none'}
                  strokeWidth={d.aborted ? '1.75' : '0'}
                  strokeDasharray={d.aborted ? '3 2' : undefined}
                />
              </g>
            );
          })}
        </svg>

        <div className="hw-bar">
          <button type="button" className="hw-pill-btn" onClick={dropRollback}>
            Rollback a write
          </button>
        </div>
      </div>
      <figcaption className="hw-caption">
        Committed writes cross straight into the worker; rolled-back writes disappear before decoding.
      </figcaption>
    </figure>
  );
}

const HUNDRED = Array.from({ length: 100 }, (_, i) => i);

/** Beat 7: 1,000 active live queries — O(N) linear scan sweeps every square vs. O(1) hash lookup jumps to 1. */
export function HashVsScanBeat() {
  const reduced = useReducedMotion();
  const [indexed, setIndexed] = useState(true);
  const [target, setTarget] = useState(37);
  const [cursor, setCursor] = useState(0);

  useEffect(() => {
    if (reduced) {
      setCursor(target);
      return;
    }
    if (indexed) {
      const id = window.setInterval(() => {
        setTarget((t) => (t * 29 + 17) % 100);
      }, 1350);
      return () => window.clearInterval(id);
    }
    // Linear scan sweeps through all 100 cells one by one.
    setCursor(0);
    const id = window.setInterval(() => {
      setCursor((c) => {
        if (c >= 99) {
          setTarget((t) => (t * 29 + 17) % 100);
          return 0;
        }
        return c + 3;
      });
    }, 45);
    return () => window.clearInterval(id);
  }, [indexed, reduced]);

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        <div className="hw-qgrid" aria-label="100 squares representing 10,000 active live queries">
          {HUNDRED.map((i) => {
            let state: 'hit' | 'scan' | undefined;
            if (indexed) {
              if (i === target) state = 'hit';
            } else {
              if (i === target && cursor >= target) state = 'hit';
              else if (i <= cursor) state = 'scan';
            }
            return <span key={i} className="hw-qcell" data-state={state} />;
          })}
        </div>

        <div className="hw-bar">
          <div className="hw-seg" role="radiogroup" aria-label="Commit matching method">
            <button type="button" role="radio" aria-checked={indexed} data-on={indexed} onClick={() => setIndexed(true)}>
              Hash lookup · O(1)
            </button>
            <button type="button" role="radio" aria-checked={!indexed} data-on={!indexed} onClick={() => setIndexed(false)}>
              Linear scan · O(N)
            </button>
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {indexed
          ? 'At 10,000 live queries: 0.012 ms per commit (jumps straight to 1 bucket).'
          : 'At 10,000 live queries: 2.02 ms per commit — 168× slower scanning every read set.'}
      </figcaption>
    </figure>
  );
}

/** Beat 8: UPDATE changes row #2 from Ada to Grace — old key removes from Ada, new value adds to Grace. */
export function MoveRowBeat() {
  const [owner, setOwner] = useState<'ada' | 'grace'>('ada');
  const [moved, setMoved] = useState(false);

  function toggleMove() {
    setOwner((o) => (o === 'ada' ? 'grace' : 'ada'));
    setMoved(true);
  }

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        <div className="hw-mini-grid">
          <div className="hw-mini-box">
            <div className="hw-mini-head">
              <span>Ada&apos;s slice</span>
              <span style={{ color: moved ? (owner === 'grace' ? 'var(--hw-commit)' : 'var(--hw-edit)') : undefined }}>
                {moved ? (owner === 'grace' ? '− removed #2' : '+ added #2') : ''}
              </span>
            </div>
            <div className="hw-bracket">
              <div className="hw-row-pill" data-static="true" data-in-slice="true">
                <span>#1 ada</span>
              </div>
              {owner === 'ada' && (
                <div className="hw-row-pill" data-static="true" data-flash={moved ? 'edit' : undefined} data-in-slice={!moved}>
                  <span>#2 ada</span>
                  <span className="hw-row-dot" data-on={moved ? 'edit' : 'watch'} />
                </div>
              )}
              <div className="hw-row-pill" data-static="true" data-in-slice="true">
                <span>#5 ada</span>
              </div>
            </div>
          </div>

          <div style={{ textAlign: 'center', font: '500 0.75rem/1.25rem var(--font-code)', color: 'var(--color-fd-muted-foreground)' }}>
            <div>#2</div>
            <div style={{ fontSize: '1.125rem', color: 'var(--hw-watch-fg)' }}>{owner === 'grace' ? '→' : '←'}</div>
          </div>

          <div className="hw-mini-box">
            <div className="hw-mini-head">
              <span>Grace&apos;s slice</span>
              <span style={{ color: moved ? (owner === 'grace' ? 'var(--hw-edit)' : 'var(--hw-commit)') : undefined }}>
                {moved ? (owner === 'grace' ? '+ added #2' : '− removed #2') : ''}
              </span>
            </div>
            <div className="hw-bracket">
              <div className="hw-row-pill" data-static="true" data-in-slice="true">
                <span>#3 grace</span>
              </div>
              {owner === 'grace' && (
                <div className="hw-row-pill" data-static="true" data-flash="edit">
                  <span>#2 grace</span>
                  <span className="hw-row-dot" data-on="edit" />
                </div>
              )}
              <div className="hw-row-pill" data-static="true" data-in-slice="true">
                <span>#6 grace</span>
              </div>
            </div>
          </div>
        </div>

        <div className="hw-bar">
          <button type="button" className="hw-pill-btn" data-primary="true" onClick={toggleMove}>
            {owner === 'ada' ? "UPDATE #2: owner = 'grace'" : "UPDATE #2: owner = 'ada'"}
          </button>
        </div>
      </div>
      <figcaption className="hw-caption">
        {moved
          ? owner === 'grace'
            ? 'Old primary key #2 woke Ada to remove it; new value “grace” woke Grace to add it.'
            : 'Old primary key #2 woke Grace to remove it; new value “ada” woke Ada to add it.'
          : 'Click to reassign row #2 across slices in one commit.'}
      </figcaption>
    </figure>
  );
}

const DELTA_BARS = Array.from({ length: 100 }, (_, i) => i);

/** Beat 9: 1,000-row list — full rerun lights up every row vs. keyed delta probe lights up 1 row. */
export function DeltaProbeBeat() {
  const reduced = useReducedMotion();
  const [probe, setProbe] = useState(true);
  const [rowIdx, setRowIdx] = useState(42);
  const [pulsing, setPulsing] = useState(true);

  useEffect(() => {
    if (reduced) return;
    let off = 0;
    const id = window.setInterval(() => {
      setRowIdx((r) => (r * 37 + 13) % 100);
      setPulsing(true);
      window.clearTimeout(off);
      off = window.setTimeout(() => setPulsing(false), 750);
    }, 1500);
    return () => {
      window.clearInterval(id);
      window.clearTimeout(off);
    };
  }, [reduced]);

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        <div className="hw-dgrid" aria-label="100 bars representing a 1,000-row query result">
          {DELTA_BARS.map((i) => {
            let state: 'probe' | 'full' | undefined;
            if (pulsing || reduced) {
              if (probe) {
                if (i === rowIdx) state = 'probe';
              } else {
                state = i === rowIdx ? 'probe' : 'full';
              }
            }
            return <span key={i} className="hw-dcell" data-state={state} />;
          })}
        </div>

        <div className="hw-bar">
          <div className="hw-seg" role="radiogroup" aria-label="Update strategy">
            <button type="button" role="radio" aria-checked={probe} data-on={probe} onClick={() => setProbe(true)}>
              Keyed probe
            </button>
            <button type="button" role="radio" aria-checked={!probe} data-on={!probe} onClick={() => setProbe(false)}>
              Full rerun
            </button>
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {probe
          ? '1 row probed · 59 µs worker CPU · 0.40 KB sent (10.7× less CPU, 186× less traffic)'
          : '1,000 rows rescanned · 631 µs worker CPU · 75.2 KB full refetch'}
      </figcaption>
    </figure>
  );
}

interface BarItem {
  id: number;
  amount: number;
}

const INIT_BARS: readonly BarItem[] = [
  { id: 1, amount: 120 },
  { id: 2, amount: 250 },
  { id: 3, amount: 480 },
  { id: 4, amount: 90 },
];

/** Beat 10: Moving aggregates — deleting a normal bar updates count/sum in O(1); deleting the MAX rescans the group. */
export function MovingAggregateBeat() {
  const [bars, setBars] = useState<BarItem[]>(() => INIT_BARS.map((b) => ({ ...b })));
  const [scanning, setScanning] = useState(false);
  const [note, setNote] = useState<string>('Click any bar to delete it — watch what happens when you delete the tallest one ($480).');

  const count = bars.length;
  const sum = bars.reduce((a, b) => a + b.amount, 0);
  const max = bars.reduce((a, b) => Math.max(a, b.amount), 0);

  function removeBar(item: BarItem) {
    const rest = bars.filter((b) => b.id !== item.id);
    const lostMax = item.amount === max && !rest.some((b) => b.amount === max);
    setBars(rest);
    if (lostMax) {
      setScanning(true);
      window.setTimeout(() => setScanning(false), 650);
      const nextMax = rest.reduce((a, b) => Math.max(a, b.amount), 0);
      setNote(`Removed current MAX ($${item.amount}) — inverse declined, so Kyber re-scanned just this group (${rest.length} rows) to find $${nextMax}.`);
    } else {
      setNote(`Removed $${item.amount} in 1 step in memory — 0 rows scanned.`);
    }
  }

  function reset() {
    setBars(INIT_BARS.map((b) => ({ ...b })));
    setScanning(false);
    setNote('Click any bar to delete it — watch what happens when you delete the tallest one ($480).');
  }

  const changed = bars.length !== INIT_BARS.length;

  return (
    <figure className="hw-fig">
      <div className="hw-stage">
        <div className="hw-bars-wrap">
          <div className="hw-bars">
            {bars.map((b) => {
              const isMax = b.amount === max;
              const h = Math.max(24, Math.round((b.amount / 480) * 116));
              return (
                <button
                  key={b.id}
                  type="button"
                  className="hw-bar-col"
                  onClick={() => removeBar(b)}
                  aria-label={`Delete $${b.amount} order${isMax ? ' (current maximum)' : ''}`}
                >
                  <span className="hw-bar-val">${b.amount}</span>
                  <span
                    className="hw-bar-rect"
                    style={{ height: `${h}px` }}
                    data-max={isMax}
                    data-scanning={scanning}
                  />
                </button>
              );
            })}
            {bars.length === 0 && (
              <span style={{ font: '400 0.8125rem/1.25rem var(--font-code)', color: 'var(--color-fd-muted-foreground)' }}>
                empty group
              </span>
            )}
          </div>

          <div className="hw-agg-nums">
            <div className="hw-agg-row">
              <span className="hw-agg-k">count(*)</span>
              <span className="hw-agg-v">{count}</span>
            </div>
            <div className="hw-agg-row">
              <span className="hw-agg-k">sum(amount)</span>
              <span className="hw-agg-v">${sum}</span>
            </div>
            <div className="hw-agg-row">
              <span className="hw-agg-k">max(amount)</span>
              <span className="hw-agg-v" style={{ color: scanning ? 'var(--hw-watch-fg)' : undefined }}>
                {count > 0 ? `$${max}` : '—'}
              </span>
            </div>
          </div>
        </div>

        {changed && (
          <div className="hw-bar">
            <button type="button" className="hw-pill-btn" onClick={reset}>
              Reset bars
            </button>
          </div>
        )}
      </div>
      <figcaption className="hw-caption">{note}</figcaption>
    </figure>
  );
}
