import { ArrowRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { KyberSaber } from '@/components/wordmark';
import site from '@/docs.config';

export function HeroTitle({ children }: { children: ReactNode }) {
  return (
    <span className="hero-title">
      <KyberSaber className="hero-saber" glow />
      <span className="hero-word">{children}</span>
    </span>
  );
}

export function HeroActions() {
  return (
    <div className="hero-actions not-prose">
      <p className="hero-badges">
        <a href="/docs#setup" className="hero-pill">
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
      <div className="hero-cta-row">
        <a href="/docs" className="hero-btn-primary">
          <span>Read the docs</span>
          <ArrowRight size={14} strokeWidth={2.25} />
        </a>
        <a href={site.repo} className="hero-btn-secondary">
          <span>GitHub</span>
        </a>
      </div>
    </div>
  );
}

export function DocsCta() {
  return (
    <a href="/docs" className="kyber-docs-cta not-prose">
      <span className="kyber-docs-cta-body">
        <span className="kyber-docs-cta-title">Read the documentation</span>
        <span className="kyber-docs-cta-sub">
          Setup, live query API, RLS identities, read replicas, fan-out benchmarks, production limits, and alternatives.
        </span>
      </span>
      <ArrowRight size={16} strokeWidth={2} className="kyber-docs-cta-arrow" />
    </a>
  );
}
