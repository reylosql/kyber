import { useId } from 'react';

/**
 * Kyber's logo mark: a clean, minimal horizontal overline shaped as a lightsaber handle (hilt
 * only, no blade) whose stacked curved cylinder segments echo a classic sideways database icon.
 * Four bold geometric pieces so the silhouette reads cleanly from 16px nav height to 160px hero.
 */
export function KyberSaber({
  className,
  glow = false,
}: {
  className?: string;
  glow?: boolean;
}) {
  const uid = useId().replace(/:/g, '');
  const glowId = `khilt-glow-${uid}`;

  return (
    <svg
      viewBox="0 0 240 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {glow ? (
        <defs>
          <filter id={glowId} x="-25%" y="-140%" width="150%" height="380%" colorInterpolationFilters="sRGB">
            <feGaussianBlur in="SourceAlpha" stdDeviation="2.4" result="near" />
            <feFlood className="saber-bloom-near" />
            <feComposite in2="near" operator="in" result="nearLight" />
            <feMerge>
              <feMergeNode in="nearLight" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
      ) : null}

      {/* Minimal 4-piece sideways-database lightsaber hilt (no blade) */}
      <g className="saber-hilt">
        {/* Pommel end-cap (curved sideways-database face) */}
        <ellipse cx="11" cy="12" rx="8.5" ry="9.5" fill="currentColor" />
        {/* Grip segment (sideways database band 1) */}
        <path
          d="M25 2.5H98C104.5 2.5 108 6.8 108 12C108 17.2 104.5 21.5 98 21.5H25C30.8 19.2 33.8 15.8 33.8 12C33.8 8.2 30.8 4.8 25 2.5Z"
          fill="currentColor"
        />
        {/* Mid barrel (sideways database band 2) */}
        <path
          d="M114.5 2.5H178C184.5 2.5 188 6.8 188 12C188 17.2 184.5 21.5 178 21.5H114.5C120.3 19.2 123.3 15.8 123.3 12C123.3 8.2 120.3 4.8 114.5 2.5Z"
          fill="currentColor"
        />
        {/* Stepped emitter collar + angled Graflex lip */}
        <path
          d="M196 5H210V2.5H238L230.5 7.5H214.5V16.5H226L221.5 21.5H210V19H196V5Z"
          fill="currentColor"
        />
      </g>

      {/* Subtle kyber accent band inside the emitter collar (no external blade) */}
      <g filter={glow ? `url(#${glowId})` : undefined}>
        <rect x="198" y="8.5" width="9" height="7" rx="2.5" className="saber-blade" />
      </g>
    </svg>
  );
}
