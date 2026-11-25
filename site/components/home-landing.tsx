import { useEffect, useState, type ReactNode } from 'react';
import { Brand } from './brand';
import { HeroDemo } from './hero-demo';
import site from '@/docs.config';
import { KYBER_AGENT_PROMPT } from '@/lib/agent-prompt';
import './home-landing.css';

/* ── Syntax-highlighting token helpers (GitHub Dark palette, matching Shiki) ── */
const Kw = ({ children }: { children: ReactNode }) => <span className="tk-kw">{children}</span>;
const Fn = ({ children }: { children: ReactNode }) => <span className="tk-fn">{children}</span>;
const Str = ({ children }: { children: ReactNode }) => <span className="tk-str">{children}</span>;
const Ty = ({ children }: { children: ReactNode }) => <span className="tk-ty">{children}</span>;
const Cm = ({ children }: { children: ReactNode }) => <span className="tk-cm">{children}</span>;
const Num = ({ children }: { children: ReactNode }) => <span className="tk-num">{children}</span>;

function FileIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 2.25h5.25L12.5 5.5v8.25a.75.75 0 0 1-.75.75H4a.75.75 0 0 1-.75-.75V3a.75.75 0 0 1 .75-.75Z" />
      <path d="M9 2.25V5.75h3.5" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function CopyIcon({ done }: { done: boolean }) {
  return done ? (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 8.5l3.2 3.2L13 4.8" />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.75" />
      <path d="M10.75 5.25v-1.5a1.5 1.5 0 0 0-1.5-1.5h-5.5a1.5 1.5 0 0 0-1.5 1.5v5.5a1.5 1.5 0 0 0 1.5 1.5h1.5" />
    </svg>
  );
}

function SparklesIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
      <path d="M20 3v4" />
      <path d="M22 5h-4" />
      <path d="M4 17v2" />
      <path d="M5 18H3" />
    </svg>
  );
}

function ThemeToggle() {
  const [dark, setDark] = useState(true);

  useEffect(() => {
    setDark(document.documentElement.classList.contains('dark'));
  }, []);

  function toggle() {
    const next = !document.documentElement.classList.contains('dark');
    document.documentElement.classList.toggle('dark', next);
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
      className="kh-theme"
      onClick={toggle}
      aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
    >
      {dark ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </svg>
      )}
    </button>
  );
}

function StarNote() {
  return (
    <>
      <svg className="kh-star-note kh-star-note-left" viewBox="0 0 170 84" fill="none" aria-hidden="true">
        <text x="62" y="62" textAnchor="end" transform="rotate(-4 62 62)">
          Leave a star!
        </text>
        <path d="M 72 57 C 110 63, 144 36, 150 3" />
        <path d="M 142 15 L 150 3 L 158 14" />
      </svg>
      <svg className="kh-star-note kh-star-note-right" viewBox="0 0 170 84" fill="none" aria-hidden="true">
        <text x="66" y="62" transform="rotate(-4 66 62)">
          Leave a star!
        </text>
        <path d="M 58 57 C 34 60, 20 36, 20 3" />
        <path d="M 12 14 L 20 3 L 28 15" />
      </svg>
    </>
  );
}

function Nav() {
  return (
    <nav className="ml-nav kh-nav" aria-label="Main">
      <Brand />
      <div className="ml-links kh-links">
        <a href="/docs">Docs</a>
        <a href="#demo">Live demo</a>
        <a href="/docs#how-it-works" className="kh-nav-hide-sm">
          How it works
        </a>
        <ThemeToggle />
        <span className="kh-star-wrap">
          <a className="star-pill" href={site.repo} aria-label="Star Kyber on GitHub">
            <GitHubIcon />
            <svg className="star-pill-star" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.751.751 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Zm0 2.445L6.615 5.5a.75.75 0 0 1-.564.41l-3.097.45 2.24 2.184a.75.75 0 0 1 .216.664l-.528 3.084 2.769-1.456a.75.75 0 0 1 .698 0l2.77 1.456-.53-3.084a.75.75 0 0 1 .216-.664l2.24-2.183-3.096-.45a.75.75 0 0 1-.564-.41L8 2.694Z" />
            </svg>
            <span>Star</span>
          </a>
          <StarNote />
        </span>
      </div>
    </nav>
  );
}

function InstallRow({ centered = false }: { centered?: boolean }) {
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedAgent, setCopiedAgent] = useState(false);
  const command = 'CREATE EXTENSION kyber;';

  return (
    <div className={`ml-install kh-install${centered ? ' ml-centered' : ''}`}>
      <div className="ml-big">
        <div className="ml-box">
          <div className="ml-cmd">
            <span className="ml-dollar">=#</span>
            <span>{command}</span>
            <button
              type="button"
              className="ml-copybtn"
              aria-label="Copy SQL command"
              onClick={() => {
                void navigator.clipboard.writeText(command);
                setCopiedCmd(true);
                setTimeout(() => setCopiedCmd(false), 1400);
              }}
            >
              <CopyIcon done={copiedCmd} />
            </button>
          </div>
        </div>
        <a className="ml-docs ml-docs-primary" href="/docs">
          Read the docs
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.5 8h11M9 3.5 13.5 8 9 12.5" />
          </svg>
        </a>
      </div>
      <button
        type="button"
        className="ml-agent"
        onClick={() => {
          void navigator.clipboard.writeText(KYBER_AGENT_PROMPT);
          setCopiedAgent(true);
          setTimeout(() => setCopiedAgent(false), 1600);
        }}
      >
        <SparklesIcon />
        <span className="ml-agent-label">
          <span data-shown={!copiedAgent || undefined}>Copy agent prompt</span>
          <span data-shown={copiedAgent || undefined} aria-live="polite">
            Copied
          </span>
        </span>
      </button>
    </div>
  );
}

function Hero() {
  return (
    <header className="ml-hero kh-hero-split">
      <div className="ml-hero-words">
        <a className="kh-news" href="/docs#setup">
          <span className="kh-news-badge">0.1.0 Preview</span>
          <span className="kh-news-title">Self-hosted Postgres 14–19 · C extension + Node driver</span>
          <span className="kh-news-arrow" aria-hidden="true">
            →
          </span>
        </a>
        <h1 className="ml-h1 kh-h1">
          <span>Live queries</span> <em>for Postgres</em>
        </h1>
        <p className="ml-lede">
          Watch any <code>SELECT</code>. Postgres tracks each query&apos;s index ranges and pushes typed row events on every commit.
        </p>
        <InstallRow />
      </div>

      {/* Twin overlapping dark windows: SQL schema on top, `for await` TypeScript + Twoslash type hover underneath */}
      <div className="ml-hero-visual kh-hero-pair">
        <div className="ml-pair">
          <div className="ml-win ml-editor">
            <div className="ml-bar">
              <FileIcon />
              schema.sql
            </div>
            <pre className="kh-code">
              <Kw>create table</Kw> todos ({'\n'}
              {'  '}id <Ty>int</Ty> <Kw>primary key</Kw>,{'\n'}
              {'  '}owner <Ty>text</Ty> <Kw>not null</Kw>,{'\n'}
              {'  '}title <Ty>text</Ty> <Kw>not null</Kw>,{'\n'}
              {'  '}done <Ty>boolean</Ty> <Kw>not null default false</Kw>{'\n'}
              );{'\n'}
              <Kw>create index on</Kw> todos (owner);
            </pre>
          </div>

          <div className="ml-win ml-under kh-hero-ts">
            <div className="ml-bar">
              <FileIcon />
              live.ts
            </div>
            <pre className="kh-code">
              <Kw>import</Kw> postgres <Kw>from</Kw> <Str>&quot;kybersql&quot;</Str>;{'\n'}
              {'\n'}
              <Kw>await using</Kw> live = <Kw>await</Kw> <Fn>sql</Fn>&lt;<Ty>Todo</Ty>[]&gt;<Str>`</Str>{'\n'}
              <Str>  select id, title, done from todos</Str>{'\n'}
              <Str>  where owner = </Str>${'{'}owner{'}'}<Str> order by id</Str>{'\n'}
              <Str>`</Str>.<Fn>watch</Fn>({'{'} key: (t) =&gt; t.id {'}'});{'\n'}
              {'\n'}
              <Kw>for await</Kw> (<Kw>const</Kw> <span className="kh-twoslash-sym">event</span> <Kw>of</Kw> live) {'{'}{'\n'}
              {'  '}<Kw>if</Kw> (event.kind === <Str>&quot;changed&quot;</Str>) {'{'}{'\n'}
              {'    '}<Fn>broadcast</Fn>(event.row, event.newIndex);{'\n'}
              {'  '}{'}'}{'\n'}
              {'}'}
            </pre>
            <div className="kh-hover" aria-label="Inferred TypeScript type of event">
              <pre className="kh-code">
                <Kw>const</Kw> event: <Ty>RowEvent</Ty>&lt;<Ty>Todo</Ty>&gt;{'\n'}
                <Cm>  | {'{'} kind: &quot;added&quot;; row: Todo; newIndex: number; txids: string[] {'}'}</Cm>{'\n'}
                <Cm>  | {'{'} kind: &quot;changed&quot;; row: Todo; previous: Todo; oldIndex: number; newIndex: number {'}'}</Cm>{'\n'}
                <Cm>  | {'{'} kind: &quot;removed&quot;; row: Todo; oldIndex: number; txids: string[] {'}'}</Cm>
              </pre>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}

function Row({
  n,
  title,
  visual,
  flip = false,
  children,
}: {
  n: number;
  title: ReactNode;
  visual: ReactNode;
  flip?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={flip ? 'ml-row ml-flip' : 'ml-row'}>
      <div className="ml-row-text">
        <span className="ml-num">{String(n).padStart(2, '0')}</span>
        <h2>{title}</h2>
        {children}
      </div>
      <div className="ml-row-visual">{visual}</div>
    </section>
  );
}

/* ── Row 01 Visual: Typed `for await` with discriminated narrowing ── */
function TypedEventsVisual() {
  const [branch, setBranch] = useState<'added' | 'changed' | 'removed'>('changed');

  return (
    <div className="ml-win kh-win-tabs">
      <div className="ml-bar">
        <FileIcon />
        stream.ts
      </div>
      <div className="ml-tabs" role="group" aria-label="Event kind">
        {(['added', 'changed', 'removed'] as const).map((k) => (
          <button
            key={k}
            type="button"
            className={branch === k ? 'on' : undefined}
            aria-pressed={branch === k}
            onClick={() => setBranch(k)}
          >
            event.kind === &quot;{k}&quot;
          </button>
        ))}
      </div>
      <pre className="kh-code kh-pad">
        <Kw>for await</Kw> (<Kw>const</Kw> event <Kw>of</Kw> live) {'{'}{'\n'}
        {'  '}<Kw>if</Kw> (event.kind === <Str>&quot;{branch}&quot;</Str>) {'{'}{'\n'}
        {branch === 'added' && (
          <>
            {'    '}<Cm>{'// narrowed to added row + insertion index'}</Cm>{'\n'}
            {'    '}<Fn>insertAt</Fn>(event.newIndex, <span className="kh-twoslash-sym">event.row</span>);{'\n'}
          </>
        )}
        {branch === 'changed' && (
          <>
            {'    '}<Cm>{'// narrowed to updated row, previous snapshot, and move indices'}</Cm>{'\n'}
            {'    '}<Fn>patch</Fn>(event.oldIndex, event.newIndex, <span className="kh-twoslash-sym">event.row</span>, event.previous);{'\n'}
          </>
        )}
        {branch === 'removed' && (
          <>
            {'    '}<Cm>{'// narrowed to deleted row + prior index'}</Cm>{'\n'}
            {'    '}<Fn>removeAt</Fn>(event.oldIndex, <span className="kh-twoslash-sym">event.row</span>);{'\n'}
          </>
        )}
        {'  '}{'}'}{'\n'}
        {'}'}
      </pre>
      <div className="kh-typebar">
        <span className="kh-typebar-tag">Twoslash</span>
        <code>
          {branch === 'added' && '{ kind: "added"; row: Todo; newIndex: number; key?: unknown; txids: string[] }'}
          {branch === 'changed' && '{ kind: "changed"; row: Todo; previous: Todo; oldIndex: number; newIndex: number; txids: string[] }'}
          {branch === 'removed' && '{ kind: "removed"; row: Todo; oldIndex: number; key?: unknown; txids: string[] }'}
        </code>
      </div>
    </div>
  );
}

/* ── Row 02 Visual: Index-range WAL matcher inside Postgres ── */
function WalMatcherVisual() {
  const [sample, setSample] = useState<'ada' | 'bob'>('bob');

  return (
    <div className="ml-win kh-matcher">
      <div className="ml-bar">
        <span className="ml-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        postgres · kyber worker (logical WAL)
      </div>
      <div className="ml-tabs" role="group" aria-label="Committed WAL tuple">
        <button
          type="button"
          className={sample === 'bob' ? 'on' : undefined}
          aria-pressed={sample === 'bob'}
          onClick={() => setSample('bob')}
        >
          Commit for bob (skipped)
        </button>
        <button
          type="button"
          className={sample === 'ada' ? 'on' : undefined}
          aria-pressed={sample === 'ada'}
          onClick={() => setSample('ada')}
        >
          Commit for ada (matched)
        </button>
      </div>

      <div className="kh-pipe">
        <div className="kh-stage">
          <span className="kh-stage-k">1. WAL commit</span>
          <code className="kh-stage-v">
            {sample === 'bob'
              ? `INSERT todos (id=9, owner='bob', title='Vacuum')`
              : `UPDATE todos SET done=true WHERE id=1 (owner='ada')`}
          </code>
        </div>
        <div className="kh-stage-arrow" aria-hidden="true">
          ↓
        </div>
        <div className="kh-stage">
          <span className="kh-stage-k">2. Recorded B-tree read set</span>
          <code className="kh-stage-v">
            todos_owner_idx: owner ∈ [&apos;ada&apos;, &apos;ada&apos;]
          </code>
        </div>
        <div className="kh-stage-arrow" aria-hidden="true">
          ↓
        </div>
        <div className="kh-stage" data-outcome={sample === 'bob' ? 'skip' : 'match'}>
          <span className="kh-stage-k">3. Worker decision</span>
          <code className="kh-stage-v">
            {sample === 'bob'
              ? `MISS · owner='bob' outside range → 0 reruns, 0 bytes sent`
              : `HIT · key id=1 probed via delta path → changed event queued`}
          </code>
        </div>
      </div>
    </div>
  );
}

/* ── Row 03 Visual: Postgres roles and RLS via sql.as() ── */
function RlsVisual() {
  return (
    <div className="ml-pair kh-rls-pair">
      <div className="ml-win ml-editor">
        <div className="ml-bar">
          <FileIcon />
          policy.sql
        </div>
        <pre className="kh-code">
          <Kw>alter table</Kw> todos <Kw>enable row level security</Kw>;{'\n'}
          <Kw>create policy</Kw> owner_only <Kw>on</Kw> todos{'\n'}
          {'  '}<Kw>for select to</Kw> authenticated{'\n'}
          {'  '}<Kw>using</Kw> (owner = <Fn>current_setting</Fn>(<Str>&apos;app.user&apos;</Str>, <Kw>true</Kw>));
        </pre>
      </div>
      <div className="ml-win ml-under">
        <div className="ml-bar">
          <FileIcon />
          session.ts
        </div>
        <pre className="kh-code">
          <Kw>const</Kw> user = sql.<Fn>as</Fn>({'{'} {'\n'}
          {'  '}role: <Str>&quot;authenticated&quot;</Str>,{'\n'}
          {'  '}settings: {'{'} <Str>&quot;app.user&quot;</Str>: session.sub {'}'},{'\n'}
          {'}'});{'\n'}
          {'\n'}
          <Kw>await using</Kw> live = <Kw>await</Kw> <Fn>user</Fn>&lt;<Ty>Todo</Ty>[]&gt;<Str>`</Str>{'\n'}
          <Str>  select id, title from todos order by id</Str>{'\n'}
          <Str>`</Str>.<Fn>watch</Fn>({'{'} key: (t) =&gt; t.id {'}'});{'\n'}
          {'\n'}
          <Kw>for await</Kw> (<Kw>const</Kw> event <Kw>of</Kw> live) <Fn>send</Fn>(socket, event);
        </pre>
      </div>
    </div>
  );
}

/* ── Row 04 Visual: Drop-in postgres.js 4.1 + Reylo .sql Standard Query ── */
function DriverVisual() {
  const [tab, setTab] = useState<'swap' | 'reylo'>('swap');
  return (
    <div className="ml-win kh-win-tabs">
      <div className="ml-bar">
        <FileIcon />
        {tab === 'swap' ? 'db.ts' : 'queries/list_todos.sql → app.ts'}
      </div>
      <div className="ml-tabs" role="group" aria-label="Driver mode">
        <button type="button" className={tab === 'swap' ? 'on' : undefined} aria-pressed={tab === 'swap'} onClick={() => setTab('swap')}>
          1-line postgres.js swap
        </button>
        <button type="button" className={tab === 'reylo' ? 'on' : undefined} aria-pressed={tab === 'reylo'} onClick={() => setTab('reylo')}>
          Reylo .sql import
        </button>
      </div>
      {tab === 'swap' ? (
        <pre className="ml-code kh-diff">
          <span className="ml-l ml-del" data-g="-">
            <Kw>import</Kw> postgres <Kw>from</Kw> <Str>&quot;postgres&quot;</Str>;
          </span>
          <span className="ml-l ml-add" data-g="+">
            <Kw>import</Kw> postgres <Kw>from</Kw> <Str>&quot;kybersql&quot;</Str>;
          </span>
          <span className="ml-l" data-g=" ">
            {' '}
          </span>
          <span className="ml-l" data-g=" ">
            <Kw>const</Kw> sql = <Fn>postgres</Fn>(process.env.DATABASE_URL!);
          </span>
          <span className="ml-l" data-g=" ">
            <Cm>{'// existing queries, transactions, and helpers stay unchanged'}</Cm>
          </span>
          <span className="ml-l" data-g=" ">
            <Kw>const</Kw> rows = <Kw>await</Kw> <Fn>sql</Fn><Str>`select * from todos where id = ${'{'}id{'}'}`</Str>;
          </span>
          <span className="ml-l ml-add" data-g="+">
            <Kw>await using</Kw> live = <Kw>await</Kw> <Fn>sql</Fn><Str>`</Str>
          </span>
          <span className="ml-l ml-add" data-g="+">
            <Str>  select * from todos where owner = </Str>${'{'}me{'}'}<Str> order by id</Str>
          </span>
          <span className="ml-l ml-add" data-g="+">
            <Str>`</Str>.<Fn>watch</Fn>({'{'} key: (t) =&gt; t.id {'}'});
          </span>
        </pre>
      ) : (
        <pre className="kh-code kh-pad">
          <Kw>import</Kw> postgres <Kw>from</Kw> <Str>&quot;kybersql&quot;</Str>;{'\n'}
          <Kw>import</Kw> listTodos <Kw>from</Kw> <Str>&quot;./queries/list_todos.sql&quot;</Str>;{'\n'}
          {'\n'}
          <Cm>{'// row type and primary key inferred directly from Postgres'}</Cm>{'\n'}
          <Kw>await using</Kw> live = <Kw>await</Kw> sql.<Fn>watch</Fn>(listTodos, {'{'} owner: <Str>&quot;ada&quot;</Str> {'}'});{'\n'}
          {'\n'}
          <Kw>for await</Kw> (<Kw>const</Kw> event <Kw>of</Kw> live) {'{'}{'\n'}
          {'  '}<Kw>if</Kw> (event.kind === <Str>&quot;added&quot;</Str>) console.<Fn>log</Fn>(event.row.title);{'\n'}
          {'}'}
        </pre>
      )}
    </div>
  );
}

/* ── Row 05 Visual: Read replicas + standby offload ── */
function ReplicasVisual() {
  return (
    <div className="ml-win kh-replicas">
      <div className="ml-bar">
        <FileIcon />
        client.ts
      </div>
      <pre className="kh-code kh-pad">
        <Kw>const</Kw> sql = <Fn>postgres</Fn>(process.env.PRIMARY_URL!, {'{'}{'\n'}
        {'  '}replicas: [process.env.REPLICA_1!, process.env.REPLICA_2!],{'\n'}
        {'  '}watchUrl: process.env.STANDBY_URL!, <Cm>{'// PG 16+ physical standby'}</Cm>{'\n'}
        {'}'});
      </pre>
      <div className="kh-routes">
        <div className="kh-route">
          <span className="kh-route-k">Writes &amp; tx</span>
          <span className="kh-route-v">Primary</span>
        </div>
        <div className="kh-route">
          <span className="kh-route-k">Reads</span>
          <span className="kh-route-v">Replicas · WAIT FOR LSN</span>
        </div>
        <div className="kh-route kh-route-accent">
          <span className="kh-route-k">.watch()</span>
          <span className="kh-route-v">Standby · 0 primary rerun load</span>
        </div>
      </div>
    </div>
  );
}

/* ── Row 06 Visual: Visual bar chart of measured 10,000-socket fan-out ── */
function FanoutChartVisual() {
  const bars = [
    { label: '10,000 separate watches', ms: 220, cpu: '263 ms CPU', pct: 100, accent: false },
    { label: '10,000 shared watches (default)', ms: 15, cpu: '19 ms CPU', pct: 12, accent: false },
    { label: '1 watch + app broadcast', ms: 0.6, cpu: '1.2 ms CPU', pct: 3.5, accent: true },
  ];

  return (
    <div className="ml-win kh-chart">
      <div className="ml-bar">
        <span className="ml-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        kybersql/bench/fanout.ts · 10,000 sockets, 20-row room
      </div>
      <div className="kh-bars">
        {bars.map((b) => (
          <div key={b.label} className="kh-bar-row" data-accent={b.accent || undefined}>
            <div className="kh-bar-meta">
              <span className="kh-bar-label">{b.label}</span>
              <span className="kh-bar-val">
                <strong>{b.ms} ms</strong> median · {b.cpu}
              </span>
            </div>
            <div className="kh-bar-track">
              <div className="kh-bar-fill" style={{ width: `${b.pct}%` }} />
            </div>
          </div>
        ))}
      </div>
      <div className="kh-chart-foot">Postgres 18.6, M1 Max, single inserts measured to last subscriber.</div>
    </div>
  );
}

function Tradeoffs() {
  const items = [
    {
      label: 'Self-hosted Postgres 14–19',
      body: 'Install one C extension via Docker or PGXS. No managed cloud required, no proprietary wire protocol, and no shadow database to keep in sync.',
    },
    {
      label: 'Server-side Node driver',
      body: 'Your backend holds every live query and fans changes out to browsers over your existing WebSocket or SSE layer.',
    },
    {
      label: 'Verified delta path',
      body: 'Eligible single-table queries probe only changed keys and continuously cross-check against full runs, falling back automatically on any mismatch.',
    },
  ];
  return (
    <section className="kh-facts" aria-label="Architecture summary">
      <div className="kh-facts-grid">
        {items.map((item) => (
          <div key={item.label} className="kh-fact">
            <h3>{item.label}</h3>
            <p>{item.body}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function Foot() {
  return (
    <footer className="ml-foot">
      <a className="kh-foot-brand" href="/">
        Kyber
      </a>
      <div className="ml-foot-links">
        <a href="/docs">Docs</a>
        <a href="/docs#setup">Setup</a>
        <a href="/docs#live-queries">Live queries</a>
        <a href="/docs#how-it-works">How it works</a>
        <a href="/docs#production">Production</a>
        <a href={site.repo}>GitHub</a>
        <a href="https://reylo.dev">Reylo</a>
      </div>
      <span className="ml-license">Released under the MIT License.</span>
    </footer>
  );
}

export function HomeLanding() {
  return (
    <div className="ml kh">
      <Nav />
      <Hero />

      {/* Centerpiece wide 3-pane shared interactive demo */}
      <section id="demo" className="kh-demo-section" aria-labelledby="demo-heading">
        <header className="kh-section-head">
          <span className="kh-chip">Interactive demo</span>
          <h2 id="demo-heading">Watch commits become typed events</h2>
          <p>
            Every write in the left pane commits to Postgres. Unrelated rows outside the watched index range trigger zero reruns; matching commits stream into the Events pane.
          </p>
        </header>
        <HeroDemo />
      </section>

      {/* Alternating visual feature rows */}
      <div className="kh-rows">
        <Row n={1} title="Typed events over any SELECT" visual={<TypedEventsVisual />}>
          <p>
            Watch joins, aggregates, CTEs, and window functions using standard <code>for await</code> iteration. Narrow on <code>event.kind</code> for typed rows, prior snapshots, indices, and transaction IDs.
          </p>
        </Row>

        <Row n={2} title="Index-range invalidation" visual={<WalMatcherVisual />} flip>
          <p>
            The <code>kyber</code> C extension records every B-tree scan range a query touches and matches committed WAL tuples directly inside Postgres. Commits outside the range never rerun the query.
          </p>
        </Row>

        <Row n={3} title="Postgres roles and RLS" visual={<RlsVisual />}>
          <p>
            Run live queries through <code>sql.as()</code> with any role and session settings. Row-level security policies evaluate inside Postgres on every rerun, and identical identities share one worker run.
          </p>
        </Row>

        <Row n={4} title="Drop-in postgres.js 4.1" visual={<DriverVisual />} flip>
          <p>
            Change one import line to keep every existing query, transaction, and helper. Pass any <a href="https://reylo.dev">Reylo</a> <code>.sql</code> Standard Query to infer row types and keys straight from your schema.
          </p>
        </Row>

        <Row n={5} title="Read replicas and standby offload" visual={<ReplicasVisual />}>
          <p>
            Route reads across physical standbys with read-your-writes consistency (<code>WAIT FOR LSN</code> on Postgres 19), or point <code>watchUrl</code> at a Postgres 16+ standby to move live reruns off your primary.
          </p>
        </Row>

        <Row n={6} title="One watch, ten thousand sockets" visual={<FanoutChartVisual />} flip>
          <p>
            Share one live query per room or feed and broadcast serialized events in your app process. Postgres runs the query once per commit regardless of connected client count.
          </p>
        </Row>
      </div>

      <Tradeoffs />

      <span className="kh-blade" aria-hidden="true" />

      <section className="ml-end">
        <h2>Add live queries to Postgres</h2>
        <InstallRow centered />
      </section>

      <Foot />
    </div>
  );
}
