import { CopyAgentPrompt } from 'docs-kit/components';
import type { ReactNode } from 'react';
import { kyberMark } from '@/components/wordmark';
import site from '@/docs.config';

export function HeroTitle({ children }: { children: ReactNode }) {
  return (
    <span className="hero-title">
      <svg viewBox={kyberMark.viewBox} fill="currentColor" aria-hidden="true" className="hero-mark">
        <defs>
          <filter id="hero-bloom" x="-40%" y="-60%" width="180%" height="220%" colorInterpolationFilters="sRGB">
            <feGaussianBlur in="SourceAlpha" stdDeviation="8" result="near" />
            <feFlood className="hero-bloom-near" />
            <feComposite in2="near" operator="in" result="nearLight" />
            <feGaussianBlur in="SourceAlpha" stdDeviation="22" result="far" />
            <feFlood className="hero-bloom-far" />
            <feComposite in2="far" operator="in" result="farLight" />
            <feMerge>
              <feMergeNode in="farLight" />
              <feMergeNode in="nearLight" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        <path d={kyberMark.d} filter="url(#hero-bloom)" />
      </svg>
      {children}
    </span>
  );
}

export function HeroActions() {
  return (
    <div className="hero-actions not-prose">
      <p className="hero-badges">
        <a href="#setup" className="hero-pill">
          <span className="hero-pill-k">postgres</span>
          <span className="hero-pill-v hero-pill-accent">14–19</span>
        </a>
        <a href={site.repo} className="hero-pill">
          <span className="hero-pill-k">status</span>
          <span className="hero-pill-v">0.1.0 preview</span>
        </a>
        <a href="https://opensource.org/licenses/MIT" className="hero-pill">
          <span className="hero-pill-k">license</span>
          <span className="hero-pill-v">MIT</span>
        </a>
      </p>
      <CopyAgentPrompt />
    </div>
  );
}
