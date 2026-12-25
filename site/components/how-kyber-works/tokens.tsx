import { useEffect, useState, type ReactNode } from 'react';
import { Pause, Play } from 'lucide-react';

export type TokenKind = 'row' | 'commit' | 'watch' | 'edit';

/**
 * Optical baseline offsets for SVG <text> in Geist / Geist Mono (Law 7).
 * Measured from canvas metrics on this site: capH = 0.710em, xH = 0.533em, figH = 0.726em.
 * - Single-line mixed-case label centered on box `cy`: baseline = cy + 3 (11px) -> denseOff ~ 0px.
 * - Single-line figure/symbol label centered on box `cy`: baseline = cy + 4.2 (12px) -> denseOff ~ 0px.
 * - Two-line box (12px bold title + 10px mono sub) centered on `cy`: y1 = cy - 5.5, y2 = cy + 12.5
 *   (compact 68px boxes with 11.5px title: -5.25 / +12.75).
 */
export const SVG_TEXT_OFFSET = {
  twoLineTitle: -5.5,
  twoLineSub: 12.5,
  twoLineCompactTitle: -5.25,
  twoLineCompactSub: 12.75,
  oneLineMixed11: 3,
  oneLineFig12: 4.2,
} as const;

/** Color-stable inline noun chip (Sam Rose style) reused identically across prose and visuals. */
export function Tok({ kind, children }: { kind: TokenKind; children: ReactNode }) {
  return (
    <span className={`hw-tok hw-tok-${kind}`}>
      <span className="hw-tok-mark" aria-hidden="true" />
      <span>{children}</span>
    </span>
  );
}

/** Shared reduced-motion hook so auto-running physics respect prefers-reduced-motion. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

export function PlayPauseBtn({
  playing,
  onToggle,
  label,
}: {
  playing: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      className="hw-icon-btn"
      onClick={onToggle}
      aria-label={playing ? `Pause ${label}` : `Play ${label}`}
      title={playing ? 'Pause' : 'Play'}
    >
      {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" style={{ transform: 'translateX(0.5px)' }} />}
    </button>
  );
}
