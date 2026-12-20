import { useEffect, useState } from 'react';
import { SVG_TEXT_OFFSET, useReducedMotion } from './tokens';

/** Beat 11: Read-your-writes barrier — Save a row, watch commit 758 cross WAL + shared memory, then open awaitTxId gate. */
export function ReadYourWritesBeat() {
  const [stage, setStage] = useState<'idle' | 'inflight' | 'synced'>('idle');
  const [pos, setPos] = useState(0); // 0..1
  const [txid, setTxid] = useState(758);

  useEffect(() => {
    if (stage !== 'inflight') return;
    let raf = 0;
    const start = performance.now();
    const duration = 1100;
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      setPos(p);
      if (p < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        setStage('synced');
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [stage]);

  function triggerSave() {
    if (stage === 'synced') setTxid((t) => t + 1);
    setPos(0);
    setStage('inflight');
  }

  const dotX = 94 + pos * 314;

  return (
    <figure className="hw-fig">
      <div className="hw-stage hw-stage-bare">
        <svg className="hw-svg" viewBox="0 0 580 124" role="img" aria-label="Read-your-writes animation showing commit dot traveling through WAL and shared memory until it unlocks the awaitTxId gate">
          {/* Writer */}
          <rect x="16" y="26" width="78" height="68" rx="10" fill="var(--hw-row-bg)" stroke="var(--hw-row-border)" strokeWidth="1.25" />
          <text x="55" y={60 + SVG_TEXT_OFFSET.twoLineCompactTitle} textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            Write
          </text>
          <text x="55" y={60 + SVG_TEXT_OFFSET.twoLineCompactSub} textAnchor="middle" fontSize="10" fill="var(--hw-commit)">
            xid {txid}
          </text>

          {/* Track: WAL -> Shared memory */}
          <line x1="94" y1="60" x2="408" y2="60" stroke="var(--hw-stage-border)" strokeWidth="2" />
          <text x="176" y="42" textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            WAL decode
          </text>
          <text x="322" y="42" textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            shared memory (0 WAL)
          </text>

          {/* Gate */}
          <rect
            x="408"
            y="24"
            width="10"
            height="72"
            rx="5"
            fill={stage === 'synced' ? 'var(--hw-edit)' : stage === 'inflight' ? 'var(--hw-commit)' : 'var(--hw-row-border)'}
          />
          <text x="413" y="112" textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            awaitTxId({txid})
          </text>

          {/* App UI */}
          <rect
            x="442"
            y="26"
            width="122"
            height="68"
            rx="10"
            fill={stage === 'synced' ? 'var(--hw-edit-soft)' : 'var(--hw-row-bg)'}
            stroke={stage === 'synced' ? 'var(--hw-edit)' : 'var(--hw-row-border)'}
            strokeWidth="1.5"
          />
          <text x="503" y={60 + SVG_TEXT_OFFSET.twoLineCompactTitle} textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            App UI
          </text>
          <text
            x="503"
            y={60 + SVG_TEXT_OFFSET.twoLineCompactSub}
            textAnchor="middle"
            fontSize="10"
            fill={stage === 'synced' ? 'var(--hw-edit)' : stage === 'inflight' ? 'var(--hw-commit)' : 'var(--color-fd-muted-foreground)'}
          >
            {stage === 'idle' ? 'ready' : stage === 'inflight' ? 'holding gate…' : 'synced · 0.4 ms'}
          </text>

          {/* Moving commit/edit dot */}
          {stage !== 'idle' && (
            <circle
              cx={stage === 'synced' ? 413 : dotX}
              cy={60}
              r="8.5"
              fill={stage === 'synced' ? 'var(--hw-edit)' : pos > 0.55 ? 'var(--hw-watch)' : 'var(--hw-commit)'}
            />
          )}
        </svg>

        <div className="hw-bar">
          <button type="button" className="hw-pill-btn" data-primary="true" onClick={triggerSave}>
            {stage === 'inflight' ? 'In flight…' : 'Save a row'}
          </button>
        </div>
      </div>
      <figcaption className="hw-caption">
        {stage === 'idle'
          ? 'Click Save a row to watch awaitTxId() hold until your commit arrives.'
          : stage === 'inflight'
            ? `Waiting for xid ${txid} to cross WAL and shared memory — never flashes stale.`
            : `xid ${txid} landed — gate unlocked and UI updated cleanly.`}
      </figcaption>
    </figure>
  );
}

/** Beat 12a: Shared fan-out — drag from 1 to 500 viewers while Postgres still runs 1 query. */
export function SharedFanoutBeat() {
  const reduced = useReducedMotion();
  const [viewers, setViewers] = useState(120);
  const [pulse, setPulse] = useState(0);

  useEffect(() => {
    if (reduced) return;
    let raf = 0;
    let start = performance.now();
    const tick = (now: number) => {
      const p = ((now - start) % 1600) / 1600;
      setPulse(p);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [reduced]);

  // Draw up to 72 visible dots scaled smoothly from viewer count (1..500).
  const shownDots = viewers <= 24 ? viewers : Math.min(72, Math.round(24 + ((viewers - 24) / 476) * 48));
  const cols = Math.ceil(Math.sqrt(shownDots * 1.4));
  const rows = Math.ceil(shownDots / cols);

  return (
    <figure className="hw-fig">
      <div className="hw-stage hw-stage-bare">
        <svg className="hw-svg" viewBox="0 0 580 156" role="img" aria-label={`One Postgres query execution fanning out to ${viewers} connected viewers`}>
          {/* Single Postgres query node */}
          <rect x="24" y="42" width="128" height="72" rx="10" fill="var(--hw-watch-soft)" stroke="var(--hw-watch)" strokeWidth="1.5" />
          <text x="88" y={78 + SVG_TEXT_OFFSET.twoLineTitle} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            1 query run
          </text>
          <text x="88" y={78 + SVG_TEXT_OFFSET.twoLineSub} textAnchor="middle" fontSize="10" fill="var(--hw-watch-fg)">
            1 shared edit
          </text>

          {/* Fan-out guide beams */}
          {[-42, -21, 0, 21, 42].map((dy, idx) => (
            <line
              key={idx}
              x1="152"
              y1="78"
              x2="322"
              y2={78 + dy}
              stroke="var(--hw-watch-ring)"
              strokeWidth="1.25"
              opacity={0.45}
            />
          ))}

          {/* Animated pulse dots traveling out along beams */}
          {!reduced &&
            [-42, -21, 0, 21, 42].map((dy, idx) => {
              const px = 152 + pulse * 170;
              const py = 78 + pulse * dy;
              return <circle key={idx} cx={px} cy={py} r="3.5" fill="var(--hw-edit)" opacity={1 - pulse * 0.25} />;
            })}

          {/* Constellation of viewer dots centered symmetrically in [334, 556] (24px right margin) */}
          {Array.from({ length: shownDots }, (_, i) => {
            const c = i % cols;
            const r = Math.floor(i / cols);
            const cellW = Math.min(18, 216 / Math.max(1, cols));
            const cellH = Math.min(18, 112 / Math.max(1, rows));
            const gridW = (cols - 1) * cellW;
            const cx = 445 - gridW / 2 + c * cellW;
            const cy = 78 - ((rows - 1) * cellH) / 2 + r * cellH;
            const lit = pulse > 0.78;
            return (
              <circle
                key={i}
                cx={cx}
                cy={cy}
                r={shownDots > 40 ? 3.5 : 4.5}
                fill={lit ? 'var(--hw-edit)' : 'var(--hw-row-border)'}
              />
            );
          })}
        </svg>

        <div className="hw-bar">
          <div className="hw-slider-wrap">
            <span className="hw-slider-lbl" data-fig="true">1</span>
            <input
              type="range"
              className="hw-range"
              min={1}
              max={500}
              step={1}
              value={viewers}
              onChange={(e) => setViewers(Number(e.target.value))}
              aria-label="Number of connected viewers"
            />
            <span className="hw-slider-lbl">{viewers} viewers</span>
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {viewers} viewer{viewers === 1 ? '' : 's'} watching the same room → still 1 execution and 1 shared body in memory.
      </figcaption>
    </figure>
  );
}

/** Beat 12b: Per-user RLS — click Ada's row or Grace's row; 1 shared plan filters each edit only to its owner. */
export function RlsLensesBeat() {
  const [active, setActive] = useState<'ada' | 'grace'>('ada');

  return (
    <figure className="hw-fig">
      <div className="hw-stage hw-stage-bare">
        <svg className="hw-svg" viewBox="0 0 580 156" role="img" aria-label="One shared Postgres query plan isolating edits between Ada and Grace via row-level security">
          {/* Left: 2 commits */}
          <g style={{ cursor: 'pointer' }} onClick={() => setActive('ada')}>
            <rect
              x="16"
              y="26"
              width="124"
              height="42"
              rx="8"
              fill={active === 'ada' ? 'var(--hw-watch-soft)' : 'var(--hw-row-bg)'}
              stroke={active === 'ada' ? 'var(--hw-watch)' : 'var(--hw-row-border)'}
              strokeWidth="1.5"
            />
            <text x="78" y={47 + SVG_TEXT_OFFSET.oneLineMixed11} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--color-fd-headings)">
              Ada&apos;s row
            </text>
          </g>

          <g style={{ cursor: 'pointer' }} onClick={() => setActive('grace')}>
            <rect
              x="16"
              y="88"
              width="124"
              height="42"
              rx="8"
              fill={active === 'grace' ? 'var(--hw-edit-soft)' : 'var(--hw-row-bg)'}
              stroke={active === 'grace' ? 'var(--hw-edit)' : 'var(--hw-row-border)'}
              strokeWidth="1.5"
            />
            <text x="78" y={109 + SVG_TEXT_OFFSET.oneLineMixed11} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--color-fd-headings)">
              Grace&apos;s row
            </text>
          </g>

          {/* Middle: 1 shared generic plan */}
          <rect x="218" y="34" width="144" height="88" rx="10" fill="var(--hw-row-bg)" stroke="var(--hw-row-border)" strokeWidth="1.5" />
          <text x="290" y={78 + SVG_TEXT_OFFSET.twoLineTitle} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--color-fd-headings)" className="hw-svg-sans">
            1 shared plan
          </text>
          <text x="290" y={78 + SVG_TEXT_OFFSET.twoLineSub} textAnchor="middle" fontSize="10" fill="var(--color-fd-muted-foreground)">
            Postgres RLS
          </text>

          {/* Incoming lines */}
          <line
            x1="140"
            y1="47"
            x2="218"
            y2="66"
            stroke={active === 'ada' ? 'var(--hw-watch)' : 'var(--hw-stage-border)'}
            strokeWidth={active === 'ada' ? 2.25 : 1.25}
          />
          <line
            x1="140"
            y1="109"
            x2="218"
            y2="90"
            stroke={active === 'grace' ? 'var(--hw-edit)' : 'var(--hw-stage-border)'}
            strokeWidth={active === 'grace' ? 2.25 : 1.25}
          />

          {/* Outgoing lines */}
          <line
            x1="362"
            y1="66"
            x2="440"
            y2="47"
            stroke={active === 'ada' ? 'var(--hw-watch)' : 'var(--hw-stage-border)'}
            strokeWidth={active === 'ada' ? 2.25 : 1.25}
          />
          <line
            x1="362"
            y1="90"
            x2="440"
            y2="109"
            stroke={active === 'grace' ? 'var(--hw-edit)' : 'var(--hw-stage-border)'}
            strokeWidth={active === 'grace' ? 2.25 : 1.25}
          />

          {/* Right: 2 users */}
          <rect
            x="440"
            y="26"
            width="124"
            height="42"
            rx="8"
            fill={active === 'ada' ? 'var(--hw-watch-soft)' : 'var(--hw-row-bg)'}
            stroke={active === 'ada' ? 'var(--hw-watch)' : 'var(--hw-row-border)'}
            strokeWidth="1.5"
          />
          <text x="502" y={47 + SVG_TEXT_OFFSET.oneLineMixed11} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--color-fd-headings)">
            {active === 'ada' ? 'Ada · updated' : 'Ada · quiet'}
          </text>

          <rect
            x="440"
            y="88"
            width="124"
            height="42"
            rx="8"
            fill={active === 'grace' ? 'var(--hw-edit-soft)' : 'var(--hw-row-bg)'}
            stroke={active === 'grace' ? 'var(--hw-edit)' : 'var(--hw-row-border)'}
            strokeWidth="1.5"
          />
          <text x="502" y={109 + SVG_TEXT_OFFSET.oneLineMixed11} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--color-fd-headings)">
            {active === 'grace' ? 'Grace · updated' : 'Grace · quiet'}
          </text>
        </svg>

        <div className="hw-bar">
          <div className="hw-seg" role="radiogroup" aria-label="Which user's row changed">
            <button type="button" role="radio" aria-checked={active === 'ada'} data-on={active === 'ada'} onClick={() => setActive('ada')}>
              Edit Ada&apos;s row
            </button>
            <button type="button" role="radio" aria-checked={active === 'grace'} data-on={active === 'grace'} onClick={() => setActive('grace')}>
              Edit Grace&apos;s row
            </button>
          </div>
        </div>
      </div>
      <figcaption className="hw-caption">
        {active === 'ada'
          ? 'Ada’s edit passes through the shared plan to Ada only — Grace receives zero bytes.'
          : 'Grace’s edit passes through the shared plan to Grace only — Ada receives zero bytes.'}
      </figcaption>
    </figure>
  );
}

/** Beat 13: Why now() is refused — a ticking clock writes nothing to WAL. */
export function ClockRefusalBeat() {
  const reduced = useReducedMotion();
  const [angle, setAngle] = useState(0);

  useEffect(() => {
    if (reduced) return;
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      setAngle(((now - start) / 1000) * 60);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [reduced]);

  const rad = ((angle - 90) * Math.PI) / 180;
  const hx = 64 + Math.cos(rad) * 14;
  const hy = 48 + Math.sin(rad) * 14;
  const dotX = 368 + (((angle / 60) % 1.4) / 1.4) * 112;

  return (
    <figure className="hw-fig">
      <div className="hw-stage hw-stage-bare">
        <svg className="hw-svg" viewBox="0 0 580 128" role="img" aria-label="Comparison showing now() ticks with zero WAL commits and is refused, while a fixed timestamp parameter updates cleanly on WAL commits">
          {/* Left: Refused now() */}
          <rect x="14" y="12" width="264" height="104" rx="10" fill="var(--hw-err-soft)" stroke="var(--hw-err)" strokeWidth="1.25" />
          <circle cx="64" cy="48" r="20" fill="var(--color-fd-background)" stroke="var(--hw-err)" strokeWidth="1.5" />
          <line x1="64" y1="48" x2={hx} y2={hy} stroke="var(--hw-err)" strokeWidth="2" strokeLinecap="round" />
          <circle cx="64" cy="48" r="2.25" fill="var(--hw-err)" />
          <line x1="94" y1="48" x2="254" y2="48" stroke="var(--hw-err)" strokeWidth="1.5" strokeDasharray="3 4" opacity="0.55" />
          <text x="174" y="38" textAnchor="middle" fontSize="10" fill="var(--hw-err)">
            0 WAL commits
          </text>
          <text x="146" y="96" textAnchor="middle" fontSize="10.5" fontWeight="600" fill="var(--hw-err)">
            expires_at &gt; now() · Refused
          </text>

          {/* Right: Live $1 */}
          <rect x="302" y="12" width="264" height="104" rx="10" fill="var(--hw-watch-soft)" stroke="var(--hw-watch-ring)" strokeWidth="1.25" />
          <rect x="322" y="32" width="42" height="32" rx="7" fill="var(--color-fd-background)" stroke="var(--hw-watch)" strokeWidth="1.5" />
          <text x="343" y={48 + SVG_TEXT_OFFSET.oneLineFig12} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--hw-watch-fg)">
            $1
          </text>
          <line x1="364" y1="48" x2="486" y2="48" stroke="var(--hw-watch-ring)" strokeWidth="1.75" />
          {!reduced && <circle cx={dotX} cy={48} r="5.5" fill="var(--hw-commit)" />}
          <rect x="486" y="32" width="62" height="32" rx="7" fill="var(--hw-watch)" />
          <text x="517" y={48 + SVG_TEXT_OFFSET.oneLineMixed11} textAnchor="middle" fontSize="11" fontWeight="600" fill="#ffffff" className="hw-svg-sans">
            Live
          </text>
          <text x="434" y="96" textAnchor="middle" fontSize="10.5" fontWeight="600" fill="var(--hw-watch-fg)">
            expires_at &gt; $1 · Accepted
          </text>
        </svg>
      </div>
      <figcaption className="hw-caption">
        Time passing writes nothing to WAL, so Kyber refuses now() upfront instead of letting results go stale.
      </figcaption>
    </figure>
  );
}
