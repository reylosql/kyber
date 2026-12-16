'use client';

import { useSearchContext } from 'fumadocs-ui/contexts/search';
import { ThemeSwitch } from 'fumadocs-ui/layouts/shared/slots/theme-switch';
import Link from 'fumadocs-core/link';
import { flushSync } from 'react-dom';
import { Wordmark } from '@/components/wordmark';
import site from '@/docs.config';

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7.5" />
      <path d="m20.5 20.5-4.2-4.2" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
    </svg>
  );
}

function StarIcon() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 2.75 2.82 5.72 6.31.92-4.57 4.45 1.08 6.29L12 17.16l-5.64 2.97 1.08-6.29-4.57-4.45 6.31-.92Z" />
    </svg>
  );
}

/**
 * Blueprint Rails desktop top navigation bar for /docs, matching kybersql.com's homepage chrome:
 * luminous purple Kyber wordmark, cross-site links, ⌘K search pill, theme switch, and GitHub Star.
 * Hidden below 64rem so narrow viewports keep docs-kit's mobile TopRow + PageListMenu drawer.
 */
export function DocsTopbar({ href }: { href: string }) {
  const { enabled, hotKey, setOpenSearch } = useSearchContext();
  const isCompare = href === '/docs/compare' || href.startsWith('/docs/compare/');
  const isDocs = !isCompare;

  return (
    <header className="kyber-docs-topbar">
      <div className="kyber-docs-topbar-inner">
        <a href="/" className="kyber-brand" aria-label="Kyber home">
          <Wordmark className="kyber-brand-wordmark" />
        </a>
        <nav className="kyber-docs-topnav" aria-label="Primary">
          <Link href="/docs" aria-current={isDocs ? 'page' : undefined}>
            Docs
          </Link>
          <a href="/whitepaper">Whitepaper</a>
          <a href="/#demo">Live demo</a>
          <Link href="/docs/compare" aria-current={isCompare ? 'page' : undefined}>
            Compare
          </Link>
        </nav>
        <div className="kyber-docs-topbar-right">
          {enabled ? (
            <button
              type="button"
              className="kyber-docs-search"
              aria-haspopup="dialog"
              aria-keyshortcuts="Meta+K Control+K /"
              onClick={() => flushSync(() => setOpenSearch(true))}
            >
              <SearchIcon />
              <span>Search docs…</span>
              <kbd aria-hidden="true">
                {hotKey.map((key, i) => (
                  <span key={i}>{key.display}</span>
                ))}
              </kbd>
            </button>
          ) : null}
          <ThemeSwitch />
          <a href={site.repo} rel="noreferrer noopener" target="_blank" className="kyber-docs-star">
            <GitHubIcon />
            <StarIcon />
            <span>Star</span>
          </a>
        </div>
      </div>
    </header>
  );
}
