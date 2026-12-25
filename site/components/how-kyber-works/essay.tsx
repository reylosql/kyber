import { useEffect, useState } from 'react';
import { Brand } from '@/components/brand';
import site from '@/docs.config';
import {
  ForgetfulSelectBeat,
  IndexSliceBeat,
  LimitWatermarkBeat,
  PollingBeat,
  WatchedSliceBeat,
} from './beats-basics';
import {
  DeltaProbeBeat,
  HashVsScanBeat,
  MoveRowBeat,
  MovingAggregateBeat,
  WalBeltBeat,
} from './beats-engine';
import {
  ClockRefusalBeat,
  ReadYourWritesBeat,
  RlsLensesBeat,
  SharedFanoutBeat,
} from './beats-scale';
import { Tok } from './tokens';
import './styles.css';

function GitHubIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function ThemeToggle() {
  const [dark, setDark] = useState(true);

  useEffect(() => {
    const sync = () => setDark(document.documentElement.classList.contains('dark'));
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  function toggle() {
    const next = !document.documentElement.classList.contains('dark');
    document.documentElement.classList.toggle('dark', next);
    document.documentElement.classList.toggle('light', !next);
    document.documentElement.style.colorScheme = next ? 'dark' : 'light';
    try {
      localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch {
      // ignore storage errors
    }
    setDark(next);
  }

  return (
    <button
      type="button"
      className="hw-theme-btn"
      onClick={toggle}
      aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
    >
      {dark ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l1.41 1.41" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </svg>
      )}
    </button>
  );
}

export function HowKyberWorksEssay() {
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement;
      const max = Math.max(1, doc.scrollHeight - window.innerHeight);
      setProgress(Math.min(1, Math.max(0, window.scrollY / max)));
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  return (
    <div className="hw-page">
      <header className="hw-nav">
        <div className="hw-nav-inner">
          <Brand />
          <nav className="hw-nav-links" aria-label="Main">
            <a href="/docs">Docs</a>
            <a href="/how-it-works" aria-current="page">
              How it works
            </a>
            <a href="/whitepaper">Whitepaper</a>
            <div className="hw-nav-actions">
              <ThemeToggle />
              <a className="hw-gh-link" href={site.repo} aria-label="Kyber on GitHub">
                <GitHubIcon />
                <span>GitHub</span>
              </a>
            </div>
          </nav>
        </div>
        <div className="hw-progress" aria-hidden="true">
          <div className="hw-progress-bar" style={{ transform: `scaleX(${progress.toFixed(4)})` }} />
        </div>
      </header>

      <main className="hw-rails">
        <article>
          {/* Opening */}
          <header className="hw-hero">
            <div className="hw-hero-grid" aria-hidden="true" />
            <div className="hw-hero-aura" aria-hidden="true" />
            <div className="hw-col">
              <h1 className="hw-title">How Kyber works</h1>
              <p className="hw-deck">
                A visual walk through how a Postgres extension turns any deterministic <code>SELECT</code> into a live stream of row edits, one piece at a time.
              </p>
              <p className="hw-p" style={{ marginBottom: 0 }}>
                We will follow four things across the page: <Tok kind="row">rows</Tok> stored in Postgres,{' '}
                <Tok kind="commit">commits</Tok> that change them, the <Tok kind="watch">watched slice</Tok> a live query reads, and the tiny <Tok kind="edit">edits</Tok> sent back to your app.
              </p>
            </div>
          </header>

          <div className="hw-body">
            {/* 1. The gap in plain Postgres */}
            <h2 id="problem">The problem</h2>
            <p className="hw-p">
              Normally, Postgres runs a <code>SELECT</code>, hands back the matching <Tok kind="row">rows</Tok>, and immediately forgets the query ever existed. Click any row in the table below to change it — the database updates, and the app stays stale.
            </p>

            <ForgetfulSelectBeat />

            <p className="hw-p">
              The usual fix is to poll on a timer. Even when zero <Tok kind="commit">commits</Tok> happen, every tick asks Postgres to re-read the table and ship the whole result back over the network.
            </p>

            <PollingBeat />

            {/* 2. Remembering what a query read */}
            <h2 id="slice">Remembering what a query read</h2>
            <p className="hw-p">
              Kyber installs inside Postgres and hooks the executor while your query runs. Instead of guessing from SQL text, it records the exact <Tok kind="watch">watched slice</Tok> Postgres scanned — including anything hidden inside views, functions, or row-level security policies.
            </p>
            <p className="hw-p">
              Now click any row below. Writes outside Ada&apos;s <Tok kind="watch">watched slice</Tok> stay completely silent, and only writes inside push an <Tok kind="edit">edit</Tok> to the app.
            </p>

            <WatchedSliceBeat />

            <p className="hw-p">
              An index on <code>owner</code> lets Postgres visit only Ada&apos;s rows, keeping the slice tight. Even on a small table with a sequential scan, Kyber extracts plain <code>WHERE</code> comparisons — only an unindexable expression like <code>lower(owner)</code> (or a table with no primary key) stretches the slice across the whole table.
            </p>

            <IndexSliceBeat />

            <p className="hw-p">
              When a query uses <code>ORDER BY ... LIMIT N</code> over an index, Postgres stops reading as soon as it fills the page. Kyber drops a dashed watermark right behind row <code>N</code>, so writes to lower-priority rows below the line never wake your query.
            </p>

            <LimitWatermarkBeat />

            {/* 3. Watching the write-ahead log */}
            <h2 id="wal">Watching the write-ahead log</h2>
            <p className="hw-p">
              Every change in Postgres already flows through one append-only stream: the write-ahead log (WAL). Kyber runs a single background worker per active database that decodes <Tok kind="commit">commits</Tok> right inside Postgres — no triggers, no external sync server, and rolled-back transactions never even arrive.
            </p>

            <WalBeltBeat />

            <p className="hw-p">
              Checking one <Tok kind="commit">commit</Tok> against thousands of active queries one by one would saturate a CPU core. Instead, Kyber puts equality filters into a hash table and range predicates into an interval tree so each commit jumps straight to the matching bucket.
            </p>

            <HashVsScanBeat />

            <p className="hw-p">
              What if an <code>UPDATE</code> moves a row out of one slice and into another? Kyber also records the primary keys each scan returned: the old key wakes Ada&apos;s query to remove the row, and the new values wake Grace&apos;s query to add it.
            </p>

            <MoveRowBeat />

            {/* 4. Updating one row at a time */}
            <h2 id="delta">Updating one row at a time</h2>
            <p className="hw-p">
              When one row changes inside a 1,000-row list, rerunning the full query wastes CPU scanning 999 untouched rows. Kyber&apos;s delta path injects <code>WHERE id = $key</code> ahead of your filters and RLS policies, asks Postgres for just that one row, slots it into sort order, and sends one tiny <Tok kind="edit">edit</Tok> over the wire.
            </p>

            <DeltaProbeBeat />

            <p className="hw-p">
              Because probed states are assembled incrementally, Kyber audits them continuously against full Postgres runs during idle time and every 60 seconds. If a check ever disagrees, it repairs every client with a full run and takes that statement off the delta path until restart.
            </p>
            <p className="hw-p">
              Grouped aggregates go one step further. Kyber keeps Postgres&apos;s own moving-aggregate state in memory so inserts and normal deletes update <code>count</code> and <code>sum</code> in one step — and falls back to re-scanning that single group only when an inverse declines, like when the current <code>max</code> leaves.
            </p>

            <MovingAggregateBeat />

            {/* 5. Delivery and read-your-writes */}
            <h2 id="delivery">Delivering edits without stale flashes</h2>
            <p className="hw-p">
              Edits travel from the background worker to your connection through Postgres shared memory, writing zero WAL and releasing their snapshot while waiting so idle listeners never hold back <code>VACUUM</code>.
            </p>
            <p className="hw-p">
              After your app saves a row, calling <code>live.awaitTxId(txid)</code> holds a tiny barrier until that exact <Tok kind="commit">commit</Tok> arrives, so the screen never flashes the old state.
            </p>

            <ReadYourWritesBeat />

            {/* 6. Fan-out and RLS */}
            <h2 id="scale">Scaling viewers and row-level security</h2>
            <p className="hw-p">
              Subscriptions with the same SQL, parameters, role, and settings share a single query inside the worker. Drag the viewer count from 1 to 500 below — Postgres still runs the query once and reuses one shared <Tok kind="edit">edit</Tok> in memory.
            </p>

            <SharedFanoutBeat />

            <p className="hw-p">
              When every user has private rows, pass their role and session claims with <code>sql.as()</code>. Thousands of identities still share a single cached generic plan, while Postgres&apos;s own row-level security ensures each user only receives their own rows.
            </p>

            <RlsLensesBeat />

            {/* 7. Strict refusals */}
            <h2 id="refusals">What Kyber refuses</h2>
            <p className="hw-p">
              A live query is correct before it is fast. Anything that changes without writing a <Tok kind="commit">commit</Tok> to WAL — like <code>now()</code>, <code>random()</code>, sequences, or untracked unlogged tables — is refused upfront at <code>.watch()</code> time with an error explaining how to rewrite it.
            </p>

            <ClockRefusalBeat />
          </div>

          <section className="hw-close">
            <h2>Keep exploring</h2>
            <p>
              Install the extension in Postgres 14–19 in five minutes, or read the whitepaper for full proofs and benchmarks.
            </p>
            <div className="hw-close-links">
              <a className="hw-cta" data-primary="true" href="/docs">
                Start with the docs →
              </a>
              <a className="hw-cta" href="/whitepaper">
                Read the whitepaper
              </a>
              <a className="hw-cta" href="/#demo">
                Try the live canvas
              </a>
            </div>
          </section>
        </article>
      </main>

      <footer className="hw-footer">
        <span>{site.footer}</span>
        <div className="hw-footer-links">
          <a href="/">Home</a>
          <a href="/docs">Docs</a>
          <a href="/whitepaper">Whitepaper</a>
          <a href={site.repo}>GitHub</a>
        </div>
      </footer>
    </div>
  );
}
