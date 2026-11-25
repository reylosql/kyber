import { useId } from 'react';

/**
 * Kyber's logo mark: a horizontal overline shaped strictly as a lightsaber handle (hilt only,
 * no blade) with the curved stacked segments of a classic sideways database icon and ~10:1 hilt
 * proportions. Locked to the exact width of Orbitron "Kyber" below it via CSS grid.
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
          <filter id={glowId} x="-40%" y="-160%" width="180%" height="420%" colorInterpolationFilters="sRGB">
            <feGaussianBlur in="SourceAlpha" stdDeviation="2.6" result="near" />
            <feFlood className="saber-bloom-near" />
            <feComposite in2="near" operator="in" result="nearLight" />
            <feGaussianBlur in="SourceAlpha" stdDeviation="6.5" result="far" />
            <feFlood className="saber-bloom-far" />
            <feComposite in2="far" operator="in" result="farLight" />
            <feMerge>
              <feMergeNode in="farLight" />
              <feMergeNode in="nearLight" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
      ) : null}

      {/* Lightsaber hilt shaped as a sideways 3-segment database cylinder (handle only, no blade) */}
      <g className="saber-hilt">
        {/* Left pommel cap: the database cylinder's curved elliptical end-face */}
        <ellipse cx="10" cy="12" rx="7.5" ry="9.5" fill="currentColor" opacity="0.92" />

        {/* Segment 1 (grip barrel): curved sideways-database slice */}
        <path
          d="M22 2.5H62C68 2.5 71.5 6.7 71.5 12C71.5 17.3 68 21.5 62 21.5H22C27.2 19.2 30 15.8 30 12C30 8.2 27.2 4.8 22 2.5Z"
          fill="currentColor"
        />

        {/* Segment 2 (mid barrel): second sideways-database slice */}
        <path
          d="M76.5 2.5H116C122 2.5 125.5 6.7 125.5 12C125.5 17.3 122 21.5 116 21.5H76.5C81.7 19.2 84.5 15.8 84.5 12C84.5 8.2 81.7 4.8 76.5 2.5Z"
          fill="currentColor"
        />

        {/* Segment 3 (kyber crystal chamber): third sideways-database slice with top/bottom rails framing the crystal slot */}
        <path
          d="M130.5 2.5H170C176 2.5 179.5 6.7 179.5 12C179.5 17.3 176 21.5 170 21.5H130.5C135.7 19.2 138.5 15.8 138.5 12C138.5 8.2 135.7 4.8 130.5 2.5ZM144.5 8.2C142.8 8.2 141.5 9.9 141.5 12C141.5 14.1 142.8 15.8 144.5 15.8H167C168.7 15.8 170 14.1 170 12C170 9.9 168.7 8.2 167 8.2H144.5Z"
          fill="currentColor"
          fillRule="evenodd"
        />

        {/* Stepped choke neck */}
        <rect x="184" y="5.5" width="13" height="13" rx="2" fill="currentColor" />

        {/* Emitter guard flange */}
        <rect x="200.5" y="2.5" width="7.5" height="19" rx="2" fill="currentColor" />

        {/* Beveled emitter shroud (classic angled Graflex muzzle, no blade) */}
        <path
          d="M211.5 2.5H238L231.5 7.5H217V16.5H228.5L224 21.5H211.5V2.5Z"
          fill="currentColor"
        />
      </g>

      {/* Glowing lightsaber-blue kyber crystal inside the hilt chamber (no external blade) */}
      <g filter={glow ? `url(#${glowId})` : undefined}>
        <rect x="143" y="9" width="25.5" height="6" rx="3" className="saber-blade" />
        <rect x="145" y="10.8" width="21.5" height="2.4" rx="1.2" className="saber-core" />
        {/* Recessed emitter lens inside the shroud muzzle */}
        <rect x="219" y="9.5" width="7.5" height="5" rx="2" className="saber-blade" />
        <rect x="220.5" y="11" width="4.5" height="2" rx="1" className="saber-core" />
      </g>
    </svg>
  );
}
