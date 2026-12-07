import { useState } from 'react';

type Cell = true | { ok: true; note: string } | { ok: false; note: string };

interface ToolCol {
  id: string;
  name: string;
  lines?: [string, string];
  self?: boolean;
}

interface FeatureRow {
  label: string;
  cells: Record<string, Cell>;
}

const TOOLS: ToolCol[] = [
  { id: 'kyber', name: 'Kyber', self: true },
  { id: 'polling', name: 'Polling' },
  { id: 'notify', name: 'LISTEN / NOTIFY', lines: ['LISTEN /', 'NOTIFY'] },
  { id: 'supabase', name: 'Supabase' },
  { id: 'neon', name: 'Neon' },
  { id: 'electric', name: 'Electric' },
  { id: 'zero', name: 'Zero' },
  { id: 'convex', name: 'Convex' },
  { id: 'hasura', name: 'Hasura' },
];

const ROWS: FeatureRow[] = [
  {
    label: 'Push-driven (no polling)',
    cells: {
      kyber: true,
      polling: { ok: false, note: 'Refetches the whole query on a timer.' },
      notify: true,
      supabase: true,
      neon: true,
      electric: true,
      zero: true,
      convex: true,
      hasura: { ok: false, note: 'Polls Postgres on a timer (every second by default).' },
    },
  },
  {
    label: 'Any Postgres SELECT',
    cells: {
      kyber: true,
      polling: true,
      notify: { ok: true, note: 'Your app decides which SQL to rerun on each signal.' },
      supabase: { ok: false, note: 'Limited to single-table column filters combined by AND.' },
      neon: { ok: true, note: 'Read-only, deterministic SQL queries.' },
      electric: { ok: false, note: 'Single-table shapes with a WHERE clause; joins run client-side.' },
      zero: { ok: false, note: 'Queries are written in ZQL rather than SQL.' },
      convex: { ok: false, note: 'Queries are TypeScript functions over Convex’s own database.' },
      hasura: { ok: false, note: 'Queries are written in GraphQL.' },
    },
  },
  {
    label: 'Automatic invalidation',
    cells: {
      kyber: true,
      polling: true,
      notify: { ok: false, note: 'Requires manual triggers, pg_notify calls, and app-side invalidation.' },
      supabase: true,
      neon: true,
      electric: true,
      zero: true,
      convex: true,
      hasura: true,
    },
  },
  {
    label: 'Query results as row diffs',
    cells: {
      kyber: true,
      polling: { ok: false, note: 'Returns the entire result set on every tick.' },
      notify: { ok: false, note: 'Delivers only a notification signal (8,000-byte payload cap).' },
      supabase: { ok: false, note: 'Streams table row changes rather than query results.' },
      neon: true,
      electric: { ok: false, note: 'Syncs rows of a shape rather than arbitrary query results.' },
      zero: true,
      convex: true,
      hasura: true,
    },
  },
  {
    label: 'No separate sync service',
    cells: {
      kyber: true,
      polling: true,
      notify: true,
      supabase: { ok: false, note: 'Runs on Supabase’s managed Realtime cluster.' },
      neon: { ok: false, note: 'Runs on Neon’s managed Realtime service.' },
      electric: { ok: false, note: 'Runs as a separate sync service beside Postgres.' },
      zero: { ok: false, note: 'Runs a separate zero-cache service with a SQLite replica.' },
      convex: { ok: false, note: 'Runs on Convex’s own database and backend.' },
      hasura: { ok: false, note: 'Runs as a separate GraphQL service beside Postgres.' },
    },
  },
  {
    label: 'Postgres roles & RLS',
    cells: {
      kyber: true,
      polling: true,
      notify: true,
      supabase: true,
      neon: { ok: false, note: 'Row-level security is not supported on Neon Realtime yet.' },
      electric: { ok: false, note: 'Access control lives in a proxy you run, not Postgres RLS.' },
      zero: { ok: false, note: 'Access control lives in your backend endpoints, not Postgres RLS.' },
      convex: { ok: false, note: 'Access control lives in TypeScript functions, not Postgres.' },
      hasura: { ok: false, note: 'Uses Hasura’s own permission rules.' },
    },
  },
  {
    label: 'Custom app-layer auth',
    cells: {
      kyber: true,
      polling: true,
      notify: true,
      supabase: { ok: false, note: 'Authorization is tied to Supabase JWTs and RLS policies.' },
      neon: { ok: true, note: 'Your backend seals each query into a capability token.' },
      electric: { ok: true, note: 'Enforced in your own auth proxy.' },
      zero: { ok: true, note: 'Enforced in your backend query and mutation endpoints.' },
      convex: true,
      hasura: { ok: false, note: 'Auth rules are expressed through Hasura’s permission system.' },
    },
  },
  {
    label: 'Managed Postgres hosts',
    cells: {
      kyber: { ok: false, note: 'Requires installing the kyber C extension on self-hosted Postgres 14–19.' },
      polling: true,
      notify: true,
      supabase: { ok: false, note: 'Runs only on Supabase.' },
      neon: { ok: false, note: 'Runs only on Neon.' },
      electric: true,
      zero: true,
      convex: { ok: false, note: 'Uses Convex’s own database, not Postgres.' },
      hasura: true,
    },
  },
];

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.25 8.5 6.5 11.75 12.75 4.5" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
    </svg>
  );
}

export function CompareTable() {
  const [activeNote, setActiveNote] = useState<string | null>(null);

  return (
    <div className="kh-cmp">
      <div className="kh-cmp-scroll">
        <table className="kh-cmp-tbl">
          <colgroup>
            <col className="kh-cmp-col-feature" />
            {TOOLS.map((tool) => (
              <col key={tool.id} className="kh-cmp-col-tool" />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th className="kh-cmp-feature-col" aria-label="Capability" />
              {TOOLS.map((tool) => (
                <th key={tool.id} scope="col" data-self={tool.self || undefined}>
                  {tool.lines ? (
                    <>
                      {tool.lines[0]}
                      <br />
                      {tool.lines[1]}
                    </>
                  ) : (
                    tool.name
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map((row) => (
              <tr key={row.label}>
                <th scope="row" className="kh-cmp-rowhead">
                  {row.label}
                </th>
                {TOOLS.map((tool) => {
                  const cell = row.cells[tool.id]!;
                  const ok = cell === true ? true : cell.ok;
                  const note = cell === true ? undefined : cell.note;
                  return (
                    <td key={tool.id} data-self={tool.self || undefined}>
                      {note ? (
                        <button
                          type="button"
                          className={`kh-cmp-mark ${ok ? 'is-ok' : 'is-no'} has-note`}
                          aria-label={`${tool.name}, ${row.label}: ${ok ? 'Yes' : 'No'}. ${note}`}
                          title={note}
                          onMouseEnter={() => setActiveNote(`${tool.name} — ${row.label}: ${note}`)}
                          onMouseLeave={() => setActiveNote(null)}
                          onFocus={() => setActiveNote(`${tool.name} — ${row.label}: ${note}`)}
                          onBlur={() => setActiveNote(null)}
                        >
                          {ok ? <CheckIcon /> : <CrossIcon />}
                          <span className="kh-cmp-tip" role="tooltip">
                            {note}
                          </span>
                        </button>
                      ) : (
                        <span
                          className={`kh-cmp-mark ${ok ? 'is-ok' : 'is-no'}`}
                          aria-label={`${tool.name}, ${row.label}: ${ok ? 'Yes' : 'No'}`}
                        >
                          {ok ? <CheckIcon /> : <CrossIcon />}
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="kh-cmp-caption" aria-live="polite">
        {activeNote ?? 'Hover any × to see why.'}
      </div>
    </div>
  );
}
