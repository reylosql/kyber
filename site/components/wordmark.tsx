import { useId } from 'react';

/**
 * Kyber's logo mark: a horizontal overline shaped as both a sideways 3-segment database cylinder
 * (the hilt, left) and an ignited blue lightsaber blade (right) with lightsaber proportions.
 * Locked to the exact width of the Orbitron "Kyber" wordmark directly beneath it via CSS grid.
 */
export function KyberSaber({
  className,
  glow = false,
}: {
  className?: string;
  glow?: boolean;
}) {
  const uid = useId().replace(/:/g, '');
  const glowId = `ksaber-glow-${uid}`;
  const coreId = `ksaber-core-${uid}`;

  return (
    <svg
      viewBox="0 0 240 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {glow ? (
        <defs>
          <filter id={glowId} x="-10%" y="-220%" width="120%" height="540%" colorInterpolationFilters="sRGB">
            <feGaussianBlur in="SourceAlpha" stdDeviation="3" result="near" />
            <feFlood className="saber-bloom-near" />
            <feComposite in2="near" operator="in" result="nearLight" />
            <feGaussianBlur in="SourceAlpha" stdDeviation="8.5" result="far" />
            <feFlood className="saber-bloom-far" />
            <feComposite in2="far" operator="in" result="farLight" />
            <feMerge>
              <feMergeNode in="farLight" />
              <feMergeNode in="nearLight" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <filter id={coreId} x="-5%" y="-100%" width="110%" height="300%">
            <feGaussianBlur stdDeviation="0.55" />
          </filter>
        </defs>
      ) : null}

      {/* Hilt: classic 3-tier database cylinder turned sideways */}
      <g className="saber-hilt">
        {/* Left cylinder end-face oval */}
        <ellipse cx="5.5" cy="8" rx="3.8" ry="5.5" fill="currentColor" opacity="0.92" />
        {/* Middle curved database segment */}
        <path
          d="M11 2.5H25.5C28 2.5 29.7 4.95 29.7 8C29.7 11.05 28 13.5 25.5 13.5H11C13.3 12.1 14.4 10.2 14.4 8C14.4 5.8 13.3 3.9 11 2.5Z"
          fill="currentColor"
        />
        {/* Front curved database segment */}
        <path
          d="M31.2 2.5H44.8C47.2 2.5 48.8 4.95 48.8 8C48.8 11.05 47.2 13.5 44.8 13.5H31.2C33.4 12.1 34.4 10.2 34.4 8C34.4 5.8 33.4 3.9 31.2 2.5Z"
          fill="currentColor"
        />
        {/* Emitter collar */}
        <rect x="51" y="3.5" width="4.8" height="9" rx="1.25" fill="currentColor" />
      </g>

      {/* Ignited lightsaber blade */}
      <g filter={glow ? `url(#${glowId})` : undefined}>
        <rect x="58.5" y="4.6" width="180" height="6.8" rx="3.4" className="saber-blade" />
      </g>
      {/* Hot plasma core */}
      <rect
        x="60"
        y="6.7"
        width="176.5"
        height="2.6"
        rx="1.3"
        className="saber-core"
        filter={glow ? `url(#${coreId})` : undefined}
      />
    </svg>
  );
}
