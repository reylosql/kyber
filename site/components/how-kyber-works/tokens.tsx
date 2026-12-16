import { useEffect, useState, type ReactNode } from 'react';
import { Pause, Play } from 'lucide-react';

export type TokenKind = 'row' | 'commit' | 'watch' | 'edit';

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
